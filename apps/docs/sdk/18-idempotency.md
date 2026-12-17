# Idempotency

A network can fail after UNDO saved your request and before the answer reaches you. Sending the request again must not create a second event.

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

Keys have 8 to 200 characters and belong to one project. They are remembered as long as the event exists.

## Elsewhere

| Action | Protected by |
| --- | --- |
| `commit`, `fail`, `cancel` | Repeating the same call changes nothing |
| `restore`, `createIncident` | `idempotencyKey` |
| Two restores of one record | Refused while the first is unfinished |
| A restore delivered twice | The [ledger](/docs/restore-handlers) in your application |
