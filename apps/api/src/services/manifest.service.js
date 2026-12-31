import { readFileSync } from 'node:fs';
import shared from '@undo/shared';
import { AppError } from '../utils/errors.js';

/*
 * Manifest validation (docs/protocol/v2/01 section 3). The approved schema file itself is the rule:
 * protocol/manifest.schema.json is a byte-for-byte copy of docs/protocol/v2/schemas/manifest.schema.json
 * (a test keeps them identical), checked by the shared fail-closed schema checker.
 */
const SCHEMA = JSON.parse(readFileSync(new URL('../protocol/manifest.schema.json', import.meta.url), 'utf8'));
const check = shared.compileSchema(SCHEMA);

const invalid = (pointer) => new AppError(422, 'MANIFEST_INVALID', 'The manifest is not valid', { pointer });

/** Throws 422 MANIFEST_INVALID with the pointer of the first failure inside the manifest. */
export function validateManifest(manifest) {
  const failure = check(manifest);
  if (failure) throw invalid(failure.pointer);
  // Not expressible in the schema: a resource name is unique within one manifest, because grants
  // and later instructions are keyed by (instance, resource).
  const seen = new Set();
  manifest.resources.forEach((resource, n) => {
    if (seen.has(resource.name)) throw invalid(`/resources/${n}/name`);
    seen.add(resource.name);
  });
  return manifest;
}

/**
 * A server-built grant must satisfy the schema's grant definition. A failure here is a bug on
 * UNDO's side, never the caller's, so nothing about it is reported to the caller.
 */
export function assertGrantShape(grant) {
  const failure = check(grant, '#/$defs/grant');
  if (failure) throw new Error(`Computed grant does not match the schema at ${failure.pointer} (${failure.keyword})`);
  return grant;
}

export const MANIFEST_SCHEMA = SCHEMA;
