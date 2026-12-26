/*
 * What history may show, and what a restore may use, for each record.
 *
 * A path that was private once stays private for that record: P_rec only grows. It is the union of
 *   - ResourceState.privatePaths (kept apart from the state, never cleared),
 *   - the redactedFields of every stored event of the record, and
 *   - ResourceState.redactedFields.
 * P_proj is the project's excludedFields together with every entry it ever had
 * (settings.historicalExcludedFields), with redact()'s rules: a plain name matches at any depth.
 *
 * Record marks apply to that record only (project + resource + resourceId). Project entries apply
 * to every record of that project and to no other project.
 *
 * Privacy is never assumed: when the lookup fails, takes too long or is incomplete, callers get a
 * PrivacyUnavailableError and must show or restore nothing unverified. A record with more private
 * paths than PRIVACY_LIMIT is locked: none of its older values are shown and nothing is restored.
 *
 * Hiding happens when history is read. Stored events, retention archives and backups keep what was
 * recorded; this is not erasure.
 */
import shared from '@undo/shared';
import { Event, Job, Project, ResourceState } from '../models/index.js';
import { AppError } from '../utils/errors.js';
import { decodePayload } from '../utils/payload.js';

const { normalizePath, plain, isWithin, removeBelow, removePaths, redact, redactedPaths, setPath, getPath, hasPath } = shared;

export const PRIVACY_LIMIT = 5000;
const TIMEOUT_MS = 2000;
const LABEL_SEARCH_LIMIT = 10_000;

export class PrivacyUnavailableError extends AppError {
  constructor() {
    super(503, 'PRIVACY_CHECK_UNAVAILABLE', 'UNDO could not check which fields of this history are private. Nothing was shown or changed. Try again in a moment');
    this.name = 'PrivacyUnavailableError';
  }
}

export const isPrivacyUnavailable = (error) => error instanceof PrivacyUnavailableError;
const keyOf = (k) => `${k.resource}\u0000${k.resourceId}`;

async function guarded(work) {
  try {
    return await work();
  } catch (error) {
    if (error instanceof AppError) throw error;
    throw new PrivacyUnavailableError();
  }
}

/** The project's entries: current and every one it ever had. Read fresh, not from a cached document. */
async function projectEntries(projectId) {
  const doc = await Project.findById(projectId).select('settings.excludedFields settings.historicalExcludedFields').maxTimeMS(TIMEOUT_MS).lean();
  if (!doc) throw new PrivacyUnavailableError();
  return [...new Set([...(doc.settings?.excludedFields || []), ...(doc.settings?.historicalExcludedFields || [])])];
}

/** A cleanup of the project's records after a settings change has not finished yet. */
async function scrubPending(projectId) {
  return Boolean(await Job.exists({ type: 'privacy.scrub', 'payload.project': String(projectId), status: { $in: ['queued', 'running'] } }).maxTimeMS(TIMEOUT_MS));
}

function buildPrivacy({ recordPaths, entries, state, pending }) {
  const paths = [...new Set(recordPaths.map((p) => normalizePath(p)).filter(Boolean))];
  const locked = Boolean(state?.privacyLocked) || paths.length > PRIVACY_LIMIT;
  return {
    recordPaths: paths, entries, locked, pending,
    labelHidden: Boolean(state?.labelHidden), hasPrivatePaths: Boolean(state?.hasPrivatePaths) || paths.length > 0,
  };
}

/**
 * Privacy of one record. Throws PrivacyUnavailableError when any part cannot be read completely.
 * `project` needs only `_id`.
 */
export async function loadPrivacy(project, { resource, resourceId }) {
  return guarded(async () => {
    const key = { project: project._id, resource, resourceId };
    const [fromEvents, state, entries, pending] = await Promise.all([
      Event.distinct('redactedFields', key).maxTimeMS(TIMEOUT_MS),
      ResourceState.findOne(key).select('redactedFields privatePaths labelHidden hasPrivatePaths privacyLocked').maxTimeMS(TIMEOUT_MS).lean(),
      projectEntries(project._id),
      scrubPending(project._id),
    ]);
    if (!Array.isArray(fromEvents)) throw new PrivacyUnavailableError();
    return buildPrivacy({ recordPaths: [...fromEvents, ...(state?.privatePaths || []), ...(state?.redactedFields || [])], entries, state, pending });
  });
}

