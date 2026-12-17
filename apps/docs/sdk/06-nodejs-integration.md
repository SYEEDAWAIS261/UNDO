# Node.js integration

`track()` works with any database. It records the change, runs your write, and then tells UNDO whether the write succeeded.

```js
const { Undo } = require('@undo/sdk');

const undo = new Undo({
  projectId: process.env.UNDO_PROJECT_ID,
  publicKey: process.env.UNDO_PUBLIC_KEY,
  secretKey: process.env.UNDO_SECRET_KEY,
  baseUrl: process.env.UNDO_API_URL,
});

async function changePrice(db, product, price, user) {
  return undo.track({
    resource: 'product',
    resourceId: product.id,
    resourceLabel: product.name,
    operation: 'UPDATE',
    before: product,
    after: { ...product, price },
    actor: { id: user.id, name: user.name },
  }, () => db.products.update(product.id, { price }));
}
```

## Why a change is confirmed

UNDO accepting a change does not prove that your database saved it. Each event therefore has a status:

| Status | Meaning |
| --- | --- |
| `PENDING` | Recorded, but the write is not confirmed. It cannot be restored |
| `COMMITTED` | The write succeeded. The event has a version and can be restored |
| `FAILED` | The write failed |
| `CANCELLED` | The write was abandoned |

A settled event never changes its status again.

## Consistency limits

Your database and UNDO cannot share one transaction. If your process stops between the write and the confirmation, the event stays `PENDING`. Nothing is lost, but someone has to say what happened. Run this regularly:

```js
await undo.reconcile(async (event) => {
  const product = await db.products.find(event.resourceId);
  const priceChange = event.changes.find((c) => c.field === 'price');
  if (!priceChange) return null; // leave it for a person
  return product?.price === priceChange.after ? 'commit' : 'cancel';
}, { olderThanMs: 60_000 });
```

With MongoDB you can avoid this gap. See [MongoDB integration](/docs/mongodb-integration).
