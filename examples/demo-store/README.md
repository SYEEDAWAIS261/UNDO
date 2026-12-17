# Demo store

A small shop with its own database (`undo_demo_store`). It uses only the public `@undo/sdk`, the same way any customer application does.

The connection to UNDO is in [`src/undo.js`](src/undo.js), about 30 lines. [`src/product.js`](src/product.js) is an ordinary Mongoose model.

`npm run seed` in the project root creates a project for this store and writes its credentials to `examples/demo-store/.env`. `npm run dev` then starts it on http://localhost:4100.

## Try it

1. Change a price and press **Save**.
2. In UNDO, open **Activity**, choose the event, select the price and request a restore. Approve it.
3. Press **Refresh** in the store. The old price is back and nothing else changed.

**Run a faulty price import** changes every price at once. The demo project has a rule for this, so UNDO opens an incident from which you can restore all prices together.

`npm run reset -w @undo/demo-store` puts the original catalogue back without telling UNDO. Restoring afterwards shows how conflicts are handled.
