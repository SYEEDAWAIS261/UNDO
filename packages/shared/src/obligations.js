'use strict';

/*
 * What a finished restore must prove, worked out the same way by the SDK and by the server.
 *
 * Each obligation has a location: the part of the report that holds its evidence. When nothing
 * at that location was removed for privacy, the server checks the evidence itself, by value.
 * When something there was removed, the application must send a private check for it instead:
 * a true/false result it worked out on the raw stored data. A private check for a location that
 * was not redacted is refused, so an attestation can never replace a value the server can see.
 *
 *   equals_requested  the stored value equals the requested one (skipped and private parts removed)
 *   absent            a skipped calculated path is not stored
 *   unchanged         a skipped field holds exactly what it held before the restore
 */

const { removePaths, overlaps } = require('./stored-paths');

const CHECKS = Object.freeze(['equals_requested', 'absent', 'unchanged']);
const root = (path) => path.replace(/\[\]/g, '').split('.')[0];
const key = (o) => `${o.check}:${o.field}`;

/**
 * @param {{ mode: 'fields'|'recreate', changes?: Array, record?: object, skipped?: string[], privatePaths?: string[] }} input
 * @returns {Array<{ check, field, location, of?: string }>}
 */
function buildObligations({ mode, changes = [], record, skipped = [], privatePaths = [] }) {
  const out = [];
  if (mode === 'recreate') {
    const clean = removePaths(record || {}, [...skipped, ...privatePaths]).value;
    for (const field of Object.keys(clean)) out.push({ check: 'equals_requested', field, location: field });
    for (const field of skipped) out.push({ check: 'absent', field, location: root(field) });
    return out;
  }
  const fields = changes.map((c) => c.field);
  const top = new Set(skipped.filter((s) => fields.includes(s)));
  for (const field of fields) {
    if (top.has(field)) {
      out.push({ check: 'unchanged', field, location: field });
      continue;
    }
    out.push({ check: 'equals_requested', field, location: field });
    for (const s of skipped) {
      if (s !== field && s.replace(/\[\]/g, '').startsWith(`${field}.`)) out.push({ check: 'absent', field: s, location: field });
    }
  }
  return out;
}

/** Whether an obligation's evidence was touched by privacy redaction. */
const isRedacted = (obligation, redactedFields) => (redactedFields || []).some((r) => overlaps(r, obligation.location));

module.exports = { CHECKS, buildObligations, isRedacted, obligationKey: key };
