/*
 * Checks what a customer application reports after it applied a restore.
 *
 * "applied" is believed only when every obligation (shared/obligations.js) is met:
 *   - by value, when the report shows the value: UNDO compares it itself, or
 *   - by a private check, when the application removed the value for privacy. UNDO then trusts the
 *     authenticated application's true/false answer. It does not prove the database was inspected:
 *     a compromised application or a stolen key are outside this guarantee.
 * A private check for a value UNDO can see is refused, so it can never replace verification.
 *
 * Everything the RESTORE event says comes from the verified report, not from what was sent: the
 * database's own values, without the private and skipped parts.
 */
import shared from '@undo/shared';

const {
  isEqual, isSafeSkipPath, normalizePath, isWithin, plain, removePaths, removeBelow, buildObligations, isRedacted, obligationKey,
  SKIP_REASONS, CHECKS, redact, redactedPaths, setPath, hasPath, getPath,
} = shared;

const MAX_LIST = 500;
const own = (obj, key) => Object.prototype.hasOwnProperty.call(obj || {}, key);

class Refused extends Error {
  constructor(message) { super(message); this.code = 'VERIFICATION_FAILED'; }
}
const refuse = (message) => { throw new Refused(`Your application reported success, but ${message}. Check this record manually`); };

function readSkipped(list) {
  if (list === undefined) return [];
  if (!Array.isArray(list) || list.length > MAX_LIST) refuse('its list of skipped fields is not valid');
  const seen = new Set();
  return list.map((s) => {
    if (!s || !isSafeSkipPath(s.field) || !SKIP_REASONS.includes(s.reason) || seen.has(s.field)) refuse('its list of skipped fields is not valid');
    seen.add(s.field);
    return { field: s.field, reason: s.reason };
  });
}

function readRedacted(list) {
  if (list === undefined) return [];
  if (!Array.isArray(list) || list.length > MAX_LIST) refuse('its list of private fields is not valid');
  return [...new Set(list.map((p) => {
    const n = normalizePath(p);
    if (!n) refuse('its list of private fields is not valid');
    return n;
  }))];
}

function readChecks(list) {
  if (list === undefined) return new Map();
  if (!Array.isArray(list) || list.length > MAX_LIST * 3) refuse('its private checks are not valid');
  const out = new Map();
  for (const c of list) {
    if (!c || !isSafeSkipPath(c.field) || !CHECKS.includes(c.check) || typeof c.ok !== 'boolean') refuse('its private checks are not valid');
    const key = obligationKey(c);
    if (out.has(key)) refuse(`it reported "${c.field}" twice`);
    out.set(key, c.ok);
  }
  return out;
}

const sameEntry = (a, b) => Boolean(a && b) && a.exists === b.exists && (!a.exists || isEqual(a.value, b.value));

/**
 * @param request the RecoveryRequest, decoded payload passed separately
 * @param result the application's report (status "applied")
 * @param context { changes, record, sentPrivatePaths, knownState, entries }
 * @returns {{ skippedFields, verification, privateFields, notices, event: { snapshot } | { changes } }}
 * @throws Refused with code VERIFICATION_FAILED, or an error with code NOTHING_RESTORED
 */
