'use strict';

const { isEqual, FORBIDDEN_KEYS } = require('./serialize');

/*
 * A change is { field, before?, after? }.
 *   - `field` is a dotted path to a leaf ("specs.ram").
 *   - A missing `before` or `after` key means the field did not exist on that side.
 *     This is different from null, and it survives a JSON round trip.
 *   - Arrays are compared and restored as one value. Index-based array patches are not safe
 *     to replay after the array has been reordered.
 */

const own = (obj, key) => Object.prototype.hasOwnProperty.call(obj, key);

function isPlainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

/** Objects whose keys cannot be addressed with a dotted path are treated as a single value. */
function isAddressable(obj) {
  return Object.keys(obj).every((key) => key !== '' && !key.includes('.') && !key.startsWith('$'));
}

function isSafePath(path) {
  if (typeof path !== 'string' || path === '' || path.length > 512) return false;
  return path.split('.').every((part) => part !== '' && !part.startsWith('$') && !FORBIDDEN_KEYS.has(part));
}

function diff(before, after) {
  const changes = [];
  walk(before || {}, after || {}, '', changes);
  return changes;
}

function walk(before, after, prefix, changes) {
  const keys = new Set([...Object.keys(before), ...Object.keys(after)]);
  for (const key of keys) {
    const field = prefix ? `${prefix}.${key}` : key;
    const inBefore = own(before, key);
    const inAfter = own(after, key);
    const a = before[key];
    const b = after[key];
    if (inBefore && inAfter) {
      if (isEqual(a, b)) continue;
      if (isPlainObject(a) && isPlainObject(b) && isAddressable(a) && isAddressable(b)) {
        walk(a, b, field, changes);
        continue;
      }
    }
    const change = { field };
    if (inBefore) change.before = a;
    if (inAfter) change.after = b;
    changes.push(change);
  }
}

/** Every top-level field of a record, as "this field now has this value". */
function flattenFields(record) {
  return diff({}, record).map(({ field, after }) => ({ field, value: after }));
}

function getPath(obj, path) {
  let node = obj;
  for (const part of path.split('.')) {
    if (node === null || typeof node !== 'object' || !own(node, part)) return undefined;
    node = node[part];
  }
  return node;
}

function hasPath(obj, path) {
  let node = obj;
  for (const part of path.split('.')) {
    if (node === null || typeof node !== 'object' || !own(node, part)) return false;
    node = node[part];
  }
  return true;
}

function assertSafe(path) {
  if (!isSafePath(path)) throw new Error(`Unsafe field path: ${String(path).slice(0, 80)}`);
}

/** Returns a copy with one path set. Siblings are shared, never modified. */
function setPath(obj, path, value) {
  assertSafe(path);
  const [head, ...rest] = path.split('.');
  const base = isPlainObject(obj) ? obj : {};
  return { ...base, [head]: rest.length ? setPath(base[head], rest.join('.'), value) : value };
}

/** Returns a copy with one path removed. */
function unsetPath(obj, path) {
  assertSafe(path);
  if (!hasPath(obj, path)) return obj;
  const [head, ...rest] = path.split('.');
  const copy = { ...obj };
  if (rest.length) copy[head] = unsetPath(copy[head], rest.join('.'));
  else delete copy[head];
  return copy;
}

function applyChanges(state, changes) {
  return changes.reduce(
    (acc, c) => (own(c, 'after') ? setPath(acc, c.field, c.after) : unsetPath(acc, c.field)),
    state || {},
  );
}

function revertChanges(state, changes) {
  return changes.reduceRight(
    (acc, c) => (own(c, 'before') ? setPath(acc, c.field, c.before) : unsetPath(acc, c.field)),
    state || {},
  );
}

module.exports = {
  diff, applyChanges, revertChanges, flattenFields, getPath, hasPath, setPath, unsetPath, isPlainObject, isSafePath,
};
