# MongoDB integration

The SDK includes a tracker and a restore handler for Mongoose models. Both are tested against a real replica set.

## Record changes in the same transaction

```js
const { createMongoOutbox, createMongooseTracker } = require('@undo/sdk');

const outbox = createMongoOutbox({ connection: mongoose.connection, undo });
await outbox.createIndexes();
outbox.start(); // sends stored changes every second

const products = createMongooseTracker({ undo, model: Product, resource: 'product', labelField: 'name', outbox });
const actor = { id: admin.id, name: admin.name };

await products.create({ name: 'Monitor', price: 64000 }, { actor });
await products.update(id, { price: 58000 }, { actor });
await products.update(id, (product) => ({ stock: product.stock - 1 }), { actor });
await products.updateMany({ category: 'Monitors' }, { onSale: true }, { actor });
await products.delete(id, { actor });
```

On a replica set or Atlas cluster, the product and its history entry are written in **one transaction**. Either both are saved or neither is. The outbox then delivers the entry to UNDO and retries until it is accepted. When UNDO is down, history arrives late but is not lost.

| Item status | Meaning |
| --- | --- |
| `waiting` | Not delivered yet. Retried with growing pauses, up to 5 minutes |
| `sent` | Accepted by UNDO |
| `rejected` | Refused permanently, for example because it is too large. It is kept with the reason, and later items continue |

Items are sent strictly in order. While the oldest one waits, because UNDO is down, the keys are wrong or the plan is used up, newer ones wait behind it. Sent items are deleted after 7 days.

`await outbox.stats()` returns the three counts. Watch `rejected` in your monitoring.

## Standalone MongoDB

A server that is not a replica set has no transactions. The tracker then records the change as `PENDING`, writes, and confirms. Use `undo.reconcile()` for events left behind by a crash. Fields that a `save` hook changes follow as a second change.

This is about your database. UNDO itself needs a replica set in production.

## What the tracker does not see

- Writes that do not go through the tracker, such as `Model.updateOne()` elsewhere or changes in a database tool. UNDO notices many of them at the next tracked change and marks them, but cannot say who made them.
- More than 500 records in one `updateMany` or `deleteMany`. Split larger jobs.
- Binary fields. Add them to `ignoreFields`.

`_id`, `__v` and `updatedAt` are not recorded. Mongoose 6, 7, 8 and 9 are tested.
