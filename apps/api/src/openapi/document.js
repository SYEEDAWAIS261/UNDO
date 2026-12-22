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

/** Builds the OpenAPI 3.1 document from the route declarations that the server mounts. */
export function buildOpenApi(routes, { serverUrl = '/api/v1' } = {}) {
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
    tags: [...new Set(routes.map((r) => r.tag))].map((name) => ({ name })),
    paths,
    components: {
      securitySchemes: {
        userToken: { type: 'http', scheme: 'bearer', bearerFormat: 'JWT', description: 'Access token from POST /auth/login or /auth/refresh.' },
        signedRequest: { type: 'apiKey', in: 'header', name: 'X-Undo-Key', description: 'Public key, sent together with X-Undo-Timestamp, X-Undo-Nonce and X-Undo-Signature. See the Security guide for the signature format.' },
      },
      schemas: {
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
