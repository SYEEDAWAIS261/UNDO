'use strict';

/*
 * Paths for skipped, private and redacted parts of a record.
 *
 * Grammar: segments separated by ".". A segment is a key, or a key followed by "[]", which means
 * "the array at this key, every item of it". Numeric indexes ("images.0", "images[0]") are not
 * part of the grammar; redact() reports them, and normalizePath() turns them into "[]".
 *
 * Event changes never use "[]": arrays are compared and restored as one value (see diff.js).
 * These paths only describe parts of values, for removePaths(), skippedFields and redactedFields.
 */

const { FORBIDDEN_KEYS } = require('./serialize');

const SKIP_REASONS = Object.freeze(['calculated', 'not_stored']);
const KEY = /^[^.[\]$][^.[\]]*$/;
const MAX_PATH = 512;

const own = (obj, key) => Object.prototype.hasOwnProperty.call(obj, key);
const isObject = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);

/** [{ key, each }] for a path, or null when it does not follow the grammar. */
function parsePath(path) {
  if (typeof path !== 'string' || !path || path.length > MAX_PATH) return null;
  const parts = [];
  for (const raw of path.split('.')) {
    const each = raw.endsWith('[]');
    const key = each ? raw.slice(0, -2) : raw;
    if (!KEY.test(key) || FORBIDDEN_KEYS.has(key)) return null;
    parts.push({ key, each });
  }
  return parts;
}

const isSafeSkipPath = (path) => parsePath(path) !== null;

/** "images[3].secret" and "images.3.secret" become "images[].secret". Returns null when unsafe. */
function normalizePath(path) {
  if (typeof path !== 'string') return null;
  const replaced = path.replace(/\[\d+\]/g, '[]').replace(/\.(\d+)(?=\.|$)/g, '[]');
  return isSafeSkipPath(replaced) ? replaced : null;
}

/** "images[].id" -> "images.id": the path with the array markers removed. */
const plain = (path) => path.replace(/\[\]/g, '');

/** True when `path` is `parent` or lies inside it, at a segment boundary. Both in grammar form. */
function isWithin(path, parent) {
  const p = plain(path);
  const f = plain(parent);
  return p === f || p.startsWith(`${f}.`);
}

/** True when one path lies inside the other, either way. */
const overlaps = (a, b) => isWithin(a, b) || isWithin(b, a);

function removeOne(value, parts) {
  const [{ key, each }, ...rest] = parts;
  if (!isObject(value) || !own(value, key)) return { value, removed: false };
  const child = value[key];
  if (!rest.length) {
    if (each && !Array.isArray(child)) return { value, removed: false };
    const copy = { ...value };
    delete copy[key];
    return { value: copy, removed: true };
  }
  if (each) {
    if (!Array.isArray(child)) return { value, removed: false };
    let removed = false;
    const items = child.map((item) => {
      const out = removeOne(item, rest);
      removed ||= out.removed;
      return out.value;
    });
    return removed ? { value: { ...value, [key]: items }, removed } : { value, removed: false };
  }
  if (Array.isArray(child)) return { value, removed: false }; // an array needs "[]" to be entered
  const out = removeOne(child, rest);
  return out.removed ? { value: { ...value, [key]: out.value }, removed: true } : { value, removed: false };
}

/**
 * Returns a copy without the given paths, and which of them removed something.
 * Unsafe paths throw: they must be rejected before this is called.
 */
function removePaths(value, paths) {
  let current = value;
  const matched = [];
  for (const path of paths || []) {
    const parts = parsePath(path);
    if (!parts) throw new Error(`Unsafe path: ${String(path).slice(0, 80)}`);
    const out = removeOne(current, parts);
    if (out.removed) matched.push(path);
    current = out.value;
  }
  return { value: current, matched };
}

/**
 * Removes the paths that lie strictly inside `field` from `value`, the content of that field.
 * `field` is an event field: a dotted object path without "[]". Paths are absolute ("images[].id").
 * Returns { value, matched } like removePaths().
 */
function removeBelow(value, field, paths) {
  const keys = field.split('.');
  const inside = (paths || []).filter((p) => isWithin(p, field) && plain(p) !== plain(field));
  if (!inside.length) return { value, matched: [] };
  let wrapped = value;
  for (let i = keys.length - 1; i >= 0; i -= 1) wrapped = { [keys[i]]: wrapped };
  const out = removePaths(wrapped, inside);
  let node = out.value;
  for (const key of keys) node = node[key];
  return { value: node, matched: out.matched };
}

/** True when `value` holds something at `path`, a path relative to the value's own root. */
function containsPath(value, path) {
  return removePaths(value, [path]).matched.length > 0;
}

/** Names of a stored-state toObject() call: what is in the database, nothing calculated. */
const STORED_STATE_OPTIONS = Object.freeze({ virtuals: false, getters: false, transform: false, depopulate: true, flattenMaps: true });

module.exports = {
  SKIP_REASONS, STORED_STATE_OPTIONS, parsePath, isSafeSkipPath, normalizePath, plain, isWithin, overlaps, removePaths, removeBelow, containsPath,
};
