import * as v from '../validators/common.js';
import { reply } from '../utils/route.js';
import { Event, Incident, Integration, RecoveryRequest } from '../models/index.js';
import { projectScope, requireOwned, requireProject } from '../services/access.service.js';
import * as events from '../services/event.service.js';
import * as recovery from '../services/recovery.service.js';
import { planRecovery, presentPlan } from '../services/recovery-plan.service.js';
import { incidentRecords, notifyIfPending, serializeIncident, suggestRecovery } from '../services/detection.service.js';
import { exportEvents } from '../services/analytics.service.js';
import { assertPlanFeature } from '../services/usage.service.js';
import { audit } from '../services/audit.service.js';
import { markSeen } from '../services/connection.service.js';
import { effectiveScopes } from '../services/scope.service.js';
import { badRequest, conflict, forbidden, notFound } from '../utils/errors.js';

const { z } = v;
const id = v.idParam;
const both = 'user-or-credential';

const capturedResult = (project, { event, ...rest }) => ({ ...(event ? { event: events.serializeEvent(event, project, { own: true }) } : {}), ...rest });

/** For record endpoints a user names the project; an API key always uses its own. */
async function projectFromQuery(auth, projectId) {
  if (auth.type === 'user' && !projectId) throw badRequest('PROJECT_REQUIRED', 'projectId is required');
  return (await requireProject(auth, projectId, 'event:read')).project;
}

const settleRoute = (action, summary) => ({
  method: 'post', path: `/events/:id/${action}`, auth: both, scopes: ['events:write'], tag: 'Events', summary, params: id,
  body: z.object({ reason: z.string().max(500).optional() }),
  handler: async ({ auth, params, body, req }) => {
    const { doc, project } = await requireOwned(auth, Event, params.id, 'event:settle', 'Event');
    const settled = await events.settleEvent(doc, action, body.reason);
    if (auth.type === 'user') await audit({ action: `event.${action}`, auth, project: project._id, target: doc.publicId, req });
    // The application answers for its own change; a person sees the label only where it may be shown.
    if (auth.type !== 'user') return events.serializeEvent(settled, project, { own: true });
    return events.settledView(settled, project);
  },
});

const incidentAction = (action, status, summary) => ({
  method: 'post', path: `/incidents/:id/${action}`, auth: 'user', tag: 'Incidents', summary, params: id, body: z.object({ note: z.string().trim().max(1000).optional() }),
  handler: async ({ auth, params, body, req }) => {
    const { doc, project } = await requireOwned(auth, Incident, params.id, 'incident:manage', 'Incident');
    if (doc.status === status) throw conflict('ALREADY_SET', `This incident is already ${status}`);
    const updated = await Incident.findOneAndUpdate({ _id: doc._id }, {
      $set: { status }, $push: { timeline: { at: new Date(), action: status, by: auth.user.name, ...(body.note ? { note: body.note } : {}) } },
    }, { returnDocument: 'after' });
    await audit({ action: `incident.${status}`, auth, project: project._id, target: doc.publicId, req });
    return serializeIncident(updated, project);
  },
});

