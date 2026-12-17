# Capturing delete events

Pass the complete record as `before`. It is what a recovery uses.

```js
await undo.track({
  resource: 'product',
  resourceId: product.id,
  resourceLabel: product.name,
  operation: 'DELETE',
  before: product,
  actor: { id: user.id, name: user.name },
}, () => db.products.delete(product.id));
```

The SDK refuses a delete without `before`, because the record could not be recovered.

## Soft deletes

If your application sets a field such as `deletedAt` and keeps the record, record it as an update. Restoring that field brings the record back without creating it again.

## What can be recovered

- The record is created again with its original identifier, if your handler supports `recreate`.
- Fields you excluded are missing. If your model requires one of them, the restore fails and tells you which.
- Related records are separate. Track and restore each resource you need.
- Files in storage are not part of the record.
