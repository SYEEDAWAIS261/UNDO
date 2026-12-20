import { authenticate } from '../middleware/authenticate.js';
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

class Reply {
  constructor(data, meta) { Object.assign(this, { data, meta }); }
}
export const reply = (data, meta) => new Reply(data, meta);
