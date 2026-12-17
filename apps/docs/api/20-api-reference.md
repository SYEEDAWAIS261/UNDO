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

| Method and path | Purpose | SDK |
| --- | --- | --- |
| `GET /integrations/ping` | Check the keys | `ping()` |
| `POST /events` | Record a change | `capture()` |
| `POST /events/batch` | Record up to 500 | `captureBatch()` |
| `POST /events/{id}/commit`, `/fail`, `/cancel` | Settle an event | `commit()`, `fail()`, `cancel()` |
| `GET /events` | Search | `reconcile()` uses it |
| `GET /events/{id}` | One event | `getEvent()` |
| `GET /resources/{resource}/{resourceId}/history` | History of a record | `getHistory()` |
| `GET /resources/{resource}/{resourceId}/compare` | Compare versions | `compareVersions()` |
| `POST /recovery/preview` | Preview a restore | `previewRestore()` |
| `POST /recovery/requests` | Request a restore | `restore()` |
| `GET /recovery/requests/{id}` | Status of a restore | `getRestore()` |
| `POST /incidents` | Open an incident | `createIncident()` |
| `PUT /integrations` | Register handlers | `syncHandlers()` |
| `POST /integrations/restores/claim` | Take approved restores | `startRestoreWorker()` |
| `POST /integrations/restores/{id}/result` | Report a result | `startRestoreWorker()` |

## Paging

Events use cursors: pass `meta.nextCursor` as `cursor` to get the next page, until it is `null`. Other lists use `page` and `limit`. The largest page has 100 items.
