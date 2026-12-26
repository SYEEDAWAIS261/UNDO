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
| `applied` | The values are stored | `after` for fields, `record` for a recreated record, and `skippedFields` if any |
| `conflict` | The live values differ from `expected` | `current`, `conflicts`, optionally a `code` |
| `failed` | It cannot work, for example because validation failed | a `code`, such as `VALIDATION_FAILED` |
| `unsupported` | You cannot restore this | a `code` |

Return the values you read back from the database. UNDO marks the restore as failed if they differ from what was asked.

A `code` is upper case letters, digits and `_`. Free text such as `message` or `warning` is not passed on: UNDO shows a fixed sentence for each code instead, because error messages often quote the values they rejected. The SDK adds a `correlationId` to every result. Pass `onRestoreError` to `new Undo()` to receive the full error, with the same `correlationId`, inside your application:

```js
const undo = new Undo({
  projectId: process.env.UNDO_PROJECT_ID,
  publicKey: process.env.UNDO_PUBLIC_KEY,
  secretKey: process.env.UNDO_SECRET_KEY,
  onRestoreError(error, { correlationId }) {
    // Your own decision where this goes. Logs are often forwarded to outside services.
    reportPrivately(error, correlationId);
  },
});
```

The SDK's own log lines carry codes, identifiers and HTTP statuses, never error messages or values.

## Connector contract: stored data only

Every adapter, for any platform, reports **what is stored in the database**: not what an API, a view or a serializer would show. Calculated values (Mongoose virtuals, getters, `toJSON`/`toObject` transforms, computed attributes, formatted prices) must not appear in `before`, `after`, `record` or `current`. The Mongoose tracker and handler do this for you: they ignore the schema's virtuals, getters and transforms.

A restore can contain a calculated field anyway, from history recorded by an older version. The handler then **skips** it and reports it:

```json
{ "status": "applied", "skippedFields": [{ "field": "finalPrice", "reason": "calculated" }, { "field": "images[].id", "reason": "calculated" }] }
```

- `reason` is `calculated` (the platform works the value out) or `not_stored` (the platform says it does not keep it).
- Paths use dots between keys. `key[]` means every item of the list at `key`: `images[].id` is the `id` of each image. Numeric positions are not part of paths.
- A skipped path must be a requested field, or lie inside one (`images[].id` inside `images`, `profile.internalId` inside `profile`). Anything else makes UNDO refuse the result.
- If every requested field is skipped, nothing is written and the restore fails with `NOTHING_RESTORED`.
- A skipped field is never written. If a calculated part is stored inside the value to restore, the handler refuses before writing (`CALCULATED_STORED`), because replacing the value would change it.
- The restore result in UNDO says "Restored with skipped fields" and lists them. It is never shown as a complete restore.

## Private fields in results

Fields in `excludeFields` (and the fields that are always private) are removed from results too: from `record`, `before`, `after` and `current`, on both the worker and the webhook. The result lists the removed paths in `redactedFields`.

Where a removed value was evidence UNDO needs, the SDK checks it inside your application, on the raw stored data, before removing it, and sends only the answer:

```json
{ "privateChecks": [{ "field": "images", "check": "equals_requested", "ok": true }] }
```

| `check` | Meaning |
| --- | --- |
| `equals_requested` | The stored value equals the requested one, with skipped and private parts removed from both |
| `absent` | A skipped calculated path is not stored |
| `unchanged` | A skipped field holds exactly what it held before the restore: raw stored values compared, read before and after the write |

UNDO accepts a private check only where something was actually removed. Where it can see the value, it checks the value itself and refuses a private check. Each required check must appear exactly once.

UNDO sends `privatePaths` with each instruction: paths it does not hold for that record. The handler compares without them and never erases them. If restoring a value would remove private data UNDO cannot see, it refuses before writing (`WOULD_ERASE_PRIVATE_DATA`).

### Trust model

Results are signed with your secret key (worker) or your webhook secret (webhook). That proves they come from your connector, were not changed on the way, are not replayed (nonce, lease, delivery ID) and belong to this restore (the restore's identifier, resource and record are checked). It does **not** prove that your application looked at the database: for private checks, UNDO trusts your authenticated application. A compromised application, server or key is outside this guarantee, as it is for every value an application reports. The dashboard says "verified by your application" for these values.

### Privacy guarantees

- Excluded values never leave your application: not in results, logs, error messages or the ledger, which keeps the finished, cleaned result.
- A private check tells UNDO only whether a stored value equals a value UNDO already has, or whether a field is stored. Nothing else.
- When a check cannot be made (the record cannot be read back), the answer is `false`, and the restore fails rather than succeeds.

**Custom adapters** (your own handler, or a raw HTTP integration) must follow the same rules: report stored data only, never put values in `code`, and either send the private checks above or report the values themselves. A custom handler without `mayRedact()` is treated cautiously with older servers (see below).

## Compatibility

| SDK | UNDO server | What happens |
| --- | --- | --- |
| older | current | As before. |
| current | current | Skipped fields and private checks are verified. |
| current | older | The instruction does not say `accepts`. If a restore needs a skip, or private data could be removed from its report, the SDK refuses **before writing** (`SKIP_NOT_SUPPORTED`, `PRIVACY_NEEDS_NEWER_SERVER`). It never sends excluded values instead. Other restores work as before. |

Upgrade the server first, then the SDK.

## Repeated instructions

An instruction can arrive twice when a connection breaks. The SDK stores successful results in the ledger and answers again without writing. Use `createMongoLedger(connection)` in production. It remembers them for 90 days. The default keeps results in memory and forgets them when the process stops.
