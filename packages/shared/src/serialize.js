'use strict';

const MAX_DEPTH = 32;
const FORBIDDEN_KEYS = new Set(['__proto__', 'constructor', 'prototype']);

class SerializationError extends Error {
  constructor(message, path) {
    super(path ? `${message} (at "${path}")` : message);
    this.name = 'SerializationError';
    this.code = 'SERIALIZATION_ERROR';
    this.path = path;
  }
}

/**
 * Converts an application value to plain JSON data.
 *
 * Values that JSON would corrupt silently (NaN, binary, circular references) throw instead,
 * because a corrupted historical value could later be written back by a restore.
 */
function serialize(value, path = '', depth = 0, seen = new Set()) {
  if (value === null) return null;
  const type = typeof value;
  if (type === 'string' || type === 'boolean') return value;
  if (type === 'number') {
    if (!Number.isFinite(value)) throw new SerializationError('NaN and Infinity cannot be recorded', path);
    return value;
  }
  if (type === 'bigint') return value.toString();
  if (type === 'undefined' || type === 'function' || type === 'symbol') return undefined;

  if (value instanceof Date) {
    if (Number.isNaN(value.getTime())) throw new SerializationError('Invalid date', path);
    return value.toISOString();
  }
  // ObjectId before the binary check: the BSON type has a toHexString method.
  if (typeof value.toHexString === 'function') return value.toHexString();
  if (value._bsontype === 'Decimal128') return value.toString();
  if (ArrayBuffer.isView(value) || value instanceof ArrayBuffer || value._bsontype === 'Binary') {
    throw new SerializationError('Binary values cannot be recorded. Exclude this field or store a reference', path);
  }
  if (depth > MAX_DEPTH) throw new SerializationError(`Value is nested deeper than ${MAX_DEPTH} levels`, path);
  if (seen.has(value)) throw new SerializationError('Circular reference', path);

  seen.add(value);
  try {
    if (Array.isArray(value) || value instanceof Set) {
      return Array.from(value, (item, i) => {
        const out = serialize(item, `${path}[${i}]`, depth + 1, seen);
        return out === undefined ? null : out;
      });
    }
    if (value instanceof Map) return serialize(Object.fromEntries(value), path, depth + 1, seen);
    // A Mongoose document: what is stored, never virtuals, getters or the schema's transform.
    if (typeof value.toObject === 'function') {
      return serialize(value.toObject({ virtuals: false, getters: false, transform: false, depopulate: true, flattenMaps: true }), path, depth + 1, seen);
    }
    // Other libraries' objects. Kept for compatibility: toJSON() may return presentation values,
    // so pass plain stored data where it matters (see docs: Field tracking).
    if (typeof value.toJSON === 'function') return serialize(value.toJSON(), path, depth + 1, seen);

    const out = {};
    for (const key of Object.keys(value)) {
      const childPath = path ? `${path}.${key}` : key;
      if (FORBIDDEN_KEYS.has(key)) throw new SerializationError(`"${key}" is not an allowed field name`, childPath);
      const child = serialize(value[key], childPath, depth + 1, seen);
      if (child !== undefined) out[key] = child;
    }
    return out;
  } finally {
    seen.delete(value);
  }
}

/** JSON with object keys sorted, so equal data always produces equal text. */
function canonicalJson(value) {
  return JSON.stringify(sortKeys(value));
}

function sortKeys(value) {
  if (Array.isArray(value)) return value.map(sortKeys);
  if (value && typeof value === 'object') {
    const out = {};
    for (const key of Object.keys(value).sort()) out[key] = sortKeys(value[key]);
    return out;
  }
  return value;
}

/** Deep equality over JSON data. Key order does not matter; array order does. */
function isEqual(a, b) {
  if (a === b) return true;
  if (typeof a !== 'object' || typeof b !== 'object' || a === null || b === null) return false;
  if (Array.isArray(a) !== Array.isArray(b)) return false;
  const keysA = Object.keys(a);
  if (keysA.length !== Object.keys(b).length) return false;
  return keysA.every((key) => Object.prototype.hasOwnProperty.call(b, key) && isEqual(a[key], b[key]));
}

module.exports = { serialize, canonicalJson, isEqual, SerializationError, FORBIDDEN_KEYS };
