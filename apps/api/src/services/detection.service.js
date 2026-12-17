import { DetectionRule, Event, Incident, Project, ResourceState } from '../models/index.js';
import { notify } from './notification.service.js';
import { projectOwnerIds } from './access.service.js';

/*
 * Deterministic rules: "more than N distinct records had operation X within W seconds".
 * An incident reports unusual volume. It does not claim malicious intent and changes no data.
 */

const OPERATIONS = { CREATE: ['CREATE'], UPDATE: ['UPDATE', 'BULK_UPDATE'], DELETE: ['DELETE', 'BULK_DELETE'] };
OPERATIONS.ANY = Object.values(OPERATIONS).flat();

/** A percentage of very few records is noise: 1 of 2 is already 50 percent. */
const MIN_RECORDS_FOR_PERCENTAGE = 10;

export const DEFAULT_RULES = [
  { name: 'Mass deletion', operation: 'DELETE', threshold: 100, windowSeconds: 60, severity: 'critical' },
  { name: 'Bulk price changes', operation: 'UPDATE', field: 'price', threshold: 200, windowSeconds: 300, severity: 'high' },
];

const ruleFilter = (rule) => ({
  // Only what applications report: restores and seeded examples never trigger a rule.
  project: rule.project, status: 'COMMITTED', source: 'api', operation: { $in: OPERATIONS[rule.operation] },
  ...(rule.resource ? { resource: rule.resource } : {}), ...(rule.field ? { changedFields: rule.field } : {}),
});

/** Job handler: checks every enabled rule against the project's latest activity. */
export async function evaluateProject({ project: projectId }) {
  const project = await Project.findOne({ _id: projectId, deletedAt: null });
  if (!project) return;
  const rules = await DetectionRule.find({ project: projectId, enabled: true }).lean();
  for (const rule of rules) await evaluateRule(project, rule);
}

async function evaluateRule(project, rule) {
  const filter = ruleFilter(rule);
  // The window ends at the newest matching event, so a delayed job still sees the whole burst.
  const latest = await Event.findOne(filter).sort({ committedAt: -1 }).select('committedAt').lean();
  if (!latest) return;
  const since = new Date(latest.committedAt.getTime() - rule.windowSeconds * 1000);
  const groups = await Event.aggregate([
    { $match: { ...filter, committedAt: { $gte: since } } },
    { $group: { _id: { actor: rule.perActor ? '$actor.id' : null, resource: '$resource', record: '$resourceId' }, name: { $last: '$actor.name' }, first: { $min: '$committedAt' }, last: { $max: '$committedAt' } } },
    { $group: { _id: '$_id.actor', name: { $last: '$name' }, count: { $sum: 1 }, first: { $min: '$first' }, last: { $max: '$last' } } },
  ]);

  for (const group of groups) {
    if (rule.perActor && !group._id) continue;
    let percent;
    if (rule.metric === 'percentage') {
      const scope = { project: project._id, ...(rule.resource ? { resource: rule.resource } : {}) };
      const total = await ResourceState.countDocuments(rule.operation === 'DELETE' ? scope : { ...scope, deleted: false });
      if (total < MIN_RECORDS_FOR_PERCENTAGE) continue;
      percent = Math.round((group.count / total) * 1000) / 10;
    }
    if ((percent ?? group.count) > rule.threshold) await openOrExtend(project, rule, group, percent);
  }
}

/** Continuing activity extends the open incident instead of creating one per check. */
async function openOrExtend(project, rule, group, observedPercent) {
  const groupKey = rule.perActor ? String(group._id) : 'all';
  const key = { project: project._id, rule: rule._id, groupKey };
  const overlapping = await Incident.findOne({ ...key, lastEventAt: { $gte: group.first } }).sort({ lastEventAt: -1 });
  if (overlapping) {
    if (group.last <= overlapping.lastEventAt) return;
    const firstEventAt = overlapping.firstEventAt;
    const records = await Event.aggregate([
      { $match: { ...ruleFilter(rule), ...(rule.perActor ? { 'actor.id': group._id } : {}), committedAt: { $gte: firstEventAt, $lte: group.last } } },
      { $group: { _id: { resource: '$resource', record: '$resourceId' } } }, { $count: 'n' },
    ]);
    await Incident.updateOne({ _id: overlapping._id }, { $set: { lastEventAt: group.last, affectedCount: records[0]?.n || group.count, ...(observedPercent ? { observedPercent } : {}) } });
    return;
  }
  const incident = await Incident.create({
    ...key, source: 'rule', title: rule.name, severity: rule.severity, resource: rule.resource,
    description: explain(rule, group, observedPercent),
    ruleSnapshot: { name: rule.name, metric: rule.metric, operation: rule.operation, resource: rule.resource, field: rule.field, threshold: rule.threshold, windowSeconds: rule.windowSeconds, perActor: rule.perActor },
    ...(rule.perActor ? { actor: { id: group._id, name: group.name } } : {}),
    affectedCount: group.count, observedPercent, firstEventAt: group.first, lastEventAt: group.last,
    timeline: [{ action: 'opened', by: 'Detection rule' }],
  });
  await notifyIncident(project, incident);
}

