# API reference

The complete reference is generated from the code that runs the server:

- [Interactive reference](/api/docs/)
- [OpenAPI 3.1 file](/api/openapi.json)

## Basics

The base path is `/api/v1`. Requests and answers are JSON.

```json
{ "success": true, "data": {}, "meta": { "page": 1, "limit": 20, "total": 42 } }
```

```json
{
  "success": false,
  "error": {
    "code": "VALIDATION_ERROR",
    "message": "before: is required for UPDATE",
    "details": [{ "location": "body", "field": "before", "message": "is required for UPDATE" }],
    "requestId": "req_..."
  }
}
```

Include `requestId` when you report a problem.

## Authentication

| Caller | How |
| --- | --- |
| Your application | A [signed request](/docs/security) |
| A person | `Authorization: Bearer` with the token from `POST /auth/login` |

## Endpoints for applications

Each key needs the scope shown. A key without it is refused with `403 INSUFFICIENT_SCOPE`. See [API credentials](/docs/api-credentials) for what each scope allows.

| Method and path | Purpose | SDK | Scope |
| --- | --- | --- | --- |
| `GET /integrations/ping` | Check the keys | `ping()` | none |
| `POST /events` | Record a change | `capture()` | `events:write` |
| `POST /events/batch` | Record up to 500 | `captureBatch()` | `events:write` |
| `POST /events/{id}/commit`, `/fail`, `/cancel` | Settle an event | `commit()`, `fail()`, `cancel()` | `events:write` |
| `GET /events` | Search | `reconcile()` uses it | `history:read`; with `status=PENDING`, `events:write` or `history:read` |
| `GET /events/{id}`, `/events/{id}/compare` | One event | `getEvent()` | `history:read` |
| `GET /resources/{resource}/{resourceId}/history` | History of a record | `getHistory()` | `history:read` |
| `GET /resources/{resource}/{resourceId}/compare` | Compare versions | `compareVersions()` | `history:read` |
| `POST /recovery/preview` | Preview a restore | `previewRestore()` | `history:read` |
| `POST /recovery/requests` | Request a restore | `restore()` | `restores:request` and `history:read` |
| `GET /recovery/requests`, `/recovery/requests/{id}` | Status of restores | `getRestore()` | `history:read` |
| `POST /recovery/requests/{id}/cancel` | Cancel a restore request | | `restores:request` |
| `POST /recovery/requests/{id}/approve` | Approve a restore an API key requested | | `restores:approve`, and the project must allow API approval |
| `GET /incidents`, `/incidents/{id}` | Incidents | | `history:read` |
| `POST /incidents` | Open an incident | `createIncident()` | `incidents:write` |
| `PUT /integrations` | Register handlers | `syncHandlers()` | `restores:handle` |
| `POST /integrations/restores/claim` | Take approved restores | `startRestoreWorker()` | `restores:handle` |
| `POST /integrations/restores/{id}/result` | Report a result | `startRestoreWorker()` | `restores:handle` |

## Protocol v2 (preview)

Protocol v2 routes live under `/api/v2` and need a [protocol v2 connector key](/docs/api-credentials). They are signed like protocol v1 requests, with two more signed headers: `x-undo-protocol: 2.0` and `x-undo-instance`. The signature starts with `v2=` and covers, joined by newlines: `undo-request-v2`, the method, the path with its query, the timestamp, the nonce, the protocol, the instance line and the SHA-256 of the raw body. The instance line is `register:<installation key>` on the registration route and the installation id (`cin_…`) everywhere else.

| Method and path | Purpose | Scope |
| --- | --- | --- |
| `POST /api/v2/connectors/register` | Register or re-register an installation and get what it was granted | `connector:register` |
| `GET /api/v2/connectors/self` | The calling installation and its current grants | none |

A registration sends `{ "protocol": { "supported": ["2.0"] }, "instanceKey": "...", "manifest": {...} }`. The manifest describes each resource the connector can capture and restore. The answer lists, per resource, what was granted: what the connector declared, limited by the project's connector policy, with each limit and its reason, and `policyRevision`, the policy revision those grants follow. `server.features` lists only what this server implements today. Until conformance tests exist, everything granted is marked `declared`, never `conformance_tested`. Registering again with the same installation key returns the same installation id.

Protocol v2 bodies are signed as sent, so they are never compressed: a request with a `Content-Encoding` other than `identity` is refused with `400 INVALID_JSON` before it is read. The key's permissions are checked before the body is parsed. Protocol v2 reads request bodies strictly: duplicate keys, lone surrogates, numbers outside ±9007199254740991, a byte-order mark, keys named `__proto__`, `constructor` or `prototype`, and nesting deeper than 40 are refused. Error `details` give only the JSON pointer of the problem, never a value from the request.

| Status | Code | Meaning |
| --- | --- | --- |
| 400 | `INVALID_JSON`, `DUPLICATE_KEY`, `LONE_SURROGATE`, `INVALID_NUMBER`, `NUMBER_OUT_OF_RANGE`, `FORBIDDEN_KEY`, `TOO_DEEP` | The body breaks the strict JSON rules. Fix it and send it with a new nonce |
| 400 | `PROTOCOL_UNSUPPORTED` | No protocol version in common. `details.supported` lists the server's |
| 400 | `INSTANCE_FORM_INVALID`, `INSTANCE_KEY_MISMATCH` | The `x-undo-instance` header has the wrong form for the route, or names another installation key than the body |
| 403 | `CREDENTIAL_MODE_NOT_ALLOWED` | A protocol v1 key on a protocol v2 route |
| 403 | `PROTOCOL_DOWNGRADE_REFUSED` | A protocol v2 key on a protocol v1 route |
| 403 | `INSTANCE_MISMATCH` | The key cannot act for this installation, or another registration tied the key first |
| 403 | `INSTANCE_REVOKED` | An owner revoked the installation |
| 403 | `INSTANCE_LIMIT_REACHED` | A hosted-runtime key already has its most installations |
| 403 | `POLICY_VIOLATION` | The project policy or the key's connector list does not allow this |
| 404 | `INSTANCE_UNKNOWN` | No such installation in the key's project |
| 409 | `INSTANCE_KEY_CONFLICT` | The installation key is registered to another connector |
| 422 | `MANIFEST_INVALID` | The manifest breaks its schema, for example a retry fence declared on a level declared `unsupported`. `details.pointer` names the place |

## Paging

Events use cursors: pass `meta.nextCursor` as `cursor` to get the next page, until it is `null`. Other lists use `page` and `limit`. The largest page has 100 items.
