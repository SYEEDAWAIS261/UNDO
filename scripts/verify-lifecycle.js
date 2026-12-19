// Hands-on check of a running development installation ("npm run dev" in another window):
//
//   npm run verify
//
// It acts through the same addresses a person uses: the UNDO API and the demo store, which records
// its changes with the SDK. It then reads MongoDB over its own connection and compares. Nothing is
// assumed to have worked. The records stay in the database, so that you can look at them in Compass.
// All requests, answers and documents are written to verification-output.txt.
import { createWriteStream } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { isDeepStrictEqual, inspect } from 'node:util';
import mongoose from 'mongoose';

const API = process.env.VERIFY_API_URL || 'http://localhost:4000/api/v1';
const STORE = process.env.VERIFY_STORE_URL || 'http://localhost:4100/api';
const MONGO = process.env.VERIFY_MONGODB_URI || 'mongodb://127.0.0.1:27017/?replicaSet=rs0&directConnection=true';
const DEMO = { email: 'demo@undo.test', password: 'Undo-demo-2026' };
const file = fileURLToPath(new URL('../verification-output.txt', import.meta.url));
const log = createWriteStream(file);
const ids = {};
let failed = 0;
let passed = 0;

const text = (value) => inspect(value, { depth: 8, breakLength: 110, maxArrayLength: 200, maxStringLength: 400 });
const say = (line = '') => { console.log(line); log.write(`${line}\n`); };
const detail = (line) => log.write(`${line}\n`);
const show = (label, value) => say(`  ${label}: ${text(value).replace(/\n/g, '\n  ')}`);
const heading = (title) => say(`\n=== ${title}`);
function check(name, actual, expected) {
  const ok = isDeepStrictEqual(actual, expected);
  if (ok) passed += 1; else failed += 1;
  say(`  ${ok ? 'PASS' : 'FAIL'}  ${name}`);
  if (!ok) { show('  expected', expected); show('  found   ', actual); }
}

const SECRET = /"(accessToken|password|confirmPassword|token|secretKey)":"[^"]+"/g;
async function http(method, url, { body, token, headers } = {}) {
  const res = await fetch(url, {
    method, headers: { 'content-type': 'application/json', ...(token ? { authorization: `Bearer ${token}` } : {}), ...headers },
    ...(body ? { body: JSON.stringify(body) } : {}),
  });
  const raw = await res.text();
  detail(`\n> ${method} ${url} ${body ? JSON.stringify(body).replace(SECRET, '"$1":"(hidden)"') : ''}\n< ${res.status} ${raw.replace(SECRET, '"$1":"(hidden)"').replace(/token=[\w-]+/g, 'token=(hidden)')}`);
  let json = null;
  try { json = JSON.parse(raw); } catch { /* an empty answer */ }
  return { status: res.status, json, data: json?.data };
}
const api = (method, path, body, token = ids.token) => http(method, API + path, { body, token });
const store = (method, path, body) => http(method, STORE + path, { body, headers: { 'x-demo-user': 'bilal' } });
async function must(promise, status) {
  const answer = await promise;
  if (![].concat(status).includes(answer.status)) throw new Error(`Unexpected answer: HTTP ${answer.status} ${JSON.stringify(answer.json)}`);
  return answer;
}
async function until(what, read, seconds = 25) {
  for (const end = Date.now() + seconds * 1000; ;) {
    const value = await read();
    if (value) return value;
    if (Date.now() > end) throw new Error(`Waited ${seconds} seconds for: ${what}`);
    await new Promise((r) => { setTimeout(r, 250); });
  }
}

const connection = await mongoose.createConnection(MONGO, { serverSelectionTimeoutMS: 4000 }).asPromise().catch((e) => {
  console.error(`MongoDB cannot be reached: ${e.message}\nRun "npm run db:up" first.`);
  process.exit(1);
});
const products = connection.useDb('undo_demo_store').collection('products');
const undoDb = connection.useDb('undo');
const eventsDb = undoDb.collection('events');
const oid = (id) => new mongoose.Types.ObjectId(id);
const product = (id) => products.findOne({ _id: oid(id) });
const storedEvents = (id) => eventsDb.find({ resource: 'product', resourceId: id }).sort({ version: 1 }).toArray();
const without = (doc, ...fields) => Object.fromEntries(Object.entries(doc).filter(([k]) => !fields.includes(k)));
const brief = (e) => ({ publicId: e.publicId, operation: e.operation, version: e.version, status: e.status, changedFields: e.changedFields, ...(e.recoveryId ? { recoveryId: String(e.recoveryId) } : {}) });

