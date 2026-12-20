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

## Paging

Events use cursors: pass `meta.nextCursor` as `cursor` to get the next page, until it is `null`. Other lists use `page` and `limit`. The largest page has 100 items.
