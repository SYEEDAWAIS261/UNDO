import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import express from 'express';
import mongoose from 'mongoose';
import { productSchema } from './product.js';
import { connectUndo } from './undo.js';

export const catalogue = JSON.parse(readFileSync(new URL('./catalogue.json', import.meta.url), 'utf8'));
const PEOPLE = { sara: 'Sara Ahmed', bilal: 'Bilal Khan' };
const EDITABLE = ['name', 'category', 'price', 'stock', 'description', 'specs'];

/** Demo only: a real shop takes the actor from its signed-in session. */
const actorOf = (req) => {
  const id = PEOPLE[req.get('x-demo-user')] ? req.get('x-demo-user') : 'sara';
  return { id, type: 'user', name: PEOPLE[id] };
};

export async function resetCatalogue(Product) {
  await Product.deleteMany({});
  await Product.insertMany(catalogue);
}

/** Creates the store. `undoConfig` is null until credentials exist; the store is then read-only. */
export async function createStore({ mongoUri, undoConfig, logger = console }) {
  const connection = await mongoose.createConnection(mongoUri, { serverSelectionTimeoutMS: 5000 }).asPromise();
  const Product = connection.model('Product', productSchema);
  if (!(await Product.estimatedDocumentCount())) await resetCatalogue(Product);

  let link = null;
  let stopUndo = async () => {};
  let problem = undoConfig ? null : 'UNDO credentials are missing. Run "npm run seed" in the UNDO folder, then restart.';
  if (undoConfig) {
    link = connectUndo({ connection, Product, config: undoConfig, logger });
    try {
      stopUndo = await link.start();
    } catch (error) {
      problem = `Could not register with UNDO: ${error.message}`;
      logger.warn(problem);
    }
  }

  const app = express();
  app.use(express.json());
  app.use(express.static(fileURLToPath(new URL('../public', import.meta.url))));

  const requireUndo = (_req, res, next) => (link ? next() : res.status(503).json({ error: problem }));
  const pick = (body) => Object.fromEntries(Object.entries(body || {}).filter(([k]) => EDITABLE.includes(k)));

  app.get('/api/status', async (_req, res) => res.json({
    connected: Boolean(link) && !problem, problem, projectId: undoConfig?.projectId || null, outbox: link ? await link.outbox.stats() : null,
    dashboardUrl: process.env.UNDO_DASHBOARD_URL || 'http://localhost:5173',
  }));
  app.get('/api/products', async (_req, res) => res.json(await Product.find().sort({ _id: 1 })));
  app.get('/api/products/:id', async (req, res) => {
    const product = await Product.findById(req.params.id);
    if (!product) return res.status(404).json({ error: 'Product not found' });
    return res.json(product);
  });
  app.post('/api/products', requireUndo, async (req, res) => res.status(201).json(await link.products.create(pick(req.body), { actor: actorOf(req) })));
  app.patch('/api/products/:id', requireUndo, async (req, res) => {
    const product = await link.products.update(req.params.id, pick(req.body), { actor: actorOf(req), metadata: { screen: 'Product list' } });
    if (!product) return res.status(404).json({ error: 'Product not found' });
    return res.json(product);
  });
  app.delete('/api/products/:id', requireUndo, async (req, res) => {
    const product = await link.products.delete(req.params.id, { actor: actorOf(req) });
    return product ? res.status(204).end() : res.status(404).json({ error: 'Product not found' });
  });
  // A realistic mistake: a price import with the decimal point in the wrong place.
  app.post('/api/mistakes/price-import', requireUndo, async (_req, res) => {
    res.json(await link.products.updateMany({}, (p) => ({ price: Math.round(p.price / 100) }), { actor: { id: 'price-import', type: 'system', name: 'Price import' } }));
  });
  app.post('/api/mistakes/delete-all', requireUndo, async (req, res) => res.json(await link.products.deleteMany({}, { actor: actorOf(req) })));

  app.use((error, _req, res, _next) => {
    const invalid = error.name === 'ValidationError' || error.name === 'CastError';
    if (!invalid) logger.error(error);
    res.status(invalid ? 400 : 500).json({ error: invalid ? error.message : 'The store could not complete this request' });
  });

  return { app, Product, link, async close() { await stopUndo(); await connection.close(); } };
}
