import { Event, Incident, RecoveryRequest, ResourceState, UsageRecord } from '../models/index.js';
import { buildEventFilter, labelConditionFor, serializeEvent } from './event.service.js';
import { isPrivacyUnavailable, loadPrivacyMany, maskLabel } from './history-view.js';

async function recentEventsView(rows, projectOf) {
  try {
    const privacy = await loadPrivacyMany(rows);
    return { recentEvents: rows.map((e) => serializeEvent(e, projectOf(e), { detail: true, privacy: privacy.get(e) })) };
  } catch (error) {
    if (isPrivacyUnavailable(error)) return { recentEvents: [], privacyDegraded: true };
    throw error;
  }
}
import { connectionStatus } from './connection.service.js';
import { serializeIncident } from './detection.service.js';
import { serializeRequest } from './recovery.service.js';

/*
 * Every number here is computed from stored records at request time. Only COMMITTED events count
 * as changes: pending, failed and cancelled ones never happened as far as UNDO knows.
 */
const COMMITTED = 'COMMITTED';

const ACTIVE_INCIDENTS = ['open', 'acknowledged', 'investigating'];
const byDay = (field) => ({ $dateToString: { format: '%Y-%m-%d', date: field } });
const toMap = (rows) => Object.fromEntries(rows.map((r) => [r._id, r.count]));

function daysBetween(from, to) {
  const days = [];
  for (let t = Date.parse(from.toISOString().slice(0, 10)); t <= to.getTime() && days.length < 400; t += 86400_000) days.push(new Date(t).toISOString().slice(0, 10));
  return days;
}

export async function analytics(scope, { from, to }) {
  const project = { $in: scope.ids };
  const inRange = { $gte: from, $lte: to };
  const match = { project, status: COMMITTED, occurredAt: inRange };
  const [perDay, perOperation, perProject, recoveryDays, recoveryStatus, incidentDays, usageDays, actors] = await Promise.all([
    Event.aggregate([{ $match: match }, { $group: { _id: byDay('$occurredAt'), count: { $sum: 1 } } }]),
    Event.aggregate([{ $match: match }, { $group: { _id: '$operation', count: { $sum: 1 } } }]),
    Event.aggregate([{ $match: match }, { $group: { _id: '$project', count: { $sum: 1 } } }, { $sort: { count: -1 } }]),
    RecoveryRequest.aggregate([
      { $match: { project, finishedAt: inRange, status: { $in: ['SUCCEEDED', 'FAILED', 'CONFLICT'] } } },
      { $group: { _id: { day: byDay('$finishedAt'), ok: { $eq: ['$status', 'SUCCEEDED'] } }, count: { $sum: 1 } } },
    ]),
    RecoveryRequest.aggregate([{ $match: { project, createdAt: inRange } }, { $group: { _id: '$status', count: { $sum: 1 } } }]),
    Incident.aggregate([{ $match: { project, createdAt: inRange } }, { $group: { _id: byDay('$createdAt'), count: { $sum: 1 } } }]),
    UsageRecord.aggregate([
      { $match: { project, day: { $gte: from.toISOString().slice(0, 10), $lte: to.toISOString().slice(0, 10) } } },
      { $group: { _id: '$day', apiRequests: { $sum: '$apiRequests' }, bytes: { $sum: '$bytes' } } },
    ]),
    Event.aggregate([
      { $match: { ...match, 'actor.id': { $exists: true } } },
      { $group: { _id: '$actor.id', name: { $last: '$actor.name' }, count: { $sum: 1 } } }, { $sort: { count: -1 } }, { $limit: 5 },
    ]),
  ]);
  const events = toMap(perDay);
  const incidents = toMap(incidentDays);
  const usage = Object.fromEntries(usageDays.map((u) => [u._id, u]));
  const recovery = (day, ok) => recoveryDays.find((r) => r._id.day === day && r._id.ok === ok)?.count || 0;
  return {
    from, to,
    totals: {
      events: perDay.reduce((s, r) => s + r.count, 0),
      recoveriesSucceeded: recoveryDays.filter((r) => r._id.ok).reduce((s, r) => s + r.count, 0),
      recoveriesFailed: recoveryDays.filter((r) => !r._id.ok).reduce((s, r) => s + r.count, 0),
      incidents: incidentDays.reduce((s, r) => s + r.count, 0),
      apiRequests: usageDays.reduce((s, r) => s + r.apiRequests, 0),
      bytesAdded: usageDays.reduce((s, r) => s + r.bytes, 0),
    },
    daily: daysBetween(from, to).map((day) => ({
      day, events: events[day] || 0, recoveriesSucceeded: recovery(day, true), recoveriesFailed: recovery(day, false),
      incidents: incidents[day] || 0, apiRequests: usage[day]?.apiRequests || 0, bytes: usage[day]?.bytes || 0,
    })),
    operations: perOperation.map((r) => ({ operation: r._id, count: r.count })).sort((a, b) => b.count - a.count),
    projects: perProject.map((r) => ({ projectId: scope.byId.get(String(r._id))?.project.publicId, name: scope.byId.get(String(r._id))?.project.name, count: r.count })),
    recoveryStatus: recoveryStatus.map((r) => ({ status: r._id, count: r.count })),
    topActors: actors.map((a) => ({ id: a._id, name: a.name || null, count: a.count })),
  };
}

