# Error handling

```js
const { UndoApiError, UndoNetworkError, UndoValidationError } = require('@undo/sdk');

try {
  await undo.captureUpdate({ resource: 'product', resourceId: 'p-1', before: { price: 1 }, after: { price: 2 } });
} catch (error) {
  if (error instanceof UndoValidationError) console.error('Fix the call:', error.message);
  else if (error instanceof UndoApiError) console.error(error.status, error.code, error.requestId);
  else if (error instanceof UndoNetworkError) console.error('UNDO could not be reached');
}
```

| Class | When |
| --- | --- |
| `UndoConfigError` | The client options are wrong |
| `UndoValidationError` | An argument was refused before sending |
| `UndoApiError` | UNDO answered with an error. Has `status`, `code`, `details` and `requestId` |
| `UndoNetworkError` | No answer after all retries |

## When UNDO cannot be reached

| `failMode` | Behaviour |
| --- | --- |
| `closed` (default) | The capture throws. With `track()`, your write does not run |
| `open` | The capture returns `{ captured: false, error }`, logs an error and calls `onCaptureError`. Your write continues, and **this change is missing from history** |

Choose `closed` for data that must always have a history, and `open` when availability matters more. The [outbox](/docs/mongodb-integration) gives you both: writes continue and nothing is lost.

## When a change may or may not have been saved

`503 WRITE_NOT_CONFIRMED` means UNDO's database did not confirm the change within 10 seconds: a majority of its servers did not answer in time. The change **may have been saved**. It is neither a success nor a refusal.

- The server answers after 10 seconds for a single change and up to about 20 seconds for a transaction. The SDK's default `timeoutMs` is 5000, so it usually stops waiting first and retries as a network error, without seeing the 503. Either way the retry is the same.
- The SDK sends the same request again with the same `idempotencyKey` (after the 1 second asked for by `Retry-After`, when it saw the 503). If the first one was saved, the answer is the original event with `duplicate: true`; nothing is stored twice.
- While UNDO's database is still short of a majority, that retry gets `WRITE_NOT_CONFIRMED` too. With `failMode: 'closed'` the capture then throws once the retries are used up; with the outbox the change waits and is sent again later.
- In your own code, never treat this error as "nothing happened" and never send the change again **with a new key**. Retry with the same key, or check the record's history first.
- A request without an idempotency key cannot be told apart from a new one. After this error, check the current state before sending it again.
- `503 DATABASE_UNAVAILABLE` on a request that changes something means the same: the database stopped answering, and the change may or may not have been saved. Retry it the same way.

## Common codes

| Status | Code | Meaning |
| --- | --- | --- |
| 400 | `VALIDATION_ERROR` | `details` lists the fields |
| 401 | `INVALID_SIGNATURE`, `CREDENTIAL_REVOKED`, `CREDENTIAL_EXPIRED` | Check the keys |
| 401 | `TIMESTAMP_OUT_OF_RANGE` | Your server's clock is more than 5 minutes off |
| 401 | `REPLAY_DETECTED` | The same signed request was sent twice |
| 402 | `USAGE_LIMIT_EXCEEDED` | The monthly events are used up |
| 403 | `INSUFFICIENT_SCOPE` | The key lacks a permission. `details` names it. See [API credentials](/docs/api-credentials) |
| 404 | `NOT_FOUND` | It does not exist, or it belongs to another project |
| 409 | `VERSION_CONFLICT`, `NEWER_CHANGES`, `RECOVERY_IN_PROGRESS` | See [granular recovery](/docs/granular-recovery) |
| 409 | `EVENT_ALREADY_SETTLED` | The event already has another final status |
| 410 | `HISTORY_EXPIRED` | Retention removed that version |
| 413 | `EVENT_TOO_LARGE` | More than 256 KB. Exclude large fields |
| 422 | `NO_RESTORE_DESTINATION`, `EVENT_NOT_COMMITTED`, `NOTHING_TO_RESTORE` | The restore cannot be made |
| 429 | `RATE_LIMITED` | The SDK waits and tries again |
