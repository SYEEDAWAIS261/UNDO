'use strict';

/*
 * A JSON Schema (draft 2020-12) checker for the keyword subset that the protocol v2 schemas use,
 * written here so the server validates against the approved schema files themselves, with no new
 * dependency. It fails closed: compiling a schema that uses any keyword outside the subset throws,
 * so a schema change can never be silently half-enforced.
 *
 * A refusal names the JSON pointer of the failing value and the keyword, never the value.
 */

const ANNOTATIONS = new Set(['$schema', '$id', '$comment', 'title', 'description', 'default', 'examples', 'deprecated', 'readOnly', 'writeOnly']);
const ASSERTIONS = new Set([
  '$defs', '$ref', 'type', 'enum', 'const', 'properties', 'patternProperties', 'additionalProperties', 'required',
  'propertyNames', 'maxProperties', 'minProperties', 'items', 'minItems', 'maxItems', 'uniqueItems', 'contains',
  'minLength', 'maxLength', 'pattern', 'minimum', 'maximum', 'allOf', 'anyOf', 'oneOf', 'not', 'if', 'then', 'else',
  'format',
]);

/*
 * `format` is asserted, not only annotated: a value the protocol calls a date-time must be one. Only
 * the formats the protocol schemas use are known; any other fails compilation (fail closed).
 * date-time is RFC 3339 section 5.6: full date, "T", full time with seconds, optional fraction and a
 * required offset ("Z" or ±hh:mm), with real calendar days and seconds 00-60 (60 only for 23:59).
 */
const DATE_TIME = /^(\d{4})-(\d{2})-(\d{2})[Tt](\d{2}):(\d{2}):(\d{2})(\.\d+)?([Zz]|[+-](\d{2}):(\d{2}))$/;
function isDateTime(value) {
  const m = DATE_TIME.exec(value);
  if (!m) return false;
  const [year, month, day, hour, minute, second] = m.slice(1, 7).map(Number);
  const leap = (year % 4 === 0 && year % 100 !== 0) || year % 400 === 0;
  const days = [31, leap ? 29 : 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31][month - 1];
  if (!days || day < 1 || day > days || hour > 23 || minute > 59 || second > 60) return false;
  if (second === 60 && !(hour === 23 && minute === 59)) return false;
  if (m[9] !== undefined && (Number(m[9]) > 23 || Number(m[10]) > 59)) return false;
  return true;
}
const FORMATS = { 'date-time': isDateTime };
const TYPES = new Set(['object', 'array', 'string', 'number', 'integer', 'boolean', 'null']);

const segment = (key) => String(key).replace(/~/g, '~0').replace(/\//g, '~1');
const unsegment = (s) => s.replace(/~1/g, '/').replace(/~0/g, '~');

const isObject = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);

/** Key-order-independent equality of JSON data. */
function equal(a, b) {
  if (a === b) return true;
  if (typeof a !== typeof b || a === null || b === null || typeof a !== 'object') return false;
  if (Array.isArray(a) !== Array.isArray(b)) return false;
  if (Array.isArray(a)) return a.length === b.length && a.every((v, i) => equal(v, b[i]));
  const ka = Object.keys(a);
  return ka.length === Object.keys(b).length && ka.every((k) => Object.hasOwn(b, k) && equal(a[k], b[k]));
}

function typeMatches(type, value) {
  switch (type) {
    case 'object': return isObject(value);
    case 'array': return Array.isArray(value);
    case 'string': return typeof value === 'string';
    case 'number': return typeof value === 'number' && Number.isFinite(value);
    case 'integer': return typeof value === 'number' && Number.isInteger(value);
    case 'boolean': return typeof value === 'boolean';
    case 'null': return value === null;
    default: return false;
  }
}

/** Checks every schema node once, at compile time, and prepares the regular expressions. */
function audit(node, where, patterns) {
  if (typeof node === 'boolean') return;
  if (!isObject(node)) throw new TypeError(`Schema at ${where} is not an object`);
  for (const [key, value] of Object.entries(node)) {
    if (ANNOTATIONS.has(key) || key.startsWith('x-')) continue;
    if (!ASSERTIONS.has(key)) throw new TypeError(`Schema keyword "${key}" at ${where} is not supported`);
    const at = `${where}/${segment(key)}`;
    if (['properties', 'patternProperties', '$defs'].includes(key)) {
      for (const [name, sub] of Object.entries(value)) audit(sub, `${at}/${segment(name)}`, patterns);
      if (key === 'patternProperties') for (const name of Object.keys(value)) patterns.set(name, new RegExp(name, 'u'));
    } else if (['allOf', 'anyOf', 'oneOf'].includes(key)) {
      value.forEach((sub, n) => audit(sub, `${at}/${n}`, patterns));
    } else if (['items', 'additionalProperties', 'propertyNames', 'contains', 'not', 'if', 'then', 'else'].includes(key)) {
      if (Array.isArray(value)) throw new TypeError(`Tuple "${key}" at ${where} is not supported`);
      audit(value, at, patterns);
    } else if (key === 'pattern') {
      patterns.set(value, new RegExp(value, 'u'));
    } else if (key === 'format') {
      if (!Object.hasOwn(FORMATS, value)) throw new TypeError(`Format "${value}" at ${where} is not supported`);
    } else if (key === 'type') {
      for (const t of [].concat(value)) if (!TYPES.has(t)) throw new TypeError(`Type "${t}" at ${where} is not supported`);
    } else if (key === '$ref' && !value.startsWith('#')) {
      throw new TypeError(`Only references inside the same schema are supported (${where})`);
    }
  }
}

