import shared from '@undo/shared';
import { Integration, WebhookEndpoint } from '../models/index.js';
import { conflict, unprocessable } from '../utils/errors.js';
import { eventChanges, serializeEvent } from './event.service.js';
import { getState, sameValue, stateAtVersion, valueAt } from './state.service.js';

const { diff, isFieldIncomplete, redact, setPath } = shared;

const pairs = (changes, side) => changes.map((c) => ({
  field: c.field, target: side in c ? { exists: true, value: c[side] } : { exists: false },
}));

/**
 * Works out exactly what a restore would do, without changing anything. Preview, request and
 * approval all use this function, so what the user saw is what gets executed.
 *
 * mode    fields  restore only the fields this event changed, or a chosen subset
 *         record  return the whole record to how it was at this event
 * target  before  the state just before the event (undo it)
 *         after   the state just after the event (return to this version)
 *
 * A deleted record always becomes a "recreate", whichever mode was asked for.
 */
export async function planRecovery(project, event, { mode = 'fields', target = 'before', fields } = {}) {
  if (event.status !== 'COMMITTED') {
    throw unprocessable('EVENT_NOT_COMMITTED', `This event is ${event.status}. Only committed changes can be restored`);
  }
  if (event.operation === 'CREATE' && target === 'before') {
    throw unprocessable('NOTHING_BEFORE_CREATE', 'This event created the record, so there is no earlier version. Choose the version after it instead');
  }
  const current = await getState(event);
  if (!current) throw conflict('HISTORY_EXPIRED', 'The last known state of this record is no longer available');

  const integration = await Integration.findOne({ project: project._id, resource: event.resource }).lean();
  const destination = await describeDestination(project, event.resource, integration);
  const common = {
    event: serializeEvent(event, project, { detail: false }),
    resource: event.resource, resourceId: event.resourceId, resourceLabel: current.resourceLabel || event.resourceLabel || null,
    target, currentVersion: current.version, currentlyDeleted: current.deleted, destination,
  };

  if (current.deleted) {
    if (mode === 'fields' && !event.operation.endsWith('DELETE')) {
      throw conflict('RECORD_DELETED', 'This record is currently deleted. Restore the full record instead of single fields');
    }
    return planRecreate({ common, project, event, target, current, integration });
  }

  let wanted;
  if (mode === 'record' || event.operation.endsWith('DELETE')) {
    const past = await stateAtVersion(event, event.version, target);
    if (!past.state || past.deleted) throw unprocessable('RECORD_DID_NOT_EXIST', 'The record did not exist at that point');
    wanted = pairs(diff(current.state, past.state), 'after');
  } else {
    wanted = pairs(eventChanges(event), target);
  }
  if (fields) {
    const known = new Set(wanted.map((w) => w.field));
    const unknown = fields.filter((f) => !known.has(f));
    if (unknown.length) throw unprocessable('UNKNOWN_FIELDS', `These fields are not part of this version: ${unknown.join(', ')}`, { fields: unknown });
    wanted = wanted.filter((w) => fields.includes(w.field));
  }

  const redactedPaths = [...event.redactedFields, ...current.redactedFields];
  // Older history may hold a field that was excluded later. It must not be written back.
  const isExcluded = (field, value) => redact(setPath({}, field, value.exists ? value.value : null), project.settings.excludedFields).redacted.length > 0;
  const leftByEvent = new Map(pairs(eventChanges(event), target === 'before' ? 'after' : 'before').map((p) => [p.field, p.target]));
  const items = wanted.map(({ field, target: value }) => {
    const now = valueAt(current.state, field);
    const unchanged = sameValue(now, value);
    // In fields mode, "before" should undo what this event left behind. Anything else means a
    // newer change would be overwritten, and the user has to confirm that.
    const newerChange = !unchanged && mode === 'fields' && target === 'before' && leftByEvent.has(field) && !sameValue(now, leftByEvent.get(field));
    let blocked = null;
    if (isExcluded(field, value)) blocked = 'This field is excluded in the project settings';
    else if (isFieldIncomplete(field, redactedPaths)) blocked = 'Part of this value was excluded from history, so writing it back would erase live data';
    return { field, current: now, target: value, unchanged, newerChange, blocked };
  });
  const applicable = items.filter((i) => !i.unchanged && !i.blocked);
  const newerVersions = mode === 'record' && current.version > event.version;
  return {
    ...common, mode, items,
    newerChanges: newerVersions ? applicable.map((i) => i.field) : applicable.filter((i) => i.newerChange).map((i) => i.field),
    canRestore: applicable.length > 0,
    payload: {
      changes: applicable.map(({ field, target: value, current: expected }) => ({
        field, action: value.exists ? 'set' : 'unset', ...(value.exists ? { value: value.value } : {}), expected,
      })),
    },
  };
}

async function planRecreate({ common, project, event, target, current, integration }) {
  const isDelete = event.operation.endsWith('DELETE');
  if (isDelete && target === 'after') throw unprocessable('RECORD_DID_NOT_EXIST', 'The record did not exist after this event');
  const past = await stateAtVersion(event, event.version, target);
  if (!past.state || past.deleted) throw unprocessable('RECORD_DID_NOT_EXIST', 'The record did not exist at that point');
  if (integration && !integration.capabilities.recreate) {
    throw unprocessable('RECREATE_NOT_SUPPORTED', `The "${event.resource}" integration cannot recreate deleted records`);
  }
  const { value: record, redacted } = redact(past.state, project.settings.excludedFields);
  const excluded = [...new Set([...current.redactedFields, ...event.redactedFields, ...redacted])];
  return {
    ...common, mode: 'recreate', target,
    items: Object.entries(record).map(([field, value]) => ({
      field, current: { exists: false }, target: { exists: true, value }, unchanged: false, newerChange: false, blocked: null,
    })),
    newerChanges: [],
    missingFields: excluded,
    canRestore: true,
    payload: { changes: [], record },
  };
}

/** Whether an approved restore could be delivered right now, and why not. */
export async function describeDestination(project, resource, integration) {
  if (!integration) {
    return { ready: false, type: project.integrationType, reason: `No restore handler is registered for "${resource}". Register one with the SDK or on the Integrations page` };
  }
  if (!integration.enabled) return { ready: false, type: project.integrationType, reason: `The "${resource}" integration is turned off` };
  if (project.integrationType === 'webhook') {
    const endpoint = await WebhookEndpoint.findOne({ project: project._id }).lean();
    if (!endpoint) return { ready: false, type: 'webhook', reason: 'No webhook URL is configured for this project' };
    if (!endpoint.enabled) return { ready: false, type: 'webhook', reason: 'The webhook is turned off' };
    return { ready: true, type: 'webhook' };
  }
  const lastPoll = project.connection?.lastRestorePollAt;
  const online = lastPoll && Date.now() - lastPoll.getTime() < 60_000;
  return {
    ready: true, type: 'sdk', online: Boolean(online),
    ...(online ? {} : { reason: 'Your application\'s restore worker has not checked in during the last minute. An approved restore waits until it does' }),
  };
}

/** The plan as returned to callers. The payload is internal: it is rebuilt, never accepted back. */
export function presentPlan({ payload: _payload, ...plan }) {
  return plan;
}
