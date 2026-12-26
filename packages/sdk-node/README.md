# @undo/sdk

Node.js SDK for UNDO. It records changes, reads version history and applies approved restores.

```js
const { Undo } = require('@undo/sdk');

const undo = new Undo({
  projectId: process.env.UNDO_PROJECT_ID,
  publicKey: process.env.UNDO_PUBLIC_KEY,
  secretKey: process.env.UNDO_SECRET_KEY,
  baseUrl: process.env.UNDO_API_URL,
});

await undo.track({
  resource: 'product', resourceId: product.id, operation: 'UPDATE',
  before: product, after: { ...product, price: 58000 },
  actor: { id: user.id, name: user.name },
}, () => db.products.update(product.id, { price: 58000 }));
```

| Group | Methods |
| --- | --- |
| Capture | `capture`, `captureCreate`, `captureUpdate`, `captureDelete`, `captureBatch`, `track` |
| Lifecycle | `commit`, `fail`, `cancel`, `reconcile` |
| History | `getEvent`, `getHistory`, `compareVersions` |
| Recovery | `previewRestore`, `restore`, `getRestore` |
| Applying restores | `registerHandler`, `syncHandlers`, `startRestoreWorker`, `runPendingRestores`, `webhookHandler`, `verifyWebhook` |
| Other | `ping`, `createIncident` |

MongoDB helpers: `createMongooseTracker`, `createMongooseHandler`, `createMongoOutbox`, `createMongoLedger`.

The guides are in `apps/docs` and in the web app under **Documentation**.

## Privacy and stored data

The SDK records and restores stored data only, removes `excludeFields` from everything it sends (restore results included), and sends codes instead of error messages. See the guides Field-level tracking and Restore handlers.
