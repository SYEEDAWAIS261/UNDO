# Restore handlers

A handler applies approved restores to one resource. UNDO never connects to your database.

## Mongoose

```js
const { createMongoLedger, createMongooseHandler } = require('@undo/sdk');

undo.registerHandler('product', createMongooseHandler({
  model: Product,
  label: 'Products',
  protectedFields: ['stock'],            // never restored
  afterRestore: async ({ resourceId }) => cache.delete(resourceId),
}));

await undo.syncHandlers();               // tells UNDO what this app can restore
undo.startRestoreWorker();               // only for projects that use the SDK worker
```

The handler writes only the selected fields, uses your schema's casting and validators, and repeats the expected values in the update filter. If another write arrives in between, nothing is changed. `save()` hooks do not run, so put side effects in `afterRestore`. When a list is restored, `__v` goes up, as with `save()`.

| Option | Default | Meaning |
| --- | --- | --- |
| `model` | required | Mongoose model |
| `label` | resource name | Name in the dashboard |
| `idField` | `'_id'` | Field that holds `resourceId` |
| `allowFields` | all | Only these fields may be restored |
| `protectedFields` | `[]` | These fields are never restored |
| `allowRecreate` | `true` | Whether deleted records may be created again |
| `afterRestore` | none | Runs after a successful write. If it throws, the restore still succeeds and shows a warning, because the value is already stored |

## Any other database

```js
undo.registerHandler('product', {
  label: 'Products',

  async applyFields({ resourceId, changes }) {
    const row = await db.products.find(resourceId);
    if (!row) return { status: 'conflict', resourceMissing: true, message: 'The product no longer exists' };

    const read = (field) => ({ exists: row[field] !== undefined, value: row[field] });
    const current = Object.fromEntries(changes.map((c) => [c.field, read(c.field)]));
    const changed = changes.filter((c) => current[c.field].exists !== c.expected.exists || current[c.field].value !== c.expected.value);
    if (changed.length) return { status: 'conflict', conflicts: changed.map((c) => c.field), current };

    // Repeat the expected values in the WHERE clause, so a concurrent write cannot be lost.
    const values = Object.fromEntries(changes.map((c) => [c.field, c.action === 'unset' ? null : c.value]));
    const expected = Object.fromEntries(changes.map((c) => [c.field, c.expected.value]));
    const updated = await db.products.updateWhere({ id: resourceId, ...expected }, values);
    if (!updated) return { status: 'conflict', message: 'The product changed during the restore' };

    return {
      status: 'applied',
      after: Object.fromEntries(changes.map((c) => [c.field, c.action === 'unset' ? { exists: false } : { exists: true, value: c.value }])),
    };
  },

  async recreate({ resourceId, record }) {
    if (await db.products.find(resourceId)) return { status: 'conflict', message: 'The product already exists' };
    const created = await db.products.insert({ ...record, id: resourceId });
    return { status: 'applied', record: created };
  },
});
```

This short version compares simple values. Compare arrays and objects by content.

## Results

| Status | Use it when | Also return |
| --- | --- | --- |
| `applied` | The values are stored | `after` for fields, `record` for a recreated record |
| `conflict` | The live values differ from `expected` | `current`, `conflicts` |
| `failed` | It cannot work, for example because validation failed | `message` |
| `unsupported` | You cannot restore this | `message` |

Return the values you read back from the database. UNDO marks the restore as failed if they differ from what was asked.

## Repeated instructions

An instruction can arrive twice when a connection breaks. The SDK stores successful results in the ledger and answers again without writing. Use `createMongoLedger(connection)` in production. It remembers them for 90 days. The default keeps results in memory and forgets them when the process stops.
