// Starting point for connecting an existing Node.js + Mongoose application to UNDO.
// Copy this file into your backend and follow CHECKLIST.md.
//
// Everything marked TODO depends on your code. Read your models, routes and write paths first;
// do not assume that names match this template.
import { Undo, createMongoLedger, createMongoOutbox, createMongooseHandler, createMongooseTracker } from '@undo/sdk';

export function connectUndo({ connection, models }) {
  const undo = new Undo({
    projectId: process.env.UNDO_PROJECT_ID,
    publicKey: process.env.UNDO_PUBLIC_KEY,
    secretKey: process.env.UNDO_SECRET_KEY,
    webhookSecret: process.env.UNDO_WEBHOOK_SECRET, // only for webhook delivery
    baseUrl: process.env.UNDO_API_URL,
    ledger: createMongoLedger(connection),
    // TODO: fields that must never leave this application, for example purchase prices.
    excludeFields: [],
  });

  // TODO: one handler for every resource that may be restored.
  undo.registerHandler('product', createMongooseHandler({
    model: models.Product,
    label: 'Products',
    // TODO: fields that other code calculates and a restore must not change.
    protectedFields: [],
    // TODO: things your own save path does, such as clearing a cache or updating a search index.
    // save() hooks do not run during a restore.
    afterRestore: async ({ restore, resourceId }) => { void restore; void resourceId; },
  }));

  const outbox = createMongoOutbox({ connection, undo });

  // TODO: use these in place of Product.create / findByIdAndUpdate / findByIdAndDelete.
  const products = createMongooseTracker({ undo, model: models.Product, resource: 'product', labelField: 'name', outbox });

  let worker;
  return {
    undo, products, outbox,
    async start() {
      await outbox.createIndexes();
      await undo.syncHandlers();
      outbox.start();
      worker = undo.startRestoreWorker(); // Remove this line if the project uses webhook delivery.
    },
    /** Call this when the process shuts down, before the database connection closes. */
    async stop() {
      await worker?.stop();
      await outbox.stop();
    },
  };
}
