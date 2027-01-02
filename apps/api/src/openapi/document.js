import { readFileSync } from 'node:fs';
import { z } from 'zod';

const SECURITY = {
  public: [],
  user: [{ userToken: [] }],
  admin: [{ userToken: [] }],
  credential: [{ signedRequest: [] }],
  'user-or-credential': [{ userToken: [] }, { signedRequest: [] }],
};
const NOTE = {
  admin: 'Platform administrators only.',
  credential: 'Needs a signed API request. The SDK signs requests for you.',
  'user-or-credential': 'Accepts a signed-in user or a signed API request.',
};

/** The scopes an API key needs, as the route declares them: a list (all), anyOf, or a described condition. */
function describeScopes(scopes) {
  if (Array.isArray(scopes)) return scopes.length ? scopes.join(' and ') : 'none: any active API key';
  if (scopes.anyOf) return scopes.anyOf.join(' or ');
  return scopes.describe;
}
function scopeNote(scopes) {
  if (scopes === undefined) return false;
  if (Array.isArray(scopes) && !scopes.length) return 'API key scopes: none. Any active API key can call it.';
  return `API key scopes: ${describeScopes(scopes)}. A key without them is refused with 403 INSUFFICIENT_SCOPE.`;
}

const json = (schema) => {
  const { $schema: _omit, ...rest } = z.toJSONSchema(schema, { io: 'input', unrepresentable: 'any' });
  return rest;
};

function parameters(schema, location) {
  if (!schema) return [];
  const { properties = {}, required = [] } = json(schema);
  return Object.entries(properties).map(([name, s]) => ({ name, in: location, required: location === 'path' || (required.includes(name) && s.default === undefined), schema: s }));
}

/** The approved v2 manifest schema, with its references rewritten to point inside components. */
function manifestComponent() {
  const { $schema: _s, $id: _i, ...schema } = JSON.parse(readFileSync(new URL('../protocol/manifest.schema.json', import.meta.url), 'utf8'));
  const text = JSON.stringify(schema).replaceAll('"#/$defs/', '"#/components/schemas/ConnectorManifest/$defs/');
  return JSON.parse(text);
}

/** The heartbeat body, from the byte copy of the approved schema. */
function heartbeatComponent() {
  const { $schema: _s, $id: _i, ...schema } = JSON.parse(readFileSync(new URL('../protocol/heartbeat.schema.json', import.meta.url), 'utf8'));
  return schema;
}
/** Path parameters of a v2 route: only installation ids so far. */
const v2PathParameters = (path) => [...path.matchAll(/:(\w+)/g)].map(([, name]) => ({
  name, in: 'path', required: true,
  schema: name === 'instanceId' ? { type: 'string', pattern: '^cin_[a-z0-9]{24}$' } : { type: 'string' },
  ...(name === 'instanceId' ? { description: 'The installation id; it must equal the signed x-undo-instance header.' } : {}),
}));
const jsonBody = (ref) => ({ requestBody: { required: true, content: { 'application/json': { schema: { $ref: ref } } } } });

const V2_ERRORS = 'Errors use the v1 envelope. `details` carries codes and JSON pointers only, never a value from the request.';

/** Protocol v2 operations: served under /api/v2 (a path-level server), signed with protocol v2. */
function v2Paths(v2Routes) {
  const paths = {};
  for (const route of v2Routes) {
    const path = route.path.replace(/:(\w+)/g, '{$1}');
    paths[path] ??= { servers: [{ url: '/api/v2' }] };
    paths[path][route.method] = {
      tags: [route.tag],
      summary: route.summary,
      description: [route.description, 'Needs a protocol v2 signed request (`signedRequestV2`). Legacy (v1) keys are refused with 403 `CREDENTIAL_MODE_NOT_ALLOWED`.', scopeNote(route.scopes), V2_ERRORS].filter(Boolean).join('\n\n'),
      operationId: `v2_${route.method}_${route.path.replace(/[^a-zA-Z]+/g, '_').replace(/^_|_$/g, '')}`,
      security: [{ signedRequestV2: [] }],
      'x-undo-scopes': describeScopes(route.scopes),
      'x-undo-instance-form': route.instanceForm === 'register' ? 'register:<instanceKey>' : 'cin_<id>',
      parameters: v2PathParameters(route.path),
      ...(route.method === 'post' && route.path === '/connectors/:instanceId/heartbeat' ? jsonBody('#/components/schemas/ConnectorHeartbeat') : {}),
      ...(route.method === 'post' && route.path === '/connectors/register' ? {
        requestBody: {
          required: true,
          content: {
            'application/json': {
              schema: {
                type: 'object', additionalProperties: false, required: ['protocol', 'instanceKey', 'manifest'],
                properties: {
                  protocol: { type: 'object', additionalProperties: false, required: ['supported'], properties: { supported: { type: 'array', minItems: 1, maxItems: 10, items: { type: 'string', pattern: '^\\d{1,3}\\.\\d{1,3}$' } } } },
                  instanceKey: { type: 'string', pattern: '^[A-Za-z0-9_-]{22,64}$', description: 'Generated once by the connector and persisted. An identifier, not a secret.' },
                  manifest: { $ref: '#/components/schemas/ConnectorManifest' },
                },
              },
            },
          },
        },
      } : {}),
      responses: {
        [route.status || 200]: { description: 'Success', content: { 'application/json': { schema: { $ref: '#/components/schemas/Success' } } } },
        default: { description: 'Error', content: { 'application/json': { schema: { $ref: '#/components/schemas/Error' } } } },
      },
    };
  }
  return paths;
}