/** Privacy of many records of one or more projects, for lists. Map keyed by project and record. */
export async function loadPrivacyMany(rows) {
  return guarded(async () => {
    const byProject = new Map();
    for (const r of rows) {
      const id = String(r.project);
      if (!byProject.has(id)) byProject.set(id, new Map());
      byProject.get(id).set(keyOf(r), { resource: r.resource, resourceId: r.resourceId });
    }
    const out = new Map();
    for (const [projectId, keys] of byProject) {
      const list = [...keys.values()];
      const match = { project: rows.find((r) => String(r.project) === projectId).project, $or: list.map((k) => ({ resource: k.resource, resourceId: k.resourceId })) };
      const [grouped, states, entries, pending] = await Promise.all([
        Event.aggregate([{ $match: match }, { $unwind: '$redactedFields' }, { $group: { _id: { resource: '$resource', resourceId: '$resourceId' }, paths: { $addToSet: '$redactedFields' } } }]).option({ maxTimeMS: TIMEOUT_MS }),
        ResourceState.find(match).select('resource resourceId redactedFields privatePaths labelHidden hasPrivatePaths privacyLocked').maxTimeMS(TIMEOUT_MS).lean(),
        projectEntries(match.project),
        scrubPending(match.project),
      ]);
      const fromEvents = new Map(grouped.map((g) => [keyOf(g._id), g.paths]));
      const stateOf = new Map(states.map((s) => [keyOf(s), s]));
      for (const [k] of keys) {
        const state = stateOf.get(k);
        out.set(`${projectId}\u0000${k}`, buildPrivacy({ recordPaths: [...(fromEvents.get(k) || []), ...(state?.privatePaths || []), ...(state?.redactedFields || [])], entries, state, pending }));
      }
    }
    return { get: (row) => out.get(`${String(row.project)}\u0000${keyOf(row)}`) };
  });
}

// ------------------------------------------------------------------ deciding

/** True when the whole of `field` is private: a mark or an entry is the field or contains it. */
export function isFieldPrivate(field, privacy) {
  if (privacy.locked) return true;
  if (privacy.recordPaths.some((p) => isWithin(field, p))) return true;
  const named = privacy.entries.filter((e) => !e.includes('.'));
  const dotted = privacy.entries.filter((e) => e.includes('.'));
  return field.split('.').some((part) => named.includes(part)) || dotted.some((e) => field === e || field.startsWith(`${e}.`));
}

/** All private paths that apply to a value of `field`, for restores (removed or refused). */
export function privatePathsFor(privacy, record) {
  const fromEntries = record ? redactedPaths(redact(record, privacy.entries).redacted) : [];
  return [...new Set([...privacy.recordPaths, ...fromEntries])];
}

/** A value of `field` as history may show it: { value } , { value, partlyHidden } or { hidden }. */
export function maskValue(field, value, privacy) {
  if (isFieldPrivate(field, privacy)) return { hidden: true };
  const inside = privacy.recordPaths.filter((p) => isWithin(p, field) && plain(p) !== plain(field));
  let out = inside.length ? removeBelow(value, field, inside) : { value, matched: [] };
  let partly = out.matched.length > 0;
  // redact() also removes the names that are always removed, even with no entries.
  const red = redact(setPath({}, field, out.value), privacy.entries);
  if (red.redacted.length) {
    partly = true;
    if (!hasPath(red.value, field)) return { hidden: true };
    out = { value: getPath(red.value, field) };
  }
  return partly ? { value: out.value, partlyHidden: true } : { value: out.value };
}

/** A change { field, before?, after? } as history may show it. */
export function maskChange(change, privacy) {
  const out = { field: change.field };
  let hidden = false;
  let partly = false;
  for (const side of ['before', 'after', 'current']) {
    if (!Object.prototype.hasOwnProperty.call(change, side)) continue;
    const m = maskValue(change.field, change[side], privacy);
    if (m.hidden) { hidden = true; continue; }
    out[side] = m.value;
    partly ||= Boolean(m.partlyHidden);
  }
  if (hidden) return { field: change.field, hidden: true };
  return partly ? { ...out, partlyHidden: true } : out;
}

/** A whole record state as history may show it. */
export function maskState(state, privacy) {
  if (!state || typeof state !== 'object') return state;
  if (privacy.locked) return {};
  let out = removePaths(state, privacy.recordPaths.filter((p) => shared.isSafeSkipPath(p))).value;
  return redact(out, privacy.entries).value;
}

/** Whether a record's label may be shown. `labelField` is the field the event says it came from. */
export function isLabelHidden(privacy, labelField) {
  if (!privacy || privacy.locked || privacy.labelHidden) return true;
  if (labelField) return isFieldPrivate(labelField, privacy);
  // Origin unknown: hidden when the record has private paths or a cleanup is still running.
  return privacy.hasPrivatePaths || privacy.pending;
}

export const maskLabel = (label, privacy, labelField) => (label && !isLabelHidden(privacy, labelField) ? label : null);

// ------------------------------------------------------------------ search

/**
 * A condition that keeps label matches away from hidden labels. Null means label search is not
 * possible right now (too many hidden labels, a cleanup is running, or the lookup failed), and the
 * caller searches without labels.
 */
