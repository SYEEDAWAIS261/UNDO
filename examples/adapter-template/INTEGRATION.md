# Integrating an existing MERN application

This guide says exactly what UNDO needs from an application that already exists, for example TechnoZ. UNDO contains no code for TechnoZ, and nobody has looked at its source code for this guide. Everything that depends on it is listed under [What has to be found out](#1-what-has-to-be-found-out).

`tests/api/existing-app.test.js` connects a shop that was written without UNDO, using `undo-adapter.js` from this folder as it is. It runs on Mongoose 6, 7, 8 and 9, with save hooks, references, decimals, maps, nested objects and lists.

## What UNDO needs

| Need | Detail |
| --- | --- |
| A Node.js backend that writes the data | Changes are recorded and restored there. The React app needs no change and must never contain a secret key |
| Node.js 18 or newer | The SDK uses the built-in `fetch` |
| Mongoose 6 to 9 for the ready-made adapter | With another driver or database, write `applyFields` and `recreate` yourself. The *Restore handlers* guide has an example |
| Outgoing HTTPS from the backend to UNDO | With the SDK worker, no incoming connection is needed |
| A replica set or Atlas cluster, strongly recommended | The change and its history entry are then stored in one transaction. Without it, history is confirmed after the write, and a crash can leave an entry to settle with `undo.reconcile()` |
| Two more collections in the application's database | `undo_outbox` (sent items are kept 7 days) and `undo_restore_ledger` (90 days), created automatically. The database user needs the right to create collections and indexes |
| Five values in the backend's environment | `UNDO_API_URL`, `UNDO_PROJECT_ID`, `UNDO_PUBLIC_KEY`, `UNDO_SECRET_KEY`, and `UNDO_WEBHOOK_SECRET` only for webhook delivery |
| An API key with the right permissions | The adapter needs only **Record changes** and **Apply restores**: create a key with the *Application connector* permissions for it. Add Read history only if the backend itself reads history or requests restores |

## 1. What has to be found out

Answer these from the application's code before changing anything. Search for the write calls, do not rely on memory:

```bash
grep -rnE "\.(save|create|insertMany|updateOne|updateMany|findByIdAndUpdate|findOneAndUpdate|findByIdAndDelete|findOneAndDelete|deleteOne|deleteMany|bulkWrite|replaceOne)\(" --include=*.js --include=*.ts . --exclude-dir=node_modules
```

| Question | Why it matters |
| --- | --- |
| Which model, collection and identifier hold a product? | The tracker identifies records by `_id` |
| Which of the calls above write products? Admin routes, imports, checkout, scheduled jobs, scripts? | A write that is not tracked is missing from history |
| Which hooks does the model have? | `pre('save')` runs for tracked writes, and its changes are recorded. No `save` hook runs for a **restore** |
| Which fields are calculated from others, such as a discount price or a slug? | Restoring only `price` does not recalculate them. Restore them together, or recalculate in `afterRestore` |
| Are prices, stock or images in other collections? | Each collection needs its own tracker and handler |
| Does anything copy product data, such as a cache, a search index or a static page? | Refresh it in `afterRestore` |
| How does a route know who is signed in? | This becomes `actor` |
| Which fields are confidential? | List them in `excludeFields`. They never leave the application, and cannot be restored |
| Do any records contain binary data, or come close to 256 KB? | Both are refused. Use `ignoreFields` |

Also run `npm audit` in the application. In December 2026 it reports critical advisories for the MongoDB driver that comes with Mongoose 6, 7 and 8, with Mongoose 9 as the fix. They concern the application with or without UNDO, but plan the upgrade.

**Stored data only.** UNDO records what is in the database, never what a view or serializer shows. The SDK ignores Mongoose virtuals, getters and `toObject` transforms. If a transform hides fields today, exclude them. Do not choose a private field as the label (`labelField`). Every adapter, for any platform, must follow the same rule (see the guide Restore handlers, Connector contract).

## 2. Install the SDK

It is not on the npm registry yet. In the UNDO folder, run `npm run release:sdk -- --name @undo/sdk`. Copy the one file it writes, `dist/sdk-release/undo-sdk-1.0.0-rc.2.tgz`, into the backend, for example into `vendor/`, and commit it:

```bash
npm install ./vendor/undo-sdk-1.0.0-rc.2.tgz
```

It replaces the three files of earlier builds (`undo-shared`, `undo-integration-core`, `undo-sdk`): remove those with `npm uninstall @undo/shared @undo/integration-core` and delete them from `vendor/`.

## 3. Add the adapter

Copy `undo-adapter.js` into the backend and complete each TODO. It is an ES module. In a CommonJS backend, replace the first line with `const { … } = require('@undo/sdk')` and `export function` with `module.exports =`.

```js
import mongoose from 'mongoose';
import { connectUndo } from './undo-adapter.js';

await mongoose.connect(process.env.MONGO_URI);
export const undo = connectUndo({ connection: mongoose.connection, models: { Product } });
await undo.start();

process.on('SIGTERM', async () => { await undo.stop(); await mongoose.disconnect(); });
```

## 4. Replace the writes, one at a time

| Before | After |
| --- | --- |
| `Product.create(data)` or `new Product(data).save()` | `products.create(data, { actor })` |
| `Product.findByIdAndUpdate(id, patch, { new: true })` | `products.update(id, patch, { actor })`. It returns the new document, or `null` |
| `product.field = x; await product.save()` | `products.update(id, { field: x }, { actor })` |
| `{ $inc: { stock: -1 } }` | `products.update(id, (p) => ({ stock: p.stock - 1 }), { actor })` |
| `Product.findByIdAndDelete(id)` | `products.delete(id, { actor })` |
| `Product.updateMany(filter, patch)` | `products.updateMany(filter, patch, { actor })`, at most 500 records each |
| `insertMany`, `bulkWrite` | No equivalent. Split into the calls above |

Differences to expect:

- `patch` holds plain fields. Operators such as `$inc` or `$push` are not accepted; use the function form.
- Validators and `save` hooks now run on updates. `findByIdAndUpdate` runs neither by default, so old records that break a rule can be refused.
- When two requests change one product at the same moment, the function form is run again with fresh data. It must not have side effects.
- If a write has to share a transaction with other writes, such as an order and its stock, the tracker cannot join it. Call `outbox.add(change, { session })` inside your own transaction instead.

## 5. Test on a copy of the data

Work through part 4 of `CHECKLIST.md`. Do not connect production before every point is ticked.

## 6. Existing records

History starts when the application is connected. The first change of an older product also stores its full state from before that change, so it can be restored. Nothing has to be imported.

## Going back

Replace the tracker calls with the original ones and remove the adapter. Product data is never moved or changed in format. `undo_outbox` and `undo_restore_ledger` can then be deleted.