export async function notifyIncident(project, incident) {
  await notify({
    users: await projectOwnerIds(project), project, type: 'incident.opened',
    title: `${incident.title} in ${project.name}`, body: incident.description, link: `/app/incidents/${incident.publicId}`,
  });
}

const VERB = { CREATE: 'created', UPDATE: 'updated', DELETE: 'deleted', ANY: 'changed' };
const duration = (s) => (s % 3600 === 0 ? `${s / 3600} h` : s % 60 === 0 ? `${s / 60} min` : `${s} s`);

function explain(rule, group, percent) {
  const what = `${group.count} ${rule.resource || 'record'}${rule.resource ? ' records' : group.count === 1 ? '' : 's'}`;
  const share = percent === undefined ? '' : ` (${percent}% of known records)`;
  const limit = rule.metric === 'percentage' ? `${rule.threshold}%` : rule.threshold;
  return `${what}${share} had ${rule.field ? `"${rule.field}" ` : ''}${VERB[rule.operation]}${rule.perActor ? ` by ${group.name || group._id}` : ''} within ${duration(rule.windowSeconds)}. The rule allows ${limit}.`;
}

/** Filter for the events behind an incident. Null for incidents opened without a time range. */
export function incidentEventFilter(incident) {
  if (!incident.firstEventAt) return null;
  const rule = incident.ruleSnapshot || {};
  return {
    project: incident.project, status: 'COMMITTED', source: { $ne: 'recovery' },
    operation: { $in: OPERATIONS[rule.operation] || OPERATIONS.ANY },
    ...(rule.resource ? { resource: rule.resource } : {}), ...(rule.field ? { changedFields: rule.field } : {}),
    ...(rule.perActor ? { 'actor.id': incident.actor?.id } : {}),
    committedAt: { $gte: incident.firstEventAt, $lte: incident.lastEventAt },
  };
}

/**
 * The latest change of each record in an incident, with the number of changes it had. Undoing the
 * latest change is always well defined; earlier ones can be reached from the record's history.
 */
export async function incidentRecords(incident, { eventIds, limit = 200 } = {}) {
  const filter = incidentEventFilter(incident);
  if (!filter) return { events: [], truncated: false };
  const rows = await Event.aggregate([
    { $match: filter },
    { $sort: { version: -1 } },
    { $group: { _id: { resource: '$resource', record: '$resourceId' }, event: { $first: '$_id' }, changes: { $sum: 1 }, at: { $max: '$committedAt' } } },
    { $sort: { at: -1, '_id.record': 1 } },
    { $limit: limit + 1 },
  ]);
  const counts = new Map(rows.slice(0, limit).map((r) => [String(r.event), r.changes]));
  const events = await Event.find({ _id: { $in: [...counts.keys()] }, ...(eventIds ? { publicId: { $in: eventIds } } : {}) }).sort({ committedAt: -1, _id: -1 });
  return { events: events.map((event) => ({ event, changes: counts.get(String(event._id)) })), truncated: rows.length > limit };
}

export const serializeIncident = (i, project) => ({
  id: i.publicId, projectId: project?.publicId, projectName: project?.name, source: i.source,
  title: i.title, description: i.description || null, severity: i.severity, status: i.status,
  rule: i.ruleSnapshot?.name ? i.ruleSnapshot : null, resource: i.resource || null, actor: i.actor?.id ? i.actor : null,
  affectedCount: i.affectedCount, firstEventAt: i.firstEventAt || null, lastEventAt: i.lastEventAt || null,
  createdAt: i.createdAt, timeline: i.timeline, isDemo: i.isDemo,
});

/** Deterministic next steps, derived from what can actually be restored. */
export function suggestRecovery(incident, events) {
  if (!events.length) return [{ action: 'review', text: 'No captured changes are linked to this incident. Review recent activity for the project.' }];
  const deletes = events.filter((e) => e.operation.endsWith('DELETE')).length;
  const updates = events.filter((e) => e.operation.endsWith('UPDATE')).length;
  const tips = [{ action: 'verify', text: 'Confirm with the people responsible whether this activity was planned. High volume can be a legitimate import or sale.' }];
  if (deletes) tips.push({ action: 'restore', text: `${deletes} deleted record${deletes === 1 ? '' : 's'} can be recreated from the state captured before deletion.` });
  if (updates) tips.push({ action: 'restore', text: `${updates} update${updates === 1 ? '' : 's'} can be reversed${incident.ruleSnapshot?.field ? ` for "${incident.ruleSnapshot.field}" only, leaving other fields as they are` : ' field by field'}.` });
  return tips;
}
