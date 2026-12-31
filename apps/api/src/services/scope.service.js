import shared from '@undo/shared';
import { ApiCredential } from '../models/index.js';
import { logger } from '../config/logger.js';
import { AppError } from '../utils/errors.js';
import { audit } from './audit.service.js';

const { SCOPES, SCOPE_INFO, SCOPE_PRESETS, V1_SCOPES, V2_SCOPES } = shared;
const AUDIT_EVERY_MS = 3600_000;

/** A key stored without a list was created before scopes existed. */
export const isLegacyCredential = (credential) => credential.scopes == null;

/**
 * The scopes a key holds, in the canonical order. A key from before scopes holds the v1 scopes, a
 * fixed list: a scope added later, such as connector:register, never reaches it by default. Only a
 * v2 key (with a mode) can hold a v2 scope; a legacy key with one stored is read without it.
 */
export const effectiveScopes = (credential) => {
  if (isLegacyCredential(credential)) return [...V1_SCOPES];
  const allowed = credential.mode ? V2_SCOPES : V1_SCOPES;
  return allowed.filter((s) => credential.scopes.includes(s));
};

/** Signed-in people are governed by their project role, not by scopes. */
export const hasScope = (auth, scope) => auth.type !== 'credential' || effectiveScopes(auth.credential).includes(scope);

/** Puts a list in the canonical order and drops repeats. */
export const normalizeScopes = (list) => SCOPES.filter((s) => list.includes(s));

/** For the dashboard: names, descriptions and presets, so labels live in one place. */
export const scopeCatalog = () => ({
  scopes: SCOPES.map((name) => ({ name, ...SCOPE_INFO[name] })),
  presets: Object.fromEntries(Object.entries(SCOPE_PRESETS).map(([name, list]) => [name, [...list]])),
  // Protocol v2 keys only: offered when a key is created with a mode.
  v2: {
    scopes: shared.V2_ONLY_SCOPES.map((name) => ({ name, ...shared.V2_SCOPE_INFO[name] })),
    presets: Object.fromEntries(Object.entries(shared.V2_SCOPE_PRESETS).map(([name, list]) => [name, [...list]])),
    modes: ['single_instance', 'multi_instance'],
  },
});

/**
 * A route's requirement, as declared on it:
 *   ['a', 'b']                  every scope listed
 *   { anyOf: ['a', 'b'] }        at least one of them
 *   { when(valid), describe }   decided from the validated input; `describe` documents it
 */
export function requirementFor(route, valid) {
  const declared = typeof route.scopes?.when === 'function' ? route.scopes.when(valid) : route.scopes;
  return Array.isArray(declared) ? { allOf: declared } : declared;
}

const label = (scope) => `${(SCOPE_INFO[scope] || shared.V2_SCOPE_INFO[scope]).label} (${scope})`;
const listed = (scopes, word) => (scopes.length === 1 ? label(scopes[0])
  : `${scopes.slice(0, -1).map(label).join(', ')} ${word} ${label(scopes.at(-1))}`);

/** The scopes the key lacks, or null when the requirement is met. */
export function missingFor(granted, requirement) {
  if (requirement.anyOf) return requirement.anyOf.some((s) => granted.includes(s)) ? null : { anyOf: requirement.anyOf };
  const missing = requirement.allOf.filter((s) => !granted.includes(s));
  return missing.length ? { allOf: missing } : null;
}

export function insufficientScope(missing) {
  const message = missing.anyOf
    ? `This API key needs the ${listed(missing.anyOf, 'or')} permission. Create a key with it on the API keys page`
    : `This API key does not have the ${listed(missing.allOf, 'and')} permission. Create a key with it on the API keys page`;
  return new AppError(403, 'INSUFFICIENT_SCOPE', message, missing.anyOf ? { anyOf: missing.anyOf } : { required: missing.allOf });
}

/**
 * Refuses a signed request whose key lacks what the route needs. Runs after the signature and the
 * input were checked, so only the holder of a valid key learns which scope is missing, and before
 * the handler, so nothing is written.
 */
export async function enforceScopes(route, req) {
  if (req.auth?.type !== 'credential') return;
  const missing = missingFor(effectiveScopes(req.auth.credential), requirementFor(route, req.valid));
  if (!missing) return;
  await recordDenial(req, route, missing.allOf?.[0] || missing.anyOf[0]).catch((err) => logger.warn({ err }, 'Could not record a refused API request'));
  throw insufficientScope(missing);
}

/**
 * Keeps the last refusal on the key for the dashboard. The server warning and the security audit
 * entry are written at most once per key and scope per hour, so a misconfigured connector that
 * retries every few seconds floods neither the server log nor the audit log. Repeats within the hour
 * are logged at debug level only.
 */
async function recordDenial(req, route, scope) {
  const { credential, project } = req.auth;
  const now = new Date();
  const where = `${route.method.toUpperCase()} ${route.path}`;
  const fields = { credential: credential.publicId, project: project.publicId, scope, route: where };
  const field = `deniedAt.${scope}`;
  const fresh = await ApiCredential.updateOne(
    { _id: credential._id, $or: [{ [field]: { $exists: false } }, { [field]: { $lt: new Date(now - AUDIT_EVERY_MS) } }] },
    { $set: { [field]: now, lastDenied: { scope, route: where, at: now } } },
  );
  if (!fresh.modifiedCount) {
    logger.debug(fields, 'API request refused again: the key lacks a scope');
    await ApiCredential.updateOne({ _id: credential._id }, { $set: { lastDenied: { scope, route: where, at: now } } });
    return;
  }
  logger.warn(fields, 'API request refused: the key lacks a scope. Further refusals for this key and scope are logged at debug level for an hour');
  await audit({
    category: 'security', action: 'credential.scope_denied', actor: { credential: credential._id, label: credential.name },
    project: project._id, target: credential.publicId, details: { scope, route: where }, req,
  });
}
