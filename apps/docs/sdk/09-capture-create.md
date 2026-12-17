# Capturing create events

```js
const captured = await undo.captureCreate({
  resource: 'product',
  resourceId: product.id,
  resourceLabel: product.name,
  after: product,
  actor: { id: user.id, name: user.name },
  status: 'COMMITTED', // the record is already saved
});
console.log(captured.event.version); // 1
```

A create needs `after`, the complete new record. `resourceLabel` is the name people see in the dashboard.

## Request and response

`POST /api/v1/events`

```json
{
  "resource": "product",
  "resourceId": "p-1",
  "resourceLabel": "HP EliteBook 840 G8",
  "operation": "CREATE",
  "after": { "name": "HP EliteBook 840 G8", "price": 85000, "stock": 10 },
  "actor": { "id": "admin-1", "type": "user", "name": "Sara" },
  "status": "COMMITTED",
  "idempotencyKey": "5b0c1c9e-5f7e-4a55-9a53-1f1f6f1f2a77"
}
```

```json
{
  "success": true,
  "data": {
    "event": {
      "id": "evt_8sK2...",
      "projectId": "project_4fK...",
      "resource": "product",
      "resourceId": "p-1",
      "operation": "CREATE",
      "status": "COMMITTED",
      "version": 1,
      "changedFields": [],
      "redactedFields": []
    }
  }
}
```

A create cannot be undone by deleting the record. UNDO never asks your application to delete anything.
