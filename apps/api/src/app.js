import crypto from 'node:crypto';
import express from 'express';
import helmet from 'helmet';
import cors from 'cors';
import cookieParser from 'cookie-parser';
import pinoHttp from 'pino-http';
import swaggerUi from 'swagger-ui-express';
import { env } from './config/env.js';
import { logger } from './config/logger.js';
import { isDatabaseReady } from './config/database.js';
import { apiLimiter, trustedProxyCheck } from './middleware/limits.js';
import { errorHandler, notFoundHandler } from './middleware/errors.js';
import { mountRoutes, mountV2Routes } from './utils/route.js';
import { AppError } from './utils/errors.js';
import { overloadGuard } from './middleware/overload.js';
import { buildOpenApi } from './openapi/document.js';
import { logSafe } from './utils/safe-error.js';
import { routes, v2Routes } from './routes/index.js';

/** Signatures cover the exact bytes received, so they are kept next to the parsed body. */
const keepRawBody = (req, _res, buffer) => { req.rawBody = buffer; };
const jsonBody = (limit) => express.json({ limit, verify: keepRawBody, strict: true });

/** `maxInFlight` overrides MAX_INFLIGHT_REQUESTS, for tests of the shared budget. */
export function createApp({ maxInFlight = env.MAX_INFLIGHT_REQUESTS } = {}) {
  const app = express();
  app.disable('x-powered-by');
  app.set('trust proxy', env.TRUST_PROXY_HOPS);
  app.set('query parser', 'simple');
  app.use(trustedProxyCheck());

  app.use(pinoHttp({
    logger,
    genReqId: (req, res) => {
      const id = `req_${crypto.randomUUID()}`;
      res.setHeader('X-Request-Id', id);
      return id;
    },
    autoLogging: { ignore: (req) => req.url.startsWith('/health') || req.url.endsWith('/integrations/restores/claim') },
    serializers: {
      // Query strings can hold record identifiers, so only the path is logged.
      req: (req) => ({ id: req.id, method: req.method, path: req.url.split('?')[0] }),
      res: (res) => ({ status: res.statusCode }),
      err: logSafe,
    },
  }));

  // testInstallation appears only when it is true, so a production installation reveals nothing new.
  app.get('/health/live', (_req, res) => res.json({ status: 'ok', ...(env.TEST_INSTALLATION ? { testInstallation: true } : {}) }));
  app.get('/health/ready', (_req, res) => {
    const ready = isDatabaseReady();
    res.status(ready ? 200 : 503).json({ status: ready ? 'ok' : 'unavailable', database: ready });
  });

  const openapi = buildOpenApi(routes, { v2Routes });
  app.get('/api/openapi.json', cors(), (_req, res) => res.json(openapi));
  // Swagger UI needs inline styles, so it gets its own policy.
  app.use('/api/docs', helmet({ contentSecurityPolicy: { directives: { defaultSrc: ["'self'"], styleSrc: ["'self'", "'unsafe-inline'"], imgSrc: ["'self'", 'data:'], upgradeInsecureRequests: null } } }), swaggerUi.serve, swaggerUi.setup(openapi, { customSiteTitle: 'UNDO API reference' }));

  app.use(helmet({ contentSecurityPolicy: { directives: { defaultSrc: ["'none'"], frameAncestors: ["'none'"] } } }));
  app.use(cors({
    origin: env.corsOrigins, credentials: true, maxAge: 600,
    allowedHeaders: ['Content-Type', 'Authorization', 'X-Requested-With'], exposedHeaders: ['X-Request-Id', 'Retry-After', 'Content-Disposition'],
  }));

  // One in-flight budget for the whole process: v1 and v2 requests are counted together, so the
  // limit is what MAX_INFLIGHT_REQUESTS says whatever mix of routes arrives.
  const inFlight = overloadGuard(maxInFlight);
  app.locals.inFlight = inFlight;

  const api = express.Router();
  api.use((_req, res, next) => { res.setHeader('Cache-Control', 'no-store'); next(); });
  api.use(inFlight);
  api.use(apiLimiter);
  api.use((_req, _res, next) => {
    if (!isDatabaseReady()) throw new AppError(503, 'DATABASE_UNAVAILABLE', 'The service is temporarily unavailable. Try again shortly');
    next();
  });
  api.use('/events/batch', jsonBody('10mb'));
  api.use(['/events', '/integrations/restores'], jsonBody('1mb'));
  api.use(jsonBody('200kb'));
  api.use(cookieParser());
  mountRoutes(api, routes);

  app.use('/api/v1', api);

  // Protocol v2 (docs/protocol/v2). Its own router, so the v1 parser and routes above stay exactly as
  // they are: the body is read as raw bytes, never by express.json, and parsed by the strict v2
  // reader only after the signature over those bytes was checked (07 section 3).
  const apiV2 = express.Router();
  apiV2.use((_req, res, next) => { res.setHeader('Cache-Control', 'no-store'); next(); });
  apiV2.use(inFlight);
  apiV2.use(apiLimiter);
  apiV2.use((_req, _res, next) => {
    if (!isDatabaseReady()) throw new AppError(503, 'DATABASE_UNAVAILABLE', 'The service is temporarily unavailable. Try again shortly');
    next();
  });
  // The signature covers the bytes as received (07 section 3), so a v2 body is never decompressed:
  // an encoded body is refused before it is read, and inflate stays off as a second guard.
  apiV2.use((req, _res, next) => {
    const encoding = String(req.headers['content-encoding'] || 'identity').trim().toLowerCase();
    if (encoding !== 'identity') throw new AppError(400, 'INVALID_JSON', 'Send the body uncompressed: protocol v2 does not accept a Content-Encoding');
    next();
  });
  apiV2.use(express.raw({ type: () => true, limit: '512kb', inflate: false }), (req, _res, next) => {
    req.rawBody = Buffer.isBuffer(req.body) ? req.body : Buffer.alloc(0);
    req.body = undefined;
    next();
  });
  mountV2Routes(apiV2, v2Routes);
  app.use('/api/v2', apiV2);

  app.use(notFoundHandler);
  app.use(errorHandler);
  return app;
}
