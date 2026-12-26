'use strict';

/*
 * What a Mongoose document holds in the database, and which parts of a value a schema calculates.
 *
 * UNDO records and restores stored data only. The schema's own toObject()/toJSON() settings
 * (virtuals, getters, transforms, a global mongoose.set('toObject')) describe how an application
 * presents a document and must never decide what UNDO sees. The options below override them.
 */

const { STORED_STATE_OPTIONS, isPlainObject } = require('@undo/shared');

/** The stored state of a document: no virtuals, no getters, no transform. */
const storedState = (doc) => doc.toObject(STORED_STATE_OPTIONS);

/** The schema that applies to a record, following discriminators. */
function schemaFor(model, record) {
  const key = model.schema.options.discriminatorKey;
  const name = record && key ? record[key] : undefined;
  const sub = name && model.discriminators?.[name];
  return (sub || model).schema;
}

const isDocumentArray = (type) => Boolean(type && (type.$isMongooseDocumentArray || (type.instance === 'Array' && type.schema && type.casterConstructor?.schema)));
const isSingleNested = (type) => Boolean(type && (type.$isSingleNested || type.instance === 'Embedded'));
const isOpaque = (type) => Boolean(type && (type.instance === 'Mixed' || type.instance === 'Map'));

/**
 * How a dotted field path is defined: 'stored', 'calculated' (a virtual), 'opaque' (inside a Mixed
 * or Map value) or 'unknown'. Follows single nested subdocuments.
 */
function classifyField(schema, field) {
  const parts = field.split('.');
  let current = schema;
  let base = '';
  for (let i = 0; i < parts.length; i += 1) {
    const path = base ? `${base}.${parts[i]}` : parts[i];
    const kind = current.pathType(path);
    if (kind === 'virtual') return 'calculated';
    if (kind === 'nested') { base = path; continue; }
    if (kind !== 'real') {
      // Mongoose answers 'real' for Map children too ("specs.$*"); anything else is not defined.
      return 'unknown';
    }
    const type = current.path(path);
    if (i === parts.length - 1) return 'stored';
    if (isOpaque(type)) return 'opaque';
    if (isSingleNested(type)) { current = type.schema; base = ''; continue; }
    // Arrays are one value in event fields; a path into one is not addressable.
    return 'unknown';
  }
  return 'stored';
}

/**
 * Paths, in the "[]" grammar, of every calculated (virtual) part of `value`, the content of `field`
 * of a record with `schema` (or the whole record when `field` is empty).
 * A virtual at the field itself is reported as the field.
 */
function calculatedPaths(schema, value, field = '') {
  const out = new Set();
  const visit = (sch, base, node, prefix) => {
    if (!isPlainObject(node)) return;
    for (const key of Object.keys(node)) {
      const path = base ? `${base}.${key}` : key;
      const outPath = prefix ? `${prefix}.${key}` : key;
      const kind = sch.pathType(path);
      if (kind === 'virtual') { out.add(outPath); continue; }
      if (kind === 'nested') { visit(sch, path, node[key], outPath); continue; }
      if (kind !== 'real') continue; // unknown keys are found by the write itself (D1)
      const type = sch.path(path);
      if (isDocumentArray(type) && Array.isArray(node[key])) {
        for (const item of node[key]) visit(type.schema || type.casterConstructor.schema, '', item, `${outPath}[]`);
      } else if (isSingleNested(type)) {
        visit(type.schema, '', node[key], outPath);
      }
    }
  };
  if (!field) {
    visit(schema, '', value, '');
    return [...out];
  }
  const kind = classifyField(schema, field);
  if (kind === 'calculated') return [field];
  // Wrap the value under its field so the walk sees the same structure as the whole record.
  const keys = field.split('.');
  let wrapped = value;
  for (let i = keys.length - 1; i >= 0; i -= 1) wrapped = { [keys[i]]: wrapped };
  visit(schema, '', wrapped, '');
  return [...out].filter((p) => p !== field && p.replace(/\[\]/g, '').startsWith(`${field}.`));
}

/** Every stored key name and dotted path at or below `field`; `opaque` when a Mixed or Map is inside. */
function definedBelow(schema, field) {
  const paths = new Set();
  const opaquePaths = new Set();
  const walk = (sch, prefix) => {
    sch.eachPath((path, type) => {
      const full = prefix ? `${prefix}.${path}` : path;
      paths.add(full);
      if (isOpaque(type)) opaquePaths.add(full);
      if (isDocumentArray(type)) walk(type.schema || type.casterConstructor.schema, full);
      else if (isSingleNested(type)) walk(type.schema, full);
    });
  };
  walk(schema, '');
  const under = (p) => !field || p === field || p.startsWith(`${field}.`);
  const keep = [...paths].filter(under);
  // Nothing defined there (or a Mixed or Map value): anything could be inside.
  const opaque = (Boolean(field) && !keep.length) || keep.some((p) => opaquePaths.has(p));
  return { names: new Set(keep.flatMap((p) => p.split('.'))), paths: new Set(keep), opaque };
}

/**
 * Whether excludeFields could remove something at or below `field` of this schema. Used before a
 * write, to refuse what an older UNDO server could not verify without the private value.
 */
function mayRedact(schema, field, excludeFields) {
  if (!excludeFields?.length) return false;
  const { names, paths, opaque } = definedBelow(schema, field);
  if (opaque) return true;
  return excludeFields.some((entry) => (entry.includes('.')
    ? paths.has(entry) || (field && (entry === field || field.startsWith(`${entry}.`)))
    : names.has(entry) || (field && field.split('.').includes(entry))));
}

module.exports = { storedState, schemaFor, classifyField, calculatedPaths, mayRedact };
