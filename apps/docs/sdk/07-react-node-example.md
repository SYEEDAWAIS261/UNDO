# React and Node.js example

The browser talks to your backend. Your backend talks to UNDO. The secret key never reaches React.

## Backend

```js
import express from 'express';
import mongoose from 'mongoose';
import { Undo, createMongoLedger, createMongoOutbox, createMongooseHandler, createMongooseTracker } from '@undo/sdk';

await mongoose.connect(process.env.MONGODB_URI);
const Product = mongoose.model('Product', new mongoose.Schema({ name: String, price: Number, stock: Number }, { timestamps: true }));

const undo = new Undo({
  projectId: process.env.UNDO_PROJECT_ID,
  publicKey: process.env.UNDO_PUBLIC_KEY,
  secretKey: process.env.UNDO_SECRET_KEY,
  baseUrl: process.env.UNDO_API_URL,
  ledger: createMongoLedger(mongoose.connection),
});
undo.registerHandler('product', createMongooseHandler({ model: Product, label: 'Products' }));
const outbox = createMongoOutbox({ connection: mongoose.connection, undo });
const products = createMongooseTracker({ undo, model: Product, resource: 'product', labelField: 'name', outbox });

await outbox.createIndexes();
await undo.syncHandlers();
outbox.start();
undo.startRestoreWorker();

const app = express();
app.use(express.json());

app.patch('/api/products/:id', async (req, res) => {
  // Copy only fields that were sent. An undefined value would remove the field.
  const patch = Object.fromEntries(['price', 'stock'].filter((f) => f in req.body).map((f) => [f, req.body[f]]));
  const updated = await products.update(req.params.id, patch, {
    actor: { id: 'admin-1', name: 'Admin' }, // use your signed-in user
  });
  res.status(updated ? 200 : 404).json(updated);
});

// Optional: show the history inside your own admin page.
app.get('/api/products/:id/history', async (req, res) => {
  const { events } = await undo.getHistory({ resource: 'product', resourceId: req.params.id, limit: 20 });
  res.json(events.map(({ id, operation, changes, actor, occurredAt }) => ({ id, operation, changes, actor, occurredAt })));
});

app.listen(3000);
```

## React

```jsx
import { useEffect, useState } from 'react';

export function ProductHistory({ productId }) {
  const [events, setEvents] = useState([]);
  useEffect(() => {
    fetch(`/api/products/${productId}/history`).then((r) => r.json()).then(setEvents);
  }, [productId]);
  return (
    <ul>
      {events.map((event) => (
        <li key={event.id}>
          {event.actor?.name} changed {event.changes.map((c) => c.field).join(', ')}
        </li>
      ))}
    </ul>
  );
}
```

Protect both routes with your own sign-in check. `examples/demo-store` in the repository is a complete version of this application.
