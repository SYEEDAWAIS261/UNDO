// Everything the store needs to connect to UNDO is in this file.
import { Undo, createMongoLedger, createMongoOutbox, createMongooseHandler, createMongooseTracker } from '@undo/sdk';

export function connectUndo({ connection, Product, config, logger = console }) {
  const undo = new Undo({ ...config, logger, ledger: createMongoLedger(connection) });

  // Restoring: how approved restores are written to this store's database.
  undo.registerHandler('product', createMongooseHandler({ model: Product, label: 'Products' }));

  // Recording: each write and its history entry are saved in one transaction.
  const outbox = createMongoOutbox({ connection, undo, logger });
  const products = createMongooseTracker({ undo, model: Product, resource: 'product', labelField: 'name', outbox });

  return {
    undo, outbox, products,
    async start() {
      await outbox.createIndexes();
      await undo.syncHandlers();
      outbox.start(1000);
      const worker = undo.startRestoreWorker({ intervalMs: 1000 });
      return async () => { await worker.stop(); await outbox.stop(); };
    },
  };
}
