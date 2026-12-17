# Capturing update events

Pass the record before and after. UNDO stores only the fields that differ.

```js
const captured = await undo.captureUpdate({
  resource: 'product',
  resourceId: product.id,
  before: product,
  patch: { price: 58000 }, // or: after: { ...product, price: 58000 }
  actor: { id: user.id, name: user.name },
});

try {
  await db.products.update(product.id, { price: 58000 });
  await captured.commit();
} catch (error) {
  await captured.fail({ reason: error.message });
  throw error;
}
```

`track()` does exactly this for you. See [Node.js integration](/docs/nodejs-integration).

> `after` must be the complete record. A field that is in `before` but missing from `after` is recorded as removed. Use `patch` when you only have the changed fields.

## When nothing changed

The result is `{ captured: false, skipped: true, reason: 'NO_CHANGES' }` and no event is stored. `commit()` on it does nothing, so your code does not need a special case.

## Many records at once

```js
const { results } = await undo.captureBatch(products.map((p) => ({
  resource: 'product',
  resourceId: p.id,
  operation: 'BULK_UPDATE',
  before: p,
  after: { ...p, onSale: true },
  status: 'COMMITTED',
  bulkId: 'summer-sale',
})));
const failed = results.filter((r) => !r.ok);
```

A batch holds up to 500 events. Each one succeeds or fails on its own, so always check `ok`. Events with the same `bulkId` can be found together in the dashboard.
