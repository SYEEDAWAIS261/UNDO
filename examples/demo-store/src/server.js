import { createStore } from './app.js';
import { mongoUri, port, undoConfig } from './config.js';

/** With `npm run dev` the UNDO API starts at the same time, so give it a moment. */
async function waitForUndo() {
  if (!undoConfig) return;
  const health = new URL('/health/ready', undoConfig.baseUrl);
  for (let i = 0; i < 30; i += 1) {
    if (await fetch(health).then((r) => r.ok, () => false)) return;
    await new Promise((resolve) => { setTimeout(resolve, 500); });
  }
}

await waitForUndo();
const store = await createStore({ mongoUri, undoConfig }).catch((error) => {
  console.error(`The demo store could not start: ${error.message}\nIs MongoDB running? Start it with "npm run db:up", then restart.`);
  process.exit(1);
});
const server = store.app.listen(port, () => {
  console.log(`Demo store is running on http://localhost:${port}`);
  if (!undoConfig) console.log('It is not connected to UNDO yet. Run "npm run seed" in the project root and restart.');
});
for (const signal of ['SIGINT', 'SIGTERM']) {
  process.once(signal, () => { server.close(); store.close().finally(() => process.exit(0)); });
}
