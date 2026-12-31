'use strict';

/*
 * Protocol v2 JSON input rules J1–J6 and the number profile UNDO-NUM-1
 * (docs/protocol/v2/07-auth-signatures-canonical-json-errors.md sections 3 and 4).
 *
 * One scanning pass over the raw bytes. JSON.parse cannot be used: it accepts duplicate keys, lone
 * surrogates, rounded integers above 2^53 and 1e400 without a trace. A refusal carries a fixed code
 * and the JSON pointer of the failure, never the value that failed.
 */

const MAX_SAFE = Number.MAX_SAFE_INTEGER; // 9007199254740991
const NUMBER_TOKEN = /^-?(0|[1-9]\d*)(\.\d+)?([eE][+-]?\d+)?$/;
const LONE_SURROGATE = /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/;
const FORBIDDEN_KEYS = new Set(['__proto__', 'constructor', 'prototype']);
const ESCAPES = { '"': '"', '\\': '\\', '/': '/', b: '\b', f: '\f', n: '\n', r: '\r', t: '\t' };
const BODY_MAX_DEPTH = 40;
/** v1 serialize accepts records of at most 33 nested objects or arrays. */
const RECORD_MAX_DEPTH = 33;

class ProtocolInputError extends Error {
  constructor(code, pointer = '') {
    super(code);
    this.name = 'ProtocolInputError';
    this.code = code;
    this.pointer = pointer;
  }
}