const newEvent = (id, version) => until(`version ${version} of ${id}`, async () => {
  const doc = await eventsDb.findOne({ resource: 'product', resourceId: id, version, status: 'COMMITTED' });
  return doc && (await must(api('GET', `/events/${doc.publicId}`), 200)).data;
});
const finished = (id) => until(`restore ${id} to finish`, async () => {
  const { data } = await must(api('GET', `/recovery/requests/${id}`), 200);
  return ['SUCCEEDED', 'FAILED', 'CONFLICT'].includes(data.status) && data;
});
async function restore(eventId, fields, extra = {}) {
  const choice = { eventId, ...(fields ? { fields } : {}) };
  const preview = (await must(api('POST', '/recovery/preview', choice), 200)).data;
  const request = (await must(api('POST', '/recovery/requests', { ...choice, expectedVersion: preview.currentVersion, reason: 'Verification', ...extra }), 201)).data;
  const untouched = request.status;
  return { preview, request, untouched };
}
const approve = async (request) => { await must(api('POST', `/recovery/requests/${request.id}/approve`), 200); return finished(request.id); };
const changes = (event) => event.changes.map((c) => ({ field: c.field, before: c.before, after: c.after }));

try {
  heading('1. Services');
  check('MongoDB is a replica set with a primary', (await connection.db.admin().command({ hello: 1 })).isWritablePrimary, true);
  check('The API reaches its database', (await http('GET', API.replace('/api/v1', '/health/ready'))).json, { status: 'ok', database: true });
  const status = (await http('GET', `${STORE}/status`)).json;
  show('Demo store', status);
  check('The demo store is connected through the SDK', status.connected, true);

  heading('2. Registration and login');
  const email = `verify-${Date.now()}@example.com`;
  const password = 'Verify-me-2026';
  const registered = await must(api('POST', '/auth/register', { name: 'Verification User', email, password, confirmPassword: password, acceptTerms: true }, null), 201);
  show('POST /auth/register', registered.data.user);
  const userDoc = await undoDb.collection('users').findOne({ email });
  check('The password is stored only as a hash', JSON.stringify(userDoc).includes(password), false);
  check('A wrong password is refused', (await api('POST', '/auth/login', { email, password: 'Wrong-pass-2026' }, null)).status, 401);
  const mails = (await must(api('GET', `/dev/outbox?to=${encodeURIComponent(email)}`, undefined, null), 200)).data;
  await must(api('POST', '/auth/verify-email', { token: /token=([\w-]+)/.exec(mails[0].text)[1] }, null), 200);
  const login = await must(api('POST', '/auth/login', { email, password }, null), 200);
  show('POST /auth/login', login.data.user);
  check('The address is confirmed in MongoDB', (await undoDb.collection('users').findOne({ email })).emailVerifiedAt instanceof Date, true);
  const strangerToken = login.data.accessToken;
  ids.token = (await must(api('POST', '/auth/login', DEMO, null), 200)).data.accessToken;

  heading('3. A price change recorded by the SDK: 85,000 to 58,000');
  const created = (await must(store('POST', '/products', { name: 'Verification Monitor', category: 'Monitors', price: 85000, stock: 10, description: 'Original text', specs: { panel: 'IPS' } }), 201)).json;
  ids.product = created._id;
  await newEvent(ids.product, 1);
  check('The product starts at 85000', (await product(ids.product)).price, 85000);
  const patched = await must(store('PATCH', `/products/${ids.product}`, { price: 58000, stock: 9 }), 200);
  show('Demo store PATCH answer', { price: patched.json.price, stock: patched.json.stock });
  const mistake = await newEvent(ids.product, 2);
  show('GET /events/:id', { id: mistake.id, operation: mistake.operation, status: mistake.status, version: mistake.version, source: mistake.source, actor: mistake.actor, changes: changes(mistake) });
  check('The event holds the old and the new values', Object.fromEntries(changes(mistake).map((c) => [c.field, [c.before, c.after]])), { price: [85000, 58000], stock: [10, 9] });
  check('Another account cannot see this event', (await api('GET', `/events/${mistake.id}`, undefined, strangerToken)).status, 404);
  const damaged = await product(ids.product);
  show('MongoDB products document', damaged);
  const eventsBefore = await storedEvents(ids.product);

  heading('4. Restore only the price');
  const one = await restore(mistake.id, ['price']);
  show('POST /recovery/preview', one.preview.items);
  check('Nothing is written before approval', (await product(ids.product)).price, 58000);
  const done = await approve(one.request);
  show('GET /recovery/requests/:id', { id: done.id, status: done.status, resultEventId: done.resultEventId });
  check('The restore succeeded', done.status, 'SUCCEEDED');

  heading('5. The MongoDB document after the restore');
  const repaired = await product(ids.product);
  show('MongoDB products document', repaired);
  check('price is 85000 again', repaired.price, 85000);
  check('stock keeps its newer value', repaired.stock, 9);
  check('Every other field is identical', without(repaired, 'price', 'updatedAt'), without(damaged, 'price', 'updatedAt'));

  heading('6a. Conflict: the field changed again after the mistake');
  await must(store('PATCH', `/products/${ids.product}`, { price: 79000 }), 200);
  await newEvent(ids.product, 4);
  const again = { eventId: mistake.id, fields: ['price'] };
  const preview = (await must(api('POST', '/recovery/preview', again), 200)).data;
  const refused = await api('POST', '/recovery/requests', { ...again, expectedVersion: preview.currentVersion });
  show(`POST /recovery/requests answered HTTP ${refused.status}`, refused.json.error);
  check('The restore is refused because of the newer change', [refused.status, refused.json.error.code], [409, 'NEWER_CHANGES']);
  check('MongoDB still holds the newer price', (await product(ids.product)).price, 79000);

  heading('6b. Conflict: the record was changed directly in MongoDB');
  await must(store('PATCH', `/products/${ids.product}`, { price: 1 }), 200);
  const second = await newEvent(ids.product, 5);
  const pending = await restore(second.id, ['price']);
  await products.updateOne({ _id: oid(ids.product) }, { $set: { price: 70000 } });
  const conflict = await approve(pending.request);
  show('GET /recovery/requests/:id', { id: conflict.id, status: conflict.status, error: conflict.error });
  check('The restore stops with a conflict', conflict.status, 'CONFLICT');
  check('The value written outside UNDO is not overwritten', (await product(ids.product)).price, 70000);

  heading('7. Deleted record');
  const beforeDelete = await product(ids.product);
  await must(store('DELETE', `/products/${ids.product}`), 204);
  check('The document is gone from MongoDB', await product(ids.product), null);
  const deletion = await until('the delete event', async () => {
    const doc = await eventsDb.findOne({ resource: 'product', resourceId: ids.product, operation: 'DELETE', status: 'COMMITTED' });
    return doc && (await must(api('GET', `/events/${doc.publicId}`), 200)).data;
  });
  const back = await approve((await restore(deletion.id)).request);
  show('GET /recovery/requests/:id', { id: back.id, mode: back.mode, status: back.status });
  const recreated = await product(ids.product);
  show('MongoDB products document', recreated);
  check('Same identifier and the same contents', recreated && without(recreated, 'updatedAt'), without(beforeDelete, 'updatedAt'));

  heading('8. Faulty bulk price import');
  const read = async () => Object.fromEntries((await products.find().sort({ _id: 1 }).toArray()).map((p) => [String(p._id), p]));
  const good = await read();
  const started = new Date();
  const run = (await must(store('POST', '/mistakes/price-import'), 200)).json;
  show('Demo store answer', run);
  const wrong = await read();
  const prices = (set) => Object.values(set).map((p) => p.price);
  show('Prices in MongoDB before', prices(good));
  show('Prices in MongoDB after ', prices(wrong));
  check('The import damaged every price', Object.keys(good).filter((id) => good[id].price === wrong[id].price), []);
  const incident = await until('an incident', async () => {
    const { data } = await must(api('GET', `/incidents?projectId=${status.projectId}&limit=50`), 200);
    return data.find((i) => i.resource === 'product' && new Date(i.lastEventAt) >= started && i.affectedCount >= run.count);
  });
  ids.incident = incident.id;
  show('GET /incidents', { id: incident.id, title: incident.title, severity: incident.severity, status: incident.status, affectedCount: incident.affectedCount, description: incident.description });
  check('Detection changed no data', prices(await read()), prices(wrong));
  const full = (await must(api('GET', `/incidents/${incident.id}`), 200)).data;
  const own = new Set((await eventsDb.find({ bulkId: run.bulkId }).toArray()).map((e) => e.publicId));
  const chosen = full.events.filter((e) => own.has(e.id)).map((e) => e.id);
  check('The incident lists every damaged record', chosen.length, run.count);
  let batch = (await must(api('POST', `/incidents/${incident.id}/restore`, { eventIds: chosen }), 201)).data;
  show('POST /incidents/:id/restore', batch);
  const batches = [batch.batchId];
  const waiting = batch.skipped.filter((s) => s.code === 'RECOVERY_IN_PROGRESS');
  if (waiting.length) {
    // The demo data holds a restore that still waits for approval. A record can have only one open
    // restore, so it has to be cancelled (or approved) before that record can join.
    const { data } = await must(api('GET', '/recovery/requests?status=PENDING_APPROVAL&limit=100'), 200);
    for (const r of data.filter((x) => waiting.some((w) => w.resourceId === x.resourceId) && x.batchId !== batch.batchId)) {
      await must(api('POST', `/recovery/requests/${r.id}/cancel`), 200);
      say(`  Cancelled the older waiting restore ${r.id}`);
    }
    batch = (await must(api('POST', `/incidents/${incident.id}/restore`, { eventIds: waiting.map((w) => w.eventId) }), 201)).data;
    show('POST /incidents/:id/restore for the rest', batch);
    batches.push(batch.batchId);
  }
  for (const id of batches) show('POST /recovery/batches/:id/approve', (await must(api('POST', `/recovery/batches/${id}/approve`), 200)).data);
  const results = await until('all restores of the batch', async () => {
    const data = [];
    for (const id of batches) data.push(...(await must(api('GET', `/recovery/requests?batchId=${id}&limit=100`), 200)).data);
    return data.length === run.count && data.every((r) => ['SUCCEEDED', 'FAILED', 'CONFLICT'].includes(r.status)) && data.map((r) => r.status);
  }, 60);
  check('Every restore succeeded', results, Array(run.count).fill('SUCCEEDED'));
  const healed = await read();
  show('Prices in MongoDB now   ', prices(healed));
  const same = (set) => Object.fromEntries(Object.entries(set).map(([id, p]) => [id, without(p, 'updatedAt')]));
  check('Every document is as it was before the import', same(healed), same(good));
  await must(api('POST', `/incidents/${incident.id}/resolve`, { note: 'Prices restored by the verification' }), 200);

  heading('9. Old events are unchanged, restores are new events');
  const history = await storedEvents(ids.product);
  for (const e of history) show(`version ${e.version}`, brief(e));
  check('The first events are identical in MongoDB, byte for byte', history.slice(0, eventsBefore.length), eventsBefore);
  check('Versions are complete', history.map((e) => e.version), history.map((_, i) => i + 1));
  const restores = history.filter((e) => e.operation === 'RESTORE').map((e) => e.publicId);
  check('Every successful restore made its own event', [done.resultEventId, back.resultEventId].every((id) => restores.includes(id)), true);
  check('The conflict and the refused request made no RESTORE event', restores.length, 3); // price, recreate, bulk
  const attempts = [];
  for (const method of ['PUT', 'PATCH', 'DELETE']) attempts.push((await api(method, `/events/${mistake.id}`, method === 'DELETE' ? undefined : { operation: 'CREATE' })).status);
  check('The API has no way to edit or delete an event', attempts, [404, 404, 404]);
  const resettle = await api('POST', `/events/${mistake.id}/fail`, { reason: 'Attempt to rewrite history' });
  show(`POST /events/:id/fail answered HTTP ${resettle.status}`, resettle.json.error);
  check('A committed event cannot be marked as failed', [resettle.status, resettle.json.error?.code], [409, 'EVENT_ALREADY_SETTLED']);
  check('It is still identical in MongoDB', (await storedEvents(ids.product)).slice(0, eventsBefore.length), eventsBefore);

  heading('Look at these in MongoDB Compass');
  say(`  undo_demo_store.products   { _id: ObjectId("${ids.product}") }`);
  say(`  undo.events                { resourceId: "${ids.product}" }   sort { version: 1 }`);
  say(`  undo.recoveryrequests      { resourceId: "${ids.product}" }`);
  say(`  undo.incidents             { publicId: "${ids.incident}" }`);
} catch (error) {
  failed += 1;
  say(`\n  FAIL  ${error.message}`);
  detail(error.stack);
} finally {
  say(`\n${passed} checks passed, ${failed} failed. Everything that was sent and received is in verification-output.txt`);
  await connection.close();
  await new Promise((r) => { log.end(r); });
  process.exitCode = failed ? 1 : 0;
}