export async function labelSearchFilter(projectIds, contains) {
  try {
    const [hidden, privateRecords, legacy, pending] = await Promise.all([
      ResourceState.find({ project: { $in: projectIds }, $or: [{ labelHidden: true }, { privacyLocked: true }] }).select('project resource resourceId').limit(LABEL_SEARCH_LIMIT + 1).maxTimeMS(TIMEOUT_MS).lean(),
      ResourceState.find({ project: { $in: projectIds }, hasPrivatePaths: true }).select('project resource resourceId').limit(LABEL_SEARCH_LIMIT + 1).maxTimeMS(TIMEOUT_MS).lean(),
      // Records with private paths from before the flags existed: their events say so.
      Event.aggregate([
        { $match: { project: { $in: projectIds }, 'redactedFields.0': { $exists: true } } },
        { $group: { _id: { project: '$project', resource: '$resource', resourceId: '$resourceId' } } },
        { $limit: LABEL_SEARCH_LIMIT + 1 },
      ]).option({ maxTimeMS: TIMEOUT_MS }),
      Job.exists({ type: 'privacy.scrub', 'payload.project': { $in: projectIds.map(String) }, status: { $in: ['queued', 'running'] } }).maxTimeMS(TIMEOUT_MS),
    ]);
    if (pending || hidden.length > LABEL_SEARCH_LIMIT || privateRecords.length > LABEL_SEARCH_LIMIT || legacy.length > LABEL_SEARCH_LIMIT) return null;
    const pairs = (list) => list.map((r) => ({ project: r.project, resource: r.resource, resourceId: r.resourceId }));
    const entries = await Promise.all(projectIds.map((id) => projectEntries(id)));
    const labelFields = [...new Set(entries.flat())];
    const condition = { resourceLabel: contains };
    const and = [];
    // No label of a record with private paths is matched, whatever its origin: a label shown on one
    // event can be hidden on another, and search must never find what display hides.
    const excluded = [...hidden, ...privateRecords, ...legacy.map((g) => g._id)];
    if (excluded.length) and.push({ $nor: pairs(excluded) });
    // A label from a field the project excludes is never matched.
    if (labelFields.length) {
      and.push({ resourceLabelField: { $nin: labelFields } });
      for (const name of labelFields.filter((f) => !f.includes('.'))) and.push({ resourceLabelField: { $not: new RegExp(`(^|\\.)${name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}(\\.|$)`) } });
    }
    return and.length ? { ...condition, $and: and } : condition;
  } catch {
    return null;
  }
}

// ------------------------------------------------------------------ keeping marks

/**
 * The updates that record new private paths on a record's state: $addToSet only, plus flags that
 * are only ever set. Used when an event is committed and when a restore keeps fields private.
 */
export function markPrivate(paths, { labelField } = {}) {
  const clean = [...new Set((paths || []).map((p) => normalizePath(p)).filter(Boolean))];
  if (!clean.length) return null;
  const set = { hasPrivatePaths: true };
  if (labelField && clean.some((p) => isWithin(labelField, p) || isWithin(p, labelField))) set.labelHidden = true;
  return { $addToSet: { privatePaths: { $each: clean } }, $set: set };
}

/** Sets privacyLocked when a record has more private paths than UNDO checks. Never unsets it. */
export async function lockIfOverLimit(key, session = null) {
  const over = await ResourceState.exists({ ...key, [`privatePaths.${PRIVACY_LIMIT}`]: { $exists: true } }).session(session);
  if (over) await ResourceState.updateOne(key, { $set: { privacyLocked: true, labelHidden: true } }, { session });
}

/**
 * Whether a label of unknown origin shows a value that is private in this record's history. Reads
 * the stored events; any doubt counts as yes.
 */
export async function labelMatchesPrivateValue(key, labels, privacy) {
  try {
    const wanted = new Set(labels.filter(Boolean).map(String));
    if (!wanted.size) return false;
    const found = new Set();
    const collect = (value) => {
      if (value === null || value === undefined) return;
      if (typeof value !== 'object') { found.add(String(value)); return; }
      for (const child of Array.isArray(value) ? value : Object.values(value)) collect(child);
    };
    let count = 0;
    for await (const e of Event.find(key).select('payload').maxTimeMS(TIMEOUT_MS * 10).lean().cursor()) {
      if ((count += 1) > PRIVACY_LIMIT) return true;
      const payload = decodePayload(e.payload);
      const records = [payload.snapshot, ...(payload.changes || []).flatMap((c) => [setPath({}, c.field, c.before ?? null), setPath({}, c.field, c.after ?? null)])].filter(Boolean);
      for (const record of records) {
        for (const p of privacy.recordPaths) {
          const parts = removePaths(record, [p]);
          if (parts.matched.length) collect(extract(record, p));
        }
        const red = redact(record, privacy.entries);
        for (const r of red.redacted) collect(extract(record, normalizePath(r)));
      }
      for (const label of wanted) if (found.has(label)) return true;
    }
    return false;
  } catch {
    return true;
  }
}

/** The values at a path, items of arrays included ("images[].secret"). */
function extract(record, path) {
  const values = [];
  const walk = (node, parts) => {
    if (!parts.length) { values.push(node); return; }
    if (node === null || typeof node !== 'object') return;
    const [head, ...rest] = parts;
    const each = head.endsWith('[]');
    const k = each ? head.slice(0, -2) : head;
    if (!Object.prototype.hasOwnProperty.call(node, k)) return;
    if (each) { if (Array.isArray(node[k])) for (const item of node[k]) walk(item, rest); } else walk(node[k], rest);
  };
  if (path) walk(record, path.split('.'));
  return values;
}
