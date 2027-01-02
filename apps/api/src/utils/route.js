import shared from '@undo/shared';
import { authenticate } from '../middleware/authenticate.js';
import { authenticateCredentialV2 } from '../services/signature.service.js';
import { AppError } from './errors.js';
import { validate } from '../middleware/validate.js';
import { enforceScopes } from '../services/scope.service.js';

const ACCEPTS_KEYS = new Set(['credential', 'user-or-credential']);

/**
 * Routes are declared as data:
 *   { method, path, auth, tag, summary, params, query, body, status, limiter, handler }
 *
 * The same declaration mounts the route, validates its input and documents it in OpenAPI, so an
 * endpoint cannot exist without validation rules, an access level and documentation.
 *
 * auth: 'public' | 'user' | 'credential' | 'user-or-credential' | 'admin'
 * scopes: what an API key needs, required on every route that accepts keys (see scope.service.js).
 *   [] means any active key. Signed-in users are governed by their project role instead.
 */
export function mountRoutes(router, routes) {
  for (const route of routes) {
    assertScopesDeclared(route);
    const chain = [];
    if (route.limiter) chain.push(route.limiter);
    chain.push(authenticate(route.auth));
    chain.push(validate(route));
    if (ACCEPTS_KEYS.has(route.auth)) chain.push(async (req, _res, next) => { await enforceScopes(route, req); next(); });
    chain.push(async (req, res) => {
      const result = await route.handler({
        req, res, auth: req.auth, params: req.valid.params, query: req.valid.query, body: req.valid.body,
      });
      if (res.headersSent) return;
      const { data, meta } = result instanceof Reply ? result : { data: result };
      res.status(route.status || 200).json({ success: true, data: data ?? null, ...(meta ? { meta } : {}) });
    });
    router[route.method](route.path, ...chain);
  }
  return router;
}

/** A route that accepts API keys cannot be mounted without saying which scopes they need. */
export function assertScopesDeclared(route) {
  if (!ACCEPTS_KEYS.has(route.auth)) {
    if (route.scopes !== undefined) throw new Error(`${route.method.toUpperCase()} ${route.path} does not accept API keys, so it cannot declare scopes`);
    return;
  }
  const s = route.scopes;
  const ok = Array.isArray(s) || Array.isArray(s?.anyOf) || (typeof s?.when === 'function' && typeof s.describe === 'string');
  if (!ok) throw new Error(`${route.method.toUpperCase()} ${route.path} accepts API keys but declares no scopes`);
}

/*
 * Protocol v2 routes (mounted under /api/v2, docs/protocol/v2/07 section 3). Declared like v1 routes,
 * with `auth: 'connector-v2'`, `instanceForm: 'register' | 'instance'` and `scopes`. The chain:
 *   raw body (mounted with the router: never express.json, never decompressed)
 *   -> v2 signature over those raw bytes, nonce, mode and instance checks
 *   -> scopes
 *   -> one strict JSON pass (J1–J6) on the bytes the signature covered; a failure here has already
 *      used up the nonce
 *   -> the route's own `parse(body)` -> handler
 * Errors name a JSON pointer at most, never a value from the request.
 */
const BODY_METHODS = new Set(['post', 'put', 'patch']);

export function mountV2Routes(router, routes) {
  for (const route of routes) {
    if (route.auth !== 'connector-v2' || !['register', 'instance'].includes(route.instanceForm)) {
      throw new Error(`${route.method.toUpperCase()} ${route.path} is not a protocol v2 route declaration`);
    }
    if (!Array.isArray(route.scopes)) throw new Error(`${route.method.toUpperCase()} ${route.path} must declare its scopes as a list`);
    const chain = [];
    if (route.limiter) chain.push(route.limiter);
    chain.push(async (req, _res, next) => { req.auth = await authenticateCredentialV2(req, { instanceForm: route.instanceForm }); next(); });
    // Scopes before the body (01 section 2, step 4): a key that may not call the route never gets
    // its body parsed. v2 scopes are declared per route, never derived from the body.
    chain.push(async (req, _res, next) => { await enforceScopes(route, req); next(); });
    // Limits that need to know who is calling: after the signature and the scopes, before the body.
    if (route.afterAuth) chain.push(async (req, _res, next) => { await route.afterAuth(req.auth, req); next(); });
    chain.push((req, _res, next) => { req.v2Body = BODY_METHODS.has(route.method) ? strictBody(req) : undefined; next(); });
    chain.push(async (req, res) => {
      const body = route.parse ? route.parse(req.v2Body, req) : req.v2Body;
      const result = await route.handler({ req, res, auth: req.auth, params: req.params, body });
      if (res.headersSent) return;
      const { data, meta } = result instanceof Reply ? result : { data: result };
      res.status(route.status || 200).json({ success: true, data: data ?? null, ...(meta ? { meta } : {}) });
    });
    router[route.method](route.path, ...chain);
  }
  return router;
}

const MESSAGES = {
  INVALID_JSON: 'The request body is not valid JSON',
  DUPLICATE_KEY: 'The request body repeats a key in one object',
  LONE_SURROGATE: 'The request body contains a lone surrogate',
  INVALID_NUMBER: 'The request body contains a number that is not valid JSON',
  NUMBER_OUT_OF_RANGE: 'The request body contains a number outside the supported range',
  FORBIDDEN_KEY: 'The request body uses a key that is not allowed',
  TOO_DEEP: 'The request body is nested too deeply',
};

/** J1 media type and charset, then J1–J6 on the raw bytes. */
function strictBody(req) {
  const type = String(req.headers['content-type'] || '').toLowerCase().split(';').map((p) => p.trim());
  const charset = type.find((p) => p.startsWith('charset='));
  if (type[0] !== 'application/json' || (charset && charset !== 'charset=utf-8')) {
    throw new AppError(400, 'INVALID_JSON', 'Send the body as application/json in UTF-8');
  }
  try {
    return shared.parseStrictJson(Buffer.isBuffer(req.rawBody) ? req.rawBody : Buffer.alloc(0));
  } catch (error) {
    if (!(error instanceof shared.ProtocolInputError)) throw error;
    throw new AppError(400, error.code, MESSAGES[error.code] || MESSAGES.INVALID_JSON, error.pointer ? { pointer: error.pointer } : undefined);
  }
}

class Reply {
  constructor(data, meta) { Object.assign(this, { data, meta }); }
}
export const reply = (data, meta) => new Reply(data, meta);