/**
 * Compiles `root`. Returns check(value, entry = '#') -> null when valid, else { pointer, keyword }.
 * `entry` selects a sub-schema by pointer, for example '#/$defs/grant'.
 */
function compileSchema(root) {
  const patterns = new Map();
  audit(root, '#', patterns);

  const resolve = (ref) => {
    if (ref === '#') return root;
    if (!ref.startsWith('#/')) throw new TypeError(`Unsupported reference ${ref}`);
    let node = root;
    for (const part of ref.slice(2).split('/').map(unsegment)) {
      if (!isObject(node) || !Object.hasOwn(node, part)) throw new TypeError(`Reference ${ref} does not resolve`);
      node = node[part];
    }
    return node;
  };

  /** Returns null when `value` is valid, otherwise the first failure in a fixed order. */
  function check(schema, value, pointer) {
    if (schema === true) return null;
    if (schema === false) return { pointer, keyword: 'false' };
    const fail = (keyword, at = pointer) => ({ pointer: at, keyword });

    if (schema.$ref !== undefined) {
      const failure = check(resolve(schema.$ref), value, pointer);
      if (failure) return failure;
    }
    if (schema.type !== undefined && ![].concat(schema.type).some((t) => typeMatches(t, value))) return fail('type');
    if (schema.const !== undefined && !equal(schema.const, value)) return fail('const');
    if (schema.enum !== undefined && !schema.enum.some((e) => equal(e, value))) return fail('enum');

    if (typeof value === 'string') {
      const length = [...value].length; // code points, as the specification counts
      if (schema.minLength !== undefined && length < schema.minLength) return fail('minLength');
      if (schema.maxLength !== undefined && length > schema.maxLength) return fail('maxLength');
      if (schema.pattern !== undefined && !patterns.get(schema.pattern).test(value)) return fail('pattern');
      if (schema.format !== undefined && !FORMATS[schema.format](value)) return fail('format');
    }
    if (typeof value === 'number') {
      if (schema.minimum !== undefined && value < schema.minimum) return fail('minimum');
      if (schema.maximum !== undefined && value > schema.maximum) return fail('maximum');
    }
    if (Array.isArray(value)) {
      if (schema.minItems !== undefined && value.length < schema.minItems) return fail('minItems');
      if (schema.maxItems !== undefined && value.length > schema.maxItems) return fail('maxItems');
      if (schema.uniqueItems === true) {
        for (let i = 1; i < value.length; i += 1) {
          for (let j = 0; j < i; j += 1) if (equal(value[i], value[j])) return fail('uniqueItems', `${pointer}/${i}`);
        }
      }
      if (schema.items !== undefined) {
        for (let i = 0; i < value.length; i += 1) {
          const failure = check(schema.items, value[i], `${pointer}/${i}`);
          if (failure) return failure;
        }
      }
      if (schema.contains !== undefined && !value.some((v, i) => !check(schema.contains, v, `${pointer}/${i}`))) return fail('contains');
    }
    if (isObject(value)) {
      const keys = Object.keys(value);
      if (schema.maxProperties !== undefined && keys.length > schema.maxProperties) return fail('maxProperties');
      if (schema.minProperties !== undefined && keys.length < schema.minProperties) return fail('minProperties');
      for (const name of schema.required || []) if (!Object.hasOwn(value, name)) return fail('required');
      if (schema.propertyNames !== undefined) {
        for (const key of keys) if (check(schema.propertyNames, key, `${pointer}/${segment(key)}`)) return fail('propertyNames', `${pointer}/${segment(key)}`);
      }
      for (const key of keys) {
        const at = `${pointer}/${segment(key)}`;
        let matched = false;
        if (schema.properties && Object.hasOwn(schema.properties, key)) {
          matched = true;
          const failure = check(schema.properties[key], value[key], at);
          if (failure) return failure;
        }
        for (const [source, sub] of Object.entries(schema.patternProperties || {})) {
          if (!patterns.get(source).test(key)) continue;
          matched = true;
          const failure = check(sub, value[key], at);
          if (failure) return failure;
        }
        if (!matched && schema.additionalProperties !== undefined) {
          const failure = schema.additionalProperties === false ? fail('additionalProperties', at) : check(schema.additionalProperties, value[key], at);
          if (failure) return failure;
        }
      }
    }

    for (const sub of schema.allOf || []) {
      const failure = check(sub, value, pointer);
      if (failure) return failure;
    }
    if (schema.anyOf && !schema.anyOf.some((sub) => !check(sub, value, pointer))) return fail('anyOf');
    if (schema.oneOf && schema.oneOf.filter((sub) => !check(sub, value, pointer)).length !== 1) return fail('oneOf');
    if (schema.not !== undefined && !check(schema.not, value, pointer)) return fail('not');
    if (schema.if !== undefined) {
      const branch = check(schema.if, value, pointer) ? schema.else : schema.then;
      if (branch !== undefined) {
        const failure = check(branch, value, pointer);
        if (failure) return failure;
      }
    }
    return null;
  }

  return (value, entry = '#') => check(resolve(entry), value, '');
}

module.exports = { compileSchema, jsonEqual: equal };