export function verifyApplied(request, result, { changes, record, sentPrivatePaths = [], knownState = {}, entries = [] }) {
  for (const k of ['recoveryId', 'resource', 'resourceId']) {
    const expected = k === 'recoveryId' ? request.publicId : request[k];
    const given = result[k];
    // Results from current SDKs always name their restore. Older ones may not, unless they claim more.
    const claimsMore = result.skippedFields || result.redactedFields || result.privateChecks;
    if ((given !== undefined || claimsMore) && String(given) !== String(expected)) refuse('the result belongs to a different restore');
  }
  const mode = record ? 'recreate' : 'fields';
  const skippedFields = readSkipped(result.skippedFields);
  const skipped = skippedFields.map((s) => s.field);
  const redacted = readRedacted(result.redactedFields);
  const checks = readChecks(result.privateChecks);
  const privatePaths = (sentPrivatePaths || []).filter(isSafeSkipPath);
  const ignore = [...skipped, ...privatePaths];
  const fields = mode === 'recreate' ? Object.keys(record) : changes.map((c) => c.field);

  // Every skipped path belongs to what was requested and removes something from it.
  for (const s of skipped) {
    if (mode === 'recreate') {
      if (!fields.includes(plain(s).split('.')[0]) || !removePaths(record, [s]).matched.length) refuse(`it skipped "${s}", which was not part of this restore`);
      continue;
    }
    const parent = changes.find((c) => isWithin(s, c.field));
    const removes = parent && (plain(s) === plain(parent.field) || (parent.action === 'set' && removeBelow(parent.value, parent.field, [s]).matched.length));
    if (!removes) refuse(`it skipped "${s}", which was not part of this restore`);
  }
  // Every private path lies within something that was requested.
  for (const r of redacted) if (!fields.some((f) => isWithin(r, f) || isWithin(f, r))) refuse(`it kept "${r}" private, which was not part of this restore`);

  // A path the application says it kept private must really be missing from what it reported.
  // Otherwise a visible value could be "proved" by a private check instead of being compared.
  for (const r of redacted) {
    if (mode === 'recreate') {
      if (result.record && typeof result.record === 'object' && removePaths(result.record, [r]).matched.length) refuse(`it kept "${r}" private but reported its value`);
      continue;
    }
    for (const side of ['before', 'after']) {
      for (const [f, entry] of Object.entries(result[side] && typeof result[side] === 'object' ? result[side] : {})) {
        if (!entry?.exists) continue;
        if (isWithin(f, r) || (isWithin(r, f) && removeBelow(entry.value, f, [r]).matched.length)) refuse(`it kept "${r}" private but reported its value`);
      }
    }
  }

  const topSkipped = mode === 'fields' ? fields.filter((f) => skipped.includes(f)) : [];
  const nothingLeft = mode === 'fields'
    ? topSkipped.length === fields.length
    : Object.keys(removePaths(record, skipped).value).length === 0;
  if (nothingLeft) {
    const error = new Error('Every requested field is calculated by the application, so nothing could be restored');
    error.code = 'NOTHING_RESTORED';
    throw error;
  }

  const obligations = buildObligations({ mode, changes, record, skipped, privatePaths });
  const used = new Set();
  const verification = [];
  const notices = new Set();
  for (const o of obligations) {
    const key = obligationKey(o);
    if (isRedacted(o, redacted)) {
      if (!checks.has(key)) refuse(`it kept "${o.location}" private without saying whether "${o.field}" is correct`);
      if (checks.get(key) !== true) refuse(`"${o.field}" does not have the restored value`);
      used.add(key);
      verification.push({ field: o.field, check: o.check, by: 'application' });
      continue;
    }
    if (checks.has(key)) refuse(`it sent a private check for "${o.field}", whose value UNDO can see`);
    verification.push({ field: o.field, check: o.check, by: 'value' });
    if (mode === 'recreate') {
      const reported = result.record;
      if (!reported || typeof reported !== 'object') refuse('it did not return the recreated record');
      if (o.check === 'absent') {
        if (removePaths(reported, [o.field]).matched.length) refuse(`"${o.field}" is calculated but was stored`);
        continue;
      }
      const expected = removePaths(record, ignore).value[o.field];
      if (!own(reported, o.field) || !isEqual(removePaths({ [o.field]: reported[o.field] }, ignore).value[o.field], expected)) refuse(`"${o.field}" does not have the restored value`);
      continue;
    }
    const after = result.after && typeof result.after === 'object' ? result.after : {};
    if (o.check === 'unchanged') {
      if (!sameEntry(result.before?.[o.field], after[o.field])) refuse(`"${o.field}" was skipped but its stored value changed`);
      if (after[o.field].exists) notices.add('CALCULATED_FIELD_STORED');
      continue;
    }
    const got = after[o.location];
    if (!got || typeof got !== 'object') refuse(`"${o.location}" does not have the restored value`);
    if (o.check === 'absent') {
      if (got.exists && removeBelow(got.value, o.location, [o.field]).matched.length) refuse(`"${o.field}" is calculated but was stored`);
      continue;
    }
    const change = changes.find((c) => c.field === o.field);
    const ok = change.action === 'unset'
      ? got.exists === false
      : got.exists === true && isEqual(removeBelow(got.value, o.field, ignore).value, removeBelow(change.value, o.field, ignore).value);
    if (!ok) refuse(`"${o.field}" does not have the restored value`);
  }
  for (const key of checks.keys()) if (!used.has(key)) refuse('it sent a private check that belongs to nothing in this restore');

  // ---- the RESTORE event, from the verified report
  const privateFields = new Set(redacted);
  let event;
  if (mode === 'recreate') {
    const keys = Object.keys(removePaths(record, ignore).value);
    let snapshot = {};
    for (const k of keys) if (own(result.record, k)) snapshot[k] = result.record[k];
    snapshot = removePaths(snapshot, [...redacted, ...ignore]).value;
    const red = redact(snapshot, entries);
    redactedPaths(red.redacted).forEach((p) => privateFields.add(p));
    event = { snapshot: red.value };
  } else {
    const out = [];
    for (const c of changes) {
      // A skipped field was not touched (its "unchanged" obligation proved it), so the RESTORE
      // event does not claim any change of it.
      if (topSkipped.includes(c.field)) continue;
      const known = hasPath(knownState, c.field) ? { exists: true, value: getPath(knownState, c.field) } : { exists: false };
      const touched = redacted.some((r) => isWithin(r, c.field) || isWithin(c.field, r)) || isEntryPrivate(c.field, result.after?.[c.field], entries);
      if (touched) {
        // A value with a private part is not stored in UNDO at all: the field leaves the state.
        redacted.filter((r) => isWithin(r, c.field) || isWithin(c.field, r)).forEach((p) => privateFields.add(p));
        privateFields.add(c.field);
        if (known.exists) out.push({ field: c.field, before: known.value });
        continue;
      }
      const live = result.after?.[c.field];
      const value = live?.exists ? removeBelow(live.value, c.field, ignore).value : undefined;
      if (live?.exists && isEqual(known.exists ? known.value : undefined, value) && known.exists) continue;
      if (!live?.exists && !known.exists) continue;
      out.push({ field: c.field, ...(known.exists ? { before: known.value } : {}), ...(live?.exists ? { after: value } : {}) });
    }
    event = { changes: out };
  }
  return { skippedFields, verification, privateFields: [...privateFields].slice(0, MAX_LIST), notices: [...notices], event };
}

function isEntryPrivate(field, live, entries) {
  // Always-removed names (passwords, tokens) count even when the project excludes nothing.
  const probe = setPath({}, field, live?.exists ? live.value : null);
  return redact(probe, entries).redacted.length > 0;
}

export const isRefused = (error) => error instanceof Refused;