export const historyRoutes = [
  // ------------------------------------------------------------- capture
  {
    method: 'post', path: '/events', auth: 'credential', scopes: ['events:write'], tag: 'Events', status: 201, summary: 'Record a change', body: v.captureEvent,
    description: 'Events start as PENDING unless `status` is COMMITTED. Repeating a request with the same `idempotencyKey` returns the original event with `duplicate: true`. An update without differences returns `skipped: true`.',
    handler: async ({ auth, body, req }) => capturedResult(auth.project, await events.captureEvent(auth.project, body, req)),
  },
  {
    method: 'post', path: '/events/batch', auth: 'credential', scopes: ['events:write'], tag: 'Events', summary: 'Record up to 500 changes', body: v.captureBatch,
    description: 'Each item succeeds or fails on its own. Check `ok` on every result.',
    handler: async ({ auth, body, req }) => ({ results: (await events.captureBatch(auth.project, body.events, req)).map((r) => (r.ok ? capturedResult(auth.project, r) : r)) }),
  },
  settleRoute('commit', 'Confirm that the database write succeeded'),
  settleRoute('fail', 'Record that the database write failed'),
  settleRoute('cancel', 'Record that the write was abandoned'),

  // ------------------------------------------------------------- history
  {
    method: 'get', path: '/events', auth: both, tag: 'Events', summary: 'Search activity', query: v.eventList,
    // Reconciliation lists the project's pending changes, so a key that only records changes can settle
    // them after a crash. Every other search shows recorded history.
    scopes: {
      when: ({ query }) => (query.status === 'PENDING' ? { anyOf: ['events:write', 'history:read'] } : ['history:read']),
      describe: 'history:read; with status=PENDING, events:write or history:read',
    },
    handler: async ({ auth, query }) => {
      const { items, meta } = await events.listEvents(await projectScope(auth, query.projectId), query);
      return reply(items, meta);
    },
  },
  {
    method: 'get', path: '/events/export', auth: 'user', tag: 'Events', summary: 'Download activity as CSV', query: z.object({ ...v.eventQuery, projectId: z.string().max(64) }),
    description: 'Lists which fields changed, not their values. At most 50,000 rows.',
    handler: async ({ auth, query, req, res }) => {
      const { project } = await requireProject(auth, query.projectId, 'event:read');
      await assertPlanFeature(project.organization, 'activityExport', 'Activity export');
      await audit({ action: 'events.exported', auth, project: project._id, req });
      await exportEvents(await projectScope(auth, query.projectId), query, res);
    },
  },
  {
    method: 'get', path: '/events/:id', auth: both, scopes: ['history:read'], tag: 'Events', summary: 'One event with its changes', params: id,
    handler: async ({ auth, params }) => {
      const { doc, project, role } = await requireOwned(auth, Event, params.id, 'event:read', 'Event');
      return { ...(await events.eventDetail(doc, project)), role };
    },
  },
  {
    method: 'get', path: '/events/:id/compare', auth: both, scopes: ['history:read'], tag: 'Events', summary: 'Before, after and current values of an event', params: id,
    handler: async ({ auth, params }) => {
      const { doc, project } = await requireOwned(auth, Event, params.id, 'event:read', 'Event');
      return events.compareEvent(doc, project);
    },
  },
  {
    method: 'get', path: '/resources/:resource/:resourceId/history', auth: both, scopes: ['history:read'], tag: 'History', summary: 'Version history of one record', params: v.resourceParams,
    query: z.object({ projectId: v.projectIdQuery, limit: v.paging.limit, cursor: z.string().max(200).optional(), sort: z.enum(['asc', 'desc']).default('desc') }),
    handler: async ({ auth, params, query }) => {
      const { items, meta } = await events.resourceHistory(await projectFromQuery(auth, query.projectId), params, query);
      return reply(items, meta);
    },
  },
  {
    method: 'get', path: '/resources/:resource/:resourceId/compare', auth: both, scopes: ['history:read'], tag: 'History', summary: 'Compare two versions of one record', params: v.resourceParams,
    query: z.object({ projectId: v.projectIdQuery, from: z.coerce.number().int().min(1), to: z.coerce.number().int().min(1).optional() }),
    handler: async ({ auth, params, query }) => events.compareVersions(await projectFromQuery(auth, query.projectId), params, query),
  },

  // ------------------------------------------------------------ recovery
  {
    method: 'post', path: '/recovery/preview', auth: both, scopes: ['history:read'], tag: 'Recovery', summary: 'See what a restore would change', body: v.recoveryPreview,
    description: 'Nothing is written. `mode: "fields"` covers the fields this event changed; `mode: "record"` returns the whole record to this version.',
    handler: async ({ auth, body }) => {
      const { doc, project, role } = await requireOwned(auth, Event, body.eventId, 'event:read', 'Event');
      return { ...presentPlan(await planRecovery(project, doc, body)), approval: project.settings.recovery.approval, role, stepUp: recovery.approvalStepUp(auth, project) };
    },
  },
  {
    method: 'post', path: '/recovery/requests', auth: both, scopes: ['restores:request', 'history:read'], tag: 'Recovery', status: 201, summary: 'Request a restore', body: v.recoveryCreate,
    description: 'Send the `currentVersion` from the preview as `expectedVersion`. The request waits for approval.',
    handler: async ({ auth, body, req }) => {
      const { doc, project } = await requireOwned(auth, Event, body.eventId, 'recovery:request', 'Event');
      return recovery.serializeRequest(await recovery.createRequest({ auth, project, event: doc, input: body, req }), project, { detail: true });
    },
  },
  {
    method: 'get', path: '/recovery/requests', auth: both, scopes: ['history:read'], tag: 'Recovery', summary: 'Restore requests',
    query: z.object({ ...v.paging, projectId: v.projectIdQuery, batchId: z.string().max(64).optional(), status: v.csv(z.enum(['PENDING_APPROVAL', 'QUEUED', 'EXECUTING', 'SUCCEEDED', 'FAILED', 'CONFLICT', 'CANCELLED', 'EXPIRED'])).optional() }),
    handler: async ({ auth, query }) => {
      const scope = await projectScope(auth, query.projectId);
      const filter = { project: { $in: scope.ids }, ...(query.batchId ? { batchId: query.batchId } : {}), ...(query.status ? { status: { $in: query.status } } : {}) };
      const [rows, total] = await Promise.all([
        RecoveryRequest.find(filter).sort({ createdAt: -1 }).skip((query.page - 1) * query.limit).limit(query.limit), RecoveryRequest.countDocuments(filter),
      ]);
      // Labels are shown only where privacy was checked. If it cannot be, every label is hidden.
      const privacy = await recovery.privacyForRequests(rows);
      const items = await Promise.all(rows.map(async (r) => {
        const entry = scope.byId.get(String(r.project));
        return { ...(await recovery.serializeRequest(r, entry?.project, { privacy: privacy.get(r) })), role: entry?.role };
      }));
      return reply(items, { page: query.page, limit: query.limit, total, ...(privacy.degraded ? { privacyDegraded: true } : {}) });
    },
  },
  {
    method: 'get', path: '/recovery/requests/:id', auth: both, scopes: ['history:read'], tag: 'Recovery', summary: 'One restore request', params: id,
    handler: async ({ auth, params }) => {
      const { doc, project, role } = await requireOwned(auth, RecoveryRequest, params.id, 'event:read', 'Restore request');
      return { ...(await recovery.serializeRequest(doc, project, { detail: true })), role, approval: project.settings.recovery.approval, requestedByYou: auth.type === 'user' && String(doc.requestedBy.user) === String(auth.user._id), stepUp: recovery.approvalStepUp(auth, project) };
    },
  },
  {
    method: 'post', path: '/recovery/requests/:id/approve', auth: both, scopes: ['restores:approve'], tag: 'Recovery', summary: 'Approve a restore', params: id,
    description: 'API keys can approve only when the project setting "Allow API approval" is on. If the record changed since the request, the result has status CONFLICT and nothing is written. Where the project setting `requireStepUpForApproval` is on, a person must have confirmed a code from their authenticator app in this session within `STEP_UP_MINUTES` (`POST /me/two-factor/verify`); otherwise 403 `STEP_UP_REQUIRED`, or 403 `TWO_FACTOR_REQUIRED_FOR_APPROVAL` without two-factor authentication. API keys are not asked.',
    handler: async ({ auth, params, req }) => {
      const { doc, project, role } = await requireOwned(auth, RecoveryRequest, params.id, 'event:read', 'Restore request');
      return recovery.serializeRequest(await recovery.approveRequest({ auth, project, request: doc, role, req }), project, { detail: true });
    },
  },
  {
    method: 'post', path: '/recovery/requests/:id/cancel', auth: both, scopes: ['restores:request'], tag: 'Recovery', summary: 'Cancel a restore that has not started', params: id,
    handler: async ({ auth, params, req }) => {
      const { doc, project } = await requireOwned(auth, RecoveryRequest, params.id, 'recovery:request', 'Restore request');
      return recovery.serializeRequest(await recovery.cancelRequest({ auth, project, request: doc, req }), project, { detail: true });
    },
  },
  {
    method: 'post', path: '/recovery/batches/:id/approve', auth: 'user', tag: 'Recovery', summary: 'Approve every waiting restore of a batch', params: id,
    description: 'Restores requested from an incident form a batch. Sent again after every waiting restore was handled (for example after `503 WRITE_NOT_CONFIRMED`), it answers with zero counts and `alreadyHandled`, the number of the batch\'s restores that are no longer waiting. Where the project setting `requireStepUpForApproval` is on, a person must have confirmed a code from their authenticator app in this session within `STEP_UP_MINUTES` (`POST /me/two-factor/verify`); otherwise 403 `STEP_UP_REQUIRED`, or 403 `TWO_FACTOR_REQUIRED_FOR_APPROVAL` without two-factor authentication. API keys are not asked. One code covers the whole batch, and a refusal approves nothing.',
    handler: async ({ auth, params, req }) => {
      const waiting = await RecoveryRequest.find({ batchId: params.id, status: 'PENDING_APPROVAL' }).limit(1000);
      const summary = { approved: 0, conflicts: 0, failed: [] };
      if (!waiting.length) {
        // A batch whose restores were all handled, perhaps by this same request sent before: not an
        // error. Its existence is shown only to someone who may see its project.
        const any = await RecoveryRequest.findOne({ batchId: params.id }).select('publicId project').lean();
        if (!any) throw notFound('Waiting batch');
        const { project } = await requireOwned(auth, RecoveryRequest, any.publicId, 'event:read', 'Waiting batch');
        return { ...summary, alreadyHandled: await RecoveryRequest.countDocuments({ project: project._id, batchId: params.id }) };
      }
      const { project, role } = await requireOwned(auth, RecoveryRequest, waiting[0].publicId, 'event:read', 'Waiting batch');
      // A batch belongs to one project. Anything else under the same id is never touched.
      const requests = waiting.filter((r) => String(r.project) === String(project._id));
      // One moment for the whole batch: a step-up that is fresh for the first request is fresh for all.
      // A refusal (403) of the first request stops the loop before anything is approved.
      const asOf = new Date();
      for (const request of requests) {
        try {
          const result = await recovery.approveRequest({ auth, project, request, role, req, asOf });
          if (result.status === 'CONFLICT') summary.conflicts += 1; else summary.approved += 1;
        } catch (error) {
          if (error.status === 403) throw error;
          // Not "failed": the approval may have been saved. Asked again, only requests still waiting
          // are approved, so none is approved twice.
          if (!error.status || error.code === 'WRITE_NOT_CONFIRMED') throw error;
          summary.failed.push({ id: request.publicId, message: error.message });
        }
      }
      return summary;
    },
  },

  // ----------------------------------------------------------- incidents
  {
    method: 'get', path: '/incidents', auth: both, scopes: ['history:read'], tag: 'Incidents', summary: 'Incidents',
    query: z.object({ ...v.paging, projectId: v.projectIdQuery, status: v.csv(z.enum(['open', 'acknowledged', 'investigating', 'resolved', 'dismissed'])).optional(), severity: z.enum(['low', 'medium', 'high', 'critical']).optional() }),
    handler: async ({ auth, query }) => {
      const scope = await projectScope(auth, query.projectId);
      const filter = { project: { $in: scope.ids }, ...(query.status ? { status: { $in: query.status } } : {}), ...(query.severity ? { severity: query.severity } : {}) };
      const [rows, total] = await Promise.all([
        Incident.find(filter).sort({ createdAt: -1 }).skip((query.page - 1) * query.limit).limit(query.limit).lean(), Incident.countDocuments(filter),
      ]);
      return reply(rows.map((i) => serializeIncident(i, scope.byId.get(String(i.project))?.project)), { page: query.page, limit: query.limit, total });
    },
  },
  {
    method: 'post', path: '/incidents', auth: 'credential', scopes: ['incidents:write'], tag: 'Incidents', status: 201, summary: 'Open an incident from your own monitoring', body: v.incidentCreate,
    handler: async ({ auth, body }) => {
      const { project } = auth;
      try {
        const incident = await Incident.create({ ...body, project: project._id, source: 'api', notifyPending: true, timeline: [{ action: 'opened', by: `API key "${auth.credential.name}"` }] });
        await notifyIfPending(project, incident);
        return serializeIncident(incident, project);
      } catch (error) {
        if (error.code !== 11000) throw error;
        // A retry of a create that was saved, perhaps without its notice (not confirmed, or stopped).
        const existing = await Incident.findOne({ project: project._id, idempotencyKey: body.idempotencyKey });
        await notifyIfPending(project, existing);
        return serializeIncident(existing, project);
      }
    },
  },
  {
    method: 'get', path: '/incidents/:id', auth: both, scopes: ['history:read'], tag: 'Incidents', summary: 'One incident with affected records', params: id,
    handler: async ({ auth, params }) => {
      const { doc, project, role } = await requireOwned(auth, Incident, params.id, 'event:read', 'Incident');
      const { events: records, truncated } = await incidentRecords(doc);
      const requests = await RecoveryRequest.find({ incident: doc._id }).sort({ createdAt: -1 }).select('batchId status').lean();
      return {
        ...serializeIncident(doc, project), role,
        // Values and labels only where privacy was checked; otherwise safe metadata alone.
        ...(await events.incidentEventsView(records, project)),
        eventsTruncated: truncated,
        suggestions: suggestRecovery(doc, records.map((r) => r.event)),
        recoveries: { total: requests.length, succeeded: requests.filter((r) => r.status === 'SUCCEEDED').length, latestBatchId: requests[0]?.batchId || null },
      };
    },
  },
  {
    method: 'post', path: '/incidents/:id/restore', auth: 'user', tag: 'Incidents', status: 201, summary: 'Request restores for an incident\'s records', params: id,
    description: 'Undoes the latest change of each chosen record. Creates one request per record, all in the same batch. They still need approval. Records that cannot be restored are listed in `skipped`; one skipped because it already has an unfinished restore names it in `recoveryId` and, when it has one, its `batchId`. With `idempotencyKey`, sending the same request again (for example after `503 WRITE_NOT_CONFIRMED`) returns the original batch and makes no request twice; the same key with other records or another reason is refused with 409 `IDEMPOTENCY_KEY_REUSED`.',
    body: z.object({ eventIds: z.array(z.string().max(64)).min(1).max(200), reason: z.string().trim().max(500).optional(), idempotencyKey: v.idempotencyKey }),
    handler: async ({ auth, params, body, req }) => {
      const { doc, project } = await requireOwned(auth, Incident, params.id, 'recovery:request', 'Incident');
      const chosen = (await incidentRecords(doc, { eventIds: body.eventIds })).events.map((r) => r.event);
      if (!chosen.length) throw notFound('Incident events');
      const field = doc.ruleSnapshot?.field;
      const result = await recovery.createBatch({
        auth, project, events: chosen, incident: doc, req,
        idempotency: body.idempotencyKey ? { key: body.idempotencyKey, eventIds: body.eventIds, reason: body.reason ?? null } : null,
        input: { fields: field ? [field] : undefined, reason: body.reason || `Incident: ${doc.title}` },
      });
      return { batchId: result.batchId, requested: result.requests.length, skipped: result.skipped };
    },
  },
  incidentAction('acknowledge', 'acknowledged', 'Acknowledge an incident'),
  incidentAction('investigate', 'investigating', 'Mark an incident as being investigated'),
  incidentAction('resolve', 'resolved', 'Resolve an incident'),
  incidentAction('dismiss', 'dismissed', 'Dismiss an incident as expected activity'),

  // ------------------------------------------- called by connected apps
  {
    method: 'get', path: '/integrations/ping', auth: 'credential', scopes: [], tag: 'Integrations', summary: 'Check API credentials',
    handler: ({ auth }) => ({ projectId: auth.project.publicId, project: auth.project.name, environment: auth.project.environment, credential: auth.credential.name, scopes: effectiveScopes(auth.credential) }),
  },
  {
    method: 'put', path: '/integrations', auth: 'credential', scopes: ['restores:handle'], tag: 'Integrations', summary: 'Register the resources this application can restore',
    description: 'Replaces the list registered earlier by the SDK. Resources added in the dashboard are kept.',
    body: z.object({ resources: z.array(z.object({ resource: v.trimmed(100), label: v.trimmed(100).optional(), capabilities: z.object({ restoreFields: z.boolean(), recreate: z.boolean() }) })).min(1).max(200) }),
    handler: async ({ auth, body }) => {
      const now = new Date();
      for (const item of body.resources) {
        await Integration.updateOne(
          { project: auth.project._id, resource: item.resource },
          { $set: { label: item.label, capabilities: item.capabilities, source: 'sdk', lastSyncedAt: now } }, { upsert: true },
        );
      }
      await Integration.deleteMany({ project: auth.project._id, source: 'sdk', resource: { $nin: body.resources.map((r) => r.resource) } });
      return { registered: body.resources.map((r) => r.resource) };
    },
  },
  {
    method: 'post', path: '/integrations/restores/claim', auth: 'credential', scopes: ['restores:handle'], tag: 'Integrations', summary: 'Take approved restores to apply',
    description: 'For projects that use the SDK worker. Each restore is leased for 60 seconds. Report the result before the lease ends.',
    handler: async ({ auth }) => {
      const { project } = auth;
      if (project.integrationType !== 'sdk') throw forbidden('This project receives restores by webhook. Change the delivery method in the project settings', 'WRONG_DELIVERY_METHOD');
      markSeen(project, { lastRestorePollAt: true }).catch(() => {});
      const claimed = [];
      while (claimed.length < 10) {
        const request = await recovery.leaseRequest({ project: project._id });
        if (!request) break;
        // Checked once more before anything is sent. If privacy cannot be checked, the restore goes
        // back to the queue and nothing more is handed out now.
        let prepared;
        try {
          prepared = await recovery.prepareInstruction(request, project);
        } catch (error) {
          await recovery.releaseLease(request, 'Waiting: UNDO could not check which fields are private');
          if (error.code === 'PRIVACY_CHECK_UNAVAILABLE') break;
          throw error;
        }
        if (prepared.refusal) { await recovery.failRequest(request, project, prepared.refusal.code, prepared.refusal.message); continue; }
        claimed.push({ ...prepared.instruction, leaseId: request.lease.id });
      }
      return claimed;
    },
  },
  {
    method: 'post', path: '/integrations/restores/:id/result', auth: 'credential', scopes: ['restores:handle'], tag: 'Integrations', summary: 'Report the result of a restore', params: id,
    description: 'Current SDKs also send `skippedFields` (fields the application calculates and did not write), `redactedFields` (paths removed from the report for privacy) and `privateChecks` (true/false results for evidence that was removed). See the guide Restore handlers. A 503 `PRIVACY_CHECK_UNAVAILABLE` means the result could not be checked yet: send it again later; nothing was decided.',
    body: z.object({
      leaseId: z.string().max(100),
      result: z.object({
        status: z.enum(['applied', 'conflict', 'failed', 'unsupported']),
        skippedFields: z.array(z.object({ field: z.string().max(512), reason: z.enum(['calculated', 'not_stored']) }).loose()).max(500).optional(),
        redactedFields: z.array(z.string().max(512)).max(500).optional(),
        privateChecks: z.array(z.object({ field: z.string().max(512), check: z.enum(['equals_requested', 'absent', 'unchanged']), ok: z.boolean() })).max(1500).optional(),
      }).loose(),
    }),
    handler: async ({ auth, params, body }) => {
      const { doc, project } = await requireOwned(auth, RecoveryRequest, params.id, 'event:read', 'Restore request');
      if (doc.status === 'EXECUTING' && doc.lease?.id !== body.leaseId) throw conflict('LEASE_LOST', 'Another worker took over this restore');
      if (doc.status === 'QUEUED' || doc.status === 'PENDING_APPROVAL') throw conflict('NOT_EXECUTING', 'This restore has not been claimed');
      const done = await recovery.completeRequest(doc, project, body.result);
      return { id: done.publicId, status: done.status };
    },
  },
];