/** Builds the OpenAPI 3.1 document from the route declarations that the server mounts. */
export function buildOpenApi(routes, { serverUrl = '/api/v1', v2Routes = [] } = {}) {
  const paths = {};
  for (const route of routes) {
    const path = route.path.replace(/:(\w+)/g, '{$1}');
    paths[path] ??= {};
    paths[path][route.method] = {
      tags: [route.tag],
      summary: route.summary,
      description: [route.description, NOTE[route.auth], scopeNote(route.scopes)].filter(Boolean).join('\n\n') || undefined,
      operationId: `${route.method}_${route.path.replace(/[^a-zA-Z]+/g, '_').replace(/^_|_$/g, '')}`,
      security: SECURITY[route.auth],
      ...(route.scopes !== undefined ? { 'x-undo-scopes': describeScopes(route.scopes) } : {}),
      parameters: [...parameters(route.params, 'path'), ...parameters(route.query, 'query')],
      ...(route.body ? { requestBody: { required: true, content: { 'application/json': { schema: json(route.body) } } } } : {}),
      responses: {
        [route.status || 200]: { description: 'Success', content: { 'application/json': { schema: { $ref: '#/components/schemas/Success' } } } },
        default: { description: 'Error', content: { 'application/json': { schema: { $ref: '#/components/schemas/Error' } } } },
      },
    };
  }
  return {
    openapi: '3.1.0',
    info: {
      title: 'UNDO API', version: '1.0.0',
      description: 'Change history and recovery for connected applications. Successful responses have the form `{ success: true, data, meta? }`. Errors have the form `{ success: false, error: { code, message, details?, requestId } }`. A `503 SERVER_BUSY` answer with `Retry-After` was refused before any work was done: send the same request again after that many seconds.',
    },
    servers: [{ url: serverUrl }],
    tags: [...new Set([...routes, ...v2Routes].map((r) => r.tag))].map((name) => ({ name })),
    paths: { ...paths, ...v2Paths(v2Routes) },
    components: {
      securitySchemes: {
        userToken: { type: 'http', scheme: 'bearer', bearerFormat: 'JWT', description: 'Access token from POST /auth/login or /auth/refresh.' },
        signedRequest: { type: 'apiKey', in: 'header', name: 'X-Undo-Key', description: 'Public key, sent together with X-Undo-Timestamp, X-Undo-Nonce and X-Undo-Signature. See the Security guide for the signature format.' },
        signedRequestV2: { type: 'apiKey', in: 'header', name: 'X-Undo-Key', description: 'Protocol v2: a key with mode single_instance or multi_instance, sent with X-Undo-Timestamp, X-Undo-Nonce, X-Undo-Protocol (2.0), X-Undo-Instance and X-Undo-Signature (v2=…). The signed string is undo-request-v2, METHOD, path with query, timestamp, nonce, protocol, instance line and sha256 of the raw body, joined by newlines (docs/protocol/v2/07 section 2).' },
      },
      schemas: {
        ...(v2Routes.length ? { ConnectorManifest: manifestComponent(), ConnectorHeartbeat: heartbeatComponent() } : {}),
        Success: { type: 'object', required: ['success', 'data'], properties: { success: { const: true }, data: {}, meta: { type: 'object', description: 'Paging information on list endpoints' } } },
        Error: {
          type: 'object', required: ['success', 'error'],
          properties: {
            success: { const: false },
            error: {
              type: 'object', required: ['code', 'message'],
              properties: { code: { type: 'string', examples: ['VALIDATION_ERROR'] }, message: { type: 'string' }, details: {}, requestId: { type: 'string' } },
            },
          },
        },
      },
    },
  };
}
