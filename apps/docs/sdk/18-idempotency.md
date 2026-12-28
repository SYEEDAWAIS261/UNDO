# Idempotency

A network can fail after UNDO saved your request and before the answer reaches you, and UNDO's own database can save a change without confirming it in time (`503 WRITE_NOT_CONFIRMED`, see [error handling](/docs/error-handling)). Sending the request again must not create a second event.

Every capture has an `idempotencyKey`. The SDK creates one for each call and keeps it during its own retries, so you normally do nothing.

If **your** code may run twice, for example in a job queue, pass a key that stays the same:

```js
await undo.captureUpdate({
  resource: 'product',
  resourceId: 'p-1',
  before: { price: 85000 },
  after: { price: 58000 },
  status: 'COMMITTED',
  idempotencyKey: `price-job:${job.id}:p-1`,
});
```

- Same key and same change: the original event is returned with `duplicate: true`.
- Same key and a different change: `409 IDEMPOTENCY_KEY_REUSED`.
- A request that ended with `WRITE_NOT_CONFIRMED` or a lost answer: send it again with the **same** key. A new key could store the change twice.

Keys have 8 to 200 characters and belong to one project. They are remembered as long as the event exists.

## Elsewhere

| Action | Protected by |
| --- | --- |
| `commit`, `fail`, `cancel` | Repeating the same call changes nothing |
| `restore`, `createIncident` | `idempotencyKey` |
| Two restores of one record | Refused while the first is unfinished |
| A restore delivered twice | The [ledger](/docs/restore-handlers) in your application |
| Restoring an incident's records, creating a project (dashboard and REST API) | `idempotencyKey` in the body: the same batch or project is returned |
| Notices about a restore | Sent once per person, even when the server sends them again after an unconfirmed change |