/** RFC 6901: "~" becomes "~0" and "/" becomes "~1". */
const pointerSegment = (key) => String(key).replace(/~/g, '~0').replace(/\//g, '~1');
const child = (pointer, key) => `${pointer}/${pointerSegment(key)}`;

const hasLoneSurrogate = (text) => LONE_SURROGATE.test(text);

/**
 * UNDO-NUM-1 check of one number token, on the token text. Returns the number (-0 becomes 0).
 */
function checkNumberToken(token, pointer = '') {
  if (!NUMBER_TOKEN.test(token)) throw new ProtocolInputError('INVALID_NUMBER', pointer);
  const value = Number(token);
  if (!Number.isFinite(value)) throw new ProtocolInputError('NUMBER_OUT_OF_RANGE', pointer);
  // A non-zero mantissa that rounds to 0, such as 1e-400.
  if (value === 0 && /[1-9]/.test(token.split(/[eE]/)[0])) throw new ProtocolInputError('NUMBER_OUT_OF_RANGE', pointer);
  if (Math.abs(value) > MAX_SAFE) throw new ProtocolInputError('NUMBER_OUT_OF_RANGE', pointer);
  return value === 0 ? 0 : value;
}

/**
 * Parses `bytes` (a Buffer or Uint8Array) under J1–J6.
 *   topLevel: 'object' (request bodies) or 'any' (canonical-form vectors)
 *   maxDepth: nesting limit, the outermost container counting as 1
 */
function parseStrictJson(bytes, { topLevel = 'object', maxDepth = BODY_MAX_DEPTH } = {}) {
  if (!(bytes instanceof Uint8Array)) throw new TypeError('parseStrictJson needs the raw bytes');
  // J1: a byte-order mark is refused; the fatal decoder refuses invalid UTF-8.
  if (bytes.length >= 3 && bytes[0] === 0xef && bytes[1] === 0xbb && bytes[2] === 0xbf) throw new ProtocolInputError('INVALID_JSON');
  let text;
  try {
    text = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes);
  } catch {
    throw new ProtocolInputError('INVALID_JSON');
  }

  let i = 0;
  const fail = (code, pointer = '') => { throw new ProtocolInputError(code, pointer); };
  const skipSpace = () => { while (i < text.length && (text[i] === ' ' || text[i] === '\t' || text[i] === '\n' || text[i] === '\r')) i += 1; };

  const readString = (pointer) => {
    i += 1; // opening quote
    let out = '';
    for (;;) {
      if (i >= text.length) fail('INVALID_JSON', pointer);
      const c = text[i];
      if (c === '"') { i += 1; break; }
      if (c.charCodeAt(0) < 0x20) fail('INVALID_JSON', pointer);
      if (c === '\\') {
        const e = text[i + 1];
        if (Object.hasOwn(ESCAPES, e)) { out += ESCAPES[e]; i += 2; continue; }
        const hex = text.slice(i + 2, i + 6);
        if (e === 'u' && /^[0-9a-fA-F]{4}$/.test(hex)) { out += String.fromCharCode(parseInt(hex, 16)); i += 6; continue; }
        fail('INVALID_JSON', pointer);
      }
      out += c;
      i += 1;
    }
    // J3: after unescaping, escaped or raw.
    if (hasLoneSurrogate(out)) fail('LONE_SURROGATE', pointer);
    return out;
  };

  const readValue = (depth, pointer) => {
    skipSpace();
    const c = text[i];
    if (c === '{' || c === '[') {
      if (depth + 1 > maxDepth) fail('TOO_DEEP', pointer);
      i += 1;
      skipSpace();
      if (c === '[') {
        const list = [];
        if (text[i] === ']') { i += 1; return list; }
        for (;;) {
          list.push(readValue(depth + 1, child(pointer, list.length)));
          skipSpace();
          if (text[i] === ',') { i += 1; continue; }
          if (text[i] === ']') { i += 1; return list; }
          fail('INVALID_JSON', pointer);
        }
      }
      const object = {};
      const seen = new Set();
      if (text[i] === '}') { i += 1; return object; }
      for (;;) {
        skipSpace();
        if (text[i] !== '"') fail('INVALID_JSON', pointer);
        const key = readString(pointer);
        const at = child(pointer, key);
        if (seen.has(key)) fail('DUPLICATE_KEY', at); // J4, compared after unescaping
        if (FORBIDDEN_KEYS.has(key)) fail('FORBIDDEN_KEY', at); // J6
        seen.add(key);
        skipSpace();
        if (text[i] !== ':') fail('INVALID_JSON', pointer);
        i += 1;
        // defineProperty: never runs a setter, whatever the key.
        Object.defineProperty(object, key, { value: readValue(depth + 1, at), enumerable: true, writable: true, configurable: true });
        skipSpace();
        if (text[i] === ',') { i += 1; continue; }
        if (text[i] === '}') { i += 1; return object; }
        fail('INVALID_JSON', pointer);
      }
    }
    if (c === '"') return readString(pointer);
    if (text.startsWith('true', i)) { i += 4; return true; }
    if (text.startsWith('false', i)) { i += 5; return false; }
    if (text.startsWith('null', i)) { i += 4; return null; }
    const token = /^[-+0-9.eE]+/.exec(text.slice(i, i + 400));
    if (!token) fail('INVALID_JSON', pointer);
    i += token[0].length;
    return checkNumberToken(token[0], pointer); // J5
  };

  skipSpace();
  if (topLevel === 'object' && text[i] !== '{') fail('INVALID_JSON'); // J2: one top-level object
  const value = readValue(0, '');
  skipSpace();
  if (i !== text.length) fail('INVALID_JSON');
  return value;
}

/** A value's nesting: 0 for a scalar, 1 + its deepest child for an object or array. */
function containerDepth(value) {
  if (!value || typeof value !== 'object') return 0;
  let deepest = 0;
  for (const v of Object.values(value)) deepest = Math.max(deepest, containerDepth(v));
  return 1 + deepest;
}

/** The J6 record rule: a record value may nest at most 33 containers, what v1 serialize accepts. */
function checkRecordDepth(value, pointer) {
  if (containerDepth(value) > RECORD_MAX_DEPTH) throw new ProtocolInputError('TOO_DEEP', pointer);
  return value;
}

module.exports = {
  ProtocolInputError, parseStrictJson, checkNumberToken, hasLoneSurrogate, containerDepth, checkRecordDepth,
  pointerSegment, BODY_MAX_DEPTH, RECORD_MAX_DEPTH, MAX_SAFE_NUMBER: MAX_SAFE,
};
