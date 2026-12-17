import { authenticate } from '../middleware/authenticate.js';
import { validate } from '../middleware/validate.js';

/**
 * Routes are declared as data:
 *   { method, path, auth, tag, summary, params, query, body, status, limiter, handler }
 *
 * The same declaration mounts the route, validates its input and documents it in OpenAPI, so an
 * endpoint cannot exist without validation rules, an access level and documentation.
 *
 * auth: 'public' | 'user' | 'credential' | 'user-or-credential' | 'admin'
 */
export function mountRoutes(router, routes) {
  for (const route of routes) {
    const chain = [];
    if (route.limiter) chain.push(route.limiter);
    chain.push(authenticate(route.auth));
    chain.push(validate(route));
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

class Reply {
  constructor(data, meta) { Object.assign(this, { data, meta }); }
}
export const reply = (data, meta) => new Reply(data, meta);