export async function dashboard(scope) {
  const project = { $in: scope.ids };
  const projects = [...scope.byId.values()];
  const month = `${new Date().toISOString().slice(0, 7)}-01`;
  const [events, recoverable, pending, activeIncidents, usage, storage, recentEvents, recentIncidents, pendingRequests, unconfirmed, perProject, records, eventsThisMonth] = await Promise.all([
    Event.countDocuments({ project, status: COMMITTED }),
    Event.countDocuments({ project, status: COMMITTED, operation: { $ne: 'CREATE' } }),
    RecoveryRequest.countDocuments({ project, status: 'PENDING_APPROVAL' }),
    Incident.countDocuments({ project, status: { $in: ACTIVE_INCIDENTS } }),
    UsageRecord.aggregate([{ $match: { project, day: { $gte: month } } }, { $group: { _id: null, apiRequests: { $sum: '$apiRequests' } } }]),
    Event.aggregate([{ $match: { project } }, { $group: { _id: null, bytes: { $sum: '$sizeBytes' } } }]),
    Event.find({ project }).sort({ occurredAt: -1, _id: -1 }).limit(8).lean(),
    Incident.find({ project, status: { $in: ACTIVE_INCIDENTS } }).sort({ createdAt: -1 }).limit(4).lean(),
    RecoveryRequest.find({ project, status: 'PENDING_APPROVAL' }).sort({ createdAt: -1 }).limit(4),
    Event.countDocuments({ project, status: 'PENDING', occurredAt: { $lt: new Date(Date.now() - 10 * 60_000) } }),
    Event.aggregate([{ $match: { project, status: COMMITTED } }, { $group: { _id: '$project', events: { $sum: 1 } } }]),
    ResourceState.countDocuments({ project }),
    Event.countDocuments({ project, status: COMMITTED, occurredAt: { $gte: new Date(month) } }),
  ]);
  const projectOf = (doc) => scope.byId.get(String(doc.project))?.project;
  return {
    totals: {
      projects: projects.length,
      connectedProjects: projects.filter((p) => connectionStatus(p.project) === 'connected').length,
      events, recoverableChanges: recoverable, recordsTracked: records, pendingRecoveries: pending, activeIncidents,
      apiRequestsThisMonth: usage[0]?.apiRequests || 0, eventsThisMonth,
      storageBytes: storage[0]?.bytes || 0, unconfirmedEvents: unconfirmed,
    },
    // Empty, with privacyDegraded, when privacy cannot be checked: no value is shown unchecked.
    ...(await recentEventsView(recentEvents, projectOf)),
    recentIncidents: recentIncidents.map((i) => serializeIncident(i, projectOf(i))),
    pendingRequests: await Promise.all(pendingRequests.map((r) => serializeRequest(r, projectOf(r)))),
    projects: projects.map(({ project: p }) => ({
      id: p.publicId, name: p.name, environment: p.environment, connectionStatus: connectionStatus(p), lastEventAt: p.connection?.lastEventAt || null,
      events: perProject.find((r) => String(r._id) === String(p._id))?.events || 0,
    })),
  };
}

const MAX_EXPORT_ROWS = 50_000;
/** Quotes a cell. A leading formula character is neutralized so spreadsheets show it as text. */
const cell = (value) => {
  const s = value === null || value === undefined ? '' : String(value);
  return `"${(/^[=+\-@\t\r]/.test(s) ? `'${s}` : s).replace(/"/g, '""')}"`;
};

/** Streams an activity report. It lists which fields changed, not their values. */
export async function exportEvents(scope, query, res) {
  res.status(200).set({ 'content-type': 'text/csv; charset=utf-8', 'content-disposition': `attachment; filename="undo-activity-${new Date().toISOString().slice(0, 10)}.csv"` });
  res.write(`${['Time (UTC)', 'Project', 'Operation', 'Status', 'Resource', 'Record ID', 'Record name', 'Version', 'Changed fields', 'Actor ID', 'Actor name', 'Event ID'].map(cell).join(',')}\r\n`);
  const cursor = Event.find(buildEventFilter(scope.ids, query, await labelConditionFor(scope.ids, query))).sort({ occurredAt: -1 }).limit(MAX_EXPORT_ROWS).lean().cursor();
  // Record names are checked in batches. When privacy cannot be checked, the names are left empty.
  const writeBatch = async (batch) => {
    let privacy = null;
    try { privacy = await loadPrivacyMany(batch); } catch (error) { if (!isPrivacyUnavailable(error)) throw error; }
    for (const e of batch) {
      const label = privacy ? maskLabel(e.resourceLabel, privacy.get(e), e.resourceLabelField) : null;
      const row = [e.occurredAt.toISOString(), scope.byId.get(String(e.project))?.project.name, e.operation, e.status, e.resource, e.resourceId, label, e.version, e.changedFields.join(' '), e.actor?.id, e.actor?.name, e.publicId];
      if (!res.write(`${row.map(cell).join(',')}\r\n`)) await new Promise((resolve) => { res.once('drain', resolve); res.once('close', resolve); });
      if (res.destroyed) return false;
    }
    return true;
  };
  let batch = [];
  for await (const e of cursor) {
    batch.push(e);
    if (batch.length === 200) { if (!await writeBatch(batch)) return; batch = []; }
  }
  if (batch.length && !await writeBatch(batch)) return;
  res.end();
}
