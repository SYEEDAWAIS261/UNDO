'use strict';

/*
 * Redaction removes a field completely. It never substitutes a mask such as "***",
 * because a mask would be written back into the customer's database by a restore.
 */

const CONTAINS = ['password', 'passwd', 'passphrase', 'apikey', 'secretkey', 'privatekey', 'cardnumber', 'creditcard', 'securitycode'];
const ENDS_WITH = ['token', 'secret'];
const EXACT = new Set(['pwd', 'cvv', 'cvc', 'cvv2', 'pin', 'otp', 'pan', 'authorization', 'cookie', 'ssn']);

/** Field names that are always removed, whatever the project's settings say. */
function isProhibitedField(name) {
  const key = String(name).toLowerCase().replace(/[^a-z0-9]/g, '');
  return EXACT.has(key) || CONTAINS.some((s) => key.includes(s)) || ENDS_WITH.some((s) => key.endsWith(s));
}

/**
 * Removes prohibited and excluded fields.
 *
 * An excluded entry without a dot ("email") matches that name at any depth.
 * An entry with a dot ("customer.email") matches that exact path.
 *
 * @returns {{ value: any, redacted: string[] }} the cleaned copy and the removed paths
 */
function redact(value, excluded = []) {
  const names = new Set(excluded.filter((f) => !f.includes('.')));
  const paths = new Set(excluded.filter((f) => f.includes('.')));
  const redacted = [];

  const visit = (node, path) => {
    if (Array.isArray(node)) return node.map((item, i) => visit(item, `${path}[${i}]`));
    if (node === null || typeof node !== 'object') return node;
    const out = {};
    for (const [key, child] of Object.entries(node)) {
      const childPath = path ? `${path}.${key}` : key;
      const plainPath = childPath.replace(/\[\d+\]/g, '');
      if (isProhibitedField(key) || names.has(key) || paths.has(plainPath)) redacted.push(childPath);
      else out[key] = visit(child, childPath);
    }
    return out;
  };

  return { value: visit(value, ''), redacted };
}

/**
 * True when something was removed from inside this field's value. Writing such a value back
 * would erase the removed part from the live record, so it must not be restored.
 */
function isFieldIncomplete(field, redactedPaths) {
  return redactedPaths.some((p) => p === field || p.startsWith(`${field}.`) || p.startsWith(`${field}[`));
}

/** The paths redact() reports, in the "[]" grammar of stored-paths.js, without duplicates. */
function redactedPaths(redacted) {
  const { normalizePath } = require('./stored-paths');
  return [...new Set((redacted || []).map((p) => normalizePath(p)).filter(Boolean))];
}

module.exports = { redact, isProhibitedField, isFieldIncomplete, redactedPaths };
