// Creates a demo account with realistic, clearly marked example data, and connects the demo store.
// Running it again replaces the demo data. Other accounts are never touched.
import { readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import mongoose from 'mongoose';
import { env, ROOT_DIR } from '../config/env.js';
import { connectDatabase, createIndexes, disconnectDatabase } from '../config/database.js';
import * as m from '../models/index.js';
import { createUser } from '../services/auth.service.js';
import { captureEvent } from '../services/event.service.js';
import { createProject } from '../services/project.service.js';
import { approveRequest, completeRequest, createRequest, leaseRequest } from '../services/recovery.service.js';
import { decodePayload } from '../utils/payload.js';
import { ensurePlans } from '../services/plan.service.js';
import shared from '@undo/shared';

const DEMO = { name: 'Demo Developer', email: 'demo@undo.test', password: 'Undo-demo-2026' };
const ADMIN = { name: 'Platform Admin', email: 'admin@undo.test', password: 'Undo-admin-2026' };
const STORE_URI = process.env.STORE_MONGODB_URI || env.MONGODB_URI.replace(/\/[^/?]*(\?|$)/, '/undo_demo_store$1');

if (env.isProduction) {
  console.error('The seed script does not run with NODE_ENV=production.');
  process.exit(1);
}

try {
  await connectDatabase();
} catch (error) {
  console.error(`Could not connect to MongoDB: ${error.message}\nStart it with "npm run db:up" and wait until "docker compose ps" says healthy.`);
  process.exit(1);
}
await createIndexes();
await ensurePlans();
await removeDemoData();

const user = await createUser({ ...DEMO, verified: true, isDemo: true });
const admin = await createUser({ ...ADMIN, verified: true, isDemo: true, platformRole: 'admin' });
const organization = await m.Organization.findOneAndUpdate({ owner: user._id }, { name: 'Demo organization' }, { returnDocument: 'after' });
await m.Subscription.updateOne({ organization: organization._id }, { planKey: 'business' });
const auth = { type: 'user', user };

const store = await createProject(auth, { name: 'Demo store', description: 'Example data. Connected to the demo e-commerce app on port 4100.', environment: 'development', integrationType: 'sdk' });
const cms = await createProject(auth, { name: 'Newsroom CMS', description: 'Example data. Shows a project that has not been connected yet.', environment: 'staging', integrationType: 'webhook' });
await m.Project.updateMany({ organization: organization._id }, { isDemo: true });
const storeProject = await m.Project.findOne({ publicId: store.project.id });
const cmsProject = await m.Project.findOne({ publicId: cms.project.id });

// Thresholds that the small demo catalogue can reach.
await m.DetectionRule.deleteMany({ project: storeProject._id });
await m.DetectionRule.insertMany([
  { project: storeProject._id, name: 'Bulk price change', operation: 'UPDATE', resource: 'product', field: 'price', threshold: 8, windowSeconds: 300, severity: 'high' },
  { project: storeProject._id, name: 'Mass deletion', operation: 'DELETE', resource: 'product', threshold: 5, windowSeconds: 60, severity: 'critical' },
]);
await m.Integration.create([
  { project: storeProject._id, resource: 'product', label: 'Products', capabilities: { restoreFields: true, recreate: true }, source: 'sdk' },
  { project: cmsProject._id, resource: 'article', label: 'Articles', capabilities: { restoreFields: true, recreate: false }, source: 'dashboard' },
]);

// ---------------------------------------------------------------- history

const DAY = 86400_000;
const now = Date.now();
const at = (daysAgo, minutes = 0) => new Date(now - daysAgo * DAY + minutes * 60_000);
const catalogue = JSON.parse(readFileSync(path.join(ROOT_DIR, 'examples/demo-store/src/catalogue.json'), 'utf8'));
const SARA = { id: 'sara', type: 'user', name: 'Sara Ahmed' };
const BILAL = { id: 'bilal', type: 'user', name: 'Bilal Khan' };
const SYNC = { id: 'stock-sync', type: 'system', name: 'Stock sync' };
const IMPORT = { id: 'price-import', type: 'system', name: 'Price import' };

/** Deterministic pseudo-random numbers, so every seed looks the same. */
let state = 7;
const random = () => { state = (state * 16807) % 2147483647; return state / 2147483647; };
const between = (a, b) => Math.round(a + random() * (b - a));

const live = new Map();
const timeline = [];
const schedule = (when, run) => timeline.push({ when, run });

async function capture(project, resource, id, operation, after, { when, actor, bulkId, metadata }) {
  const before = live.get(id);
  const { event } = await captureEvent(project, {
    resource, resourceId: id, resourceLabel: (after || before).name || (after || before).title, operation,
    ...(before ? { before } : {}), ...(after ? { after } : {}), actor, bulkId, occurredAt: when, source: 'seed', status: 'COMMITTED',
    metadata: { ...metadata, seeded: true },
  });
  if (!event) return null;
  // Seeded events are dated in the past. Detection never looks at them.
  await m.Event.collection.updateOne({ _id: event._id }, { $set: { committedAt: when, createdAt: when } });
  if (after) live.set(id, after); else live.delete(id);
  return event;
}
const edit = (id, patch, options) => capture(storeProject, 'product', id, options.operation || 'UPDATE', { ...live.get(id), ...patch }, options);

catalogue.forEach(({ _id, ...product }, i) => {
  const when = at(29, i * 3);
  schedule(when, () => capture(storeProject, 'product', _id, 'CREATE', { ...product, createdAt: when.toISOString() }, { when, actor: SARA }));
  for (let d = 28; d > 3; d -= between(2, 6)) {
    const updateAt = at(d, between(0, 600));
    schedule(updateAt, () => edit(_id, { stock: Math.max(0, live.get(_id).stock + between(-4, 6)) }, { when: updateAt, actor: SYNC }));
  }
  const priceAt = at(between(8, 24), between(0, 500));
  if (i > 0) schedule(priceAt, () => edit(_id, { price: Math.round((product.price * between(92, 108)) / 100 / 100) * 100 }, { when: priceAt, actor: random() > 0.5 ? SARA : BILAL }));
});

const [laptop, thinkpad, , , , , , charger] = catalogue.map((p) => p._id);
let mistake;
let textEdit;
schedule(at(6), async () => { textEdit = await edit(thinkpad, { description: 'TODO', specs: { cpu: 'TODO', ram: '', storage: '' } }, { when: at(6), actor: BILAL }); });
schedule(at(6, 25), () => seedRestore(textEdit, ['description', 'specs.cpu', 'specs.ram', 'specs.storage'], at(6, 25), 'Placeholder text was published by mistake'));
schedule(at(4), async () => { mistake = await edit(laptop, { price: 58000, description: 'Business laptop with a 14-inch display. Includes charger.' }, { when: at(4), actor: BILAL, metadata: { screen: 'Product list' } }); });
schedule(at(3.5), () => capture(storeProject, 'product', charger, 'DELETE', null, { when: at(3.5), actor: BILAL }));

// A faulty import changes ten prices at once. The incident is still open.
const importAt = at(1.5);
const bulkId = 'seed-price-import';
const affected = catalogue.map((p) => p._id).filter((id) => id !== charger && id !== laptop);
affected.forEach((id, i) => {
  const when = new Date(importAt.getTime() + i * 400);
  schedule(when, () => edit(id, { price: Math.round(live.get(id).price / 100) }, { when, actor: IMPORT, bulkId, operation: 'BULK_UPDATE' }));
});

const articles = ['Budget summary 2026', 'Opening hours', 'Privacy notice'].map((title, i) => ({ id: `article-${i + 1}`, title }));
articles.forEach(({ id, title }, i) => {
  schedule(at(20 - i), () => capture(cmsProject, 'article', id, 'CREATE', { title, body: 'First draft.', status: 'draft' }, { when: at(20 - i), actor: SARA }));
  schedule(at(12 - i), () => capture(cmsProject, 'article', id, 'UPDATE', { title, body: 'Reviewed text.', status: 'published' }, { when: at(12 - i), actor: BILAL }));
});

for (const step of timeline.sort((a, b) => a.when - b.when)) await step.run();

/** Runs a restore through the real services, answering in place of the customer's application. */
async function seedRestore(event, fields, when, reason) {
  const request = await createRequest({ auth, project: storeProject, event, input: { fields, reason } });
  await approveRequest({ auth, project: storeProject, request, role: 'owner' });
  const leased = await leaseRequest({ _id: request._id });
  const wanted = decodePayload(leased.payload).changes;
  const after = Object.fromEntries(wanted.map((c) => [c.field, c.action === 'unset' ? { exists: false } : { exists: true, value: c.value }]));
  const done = await completeRequest(leased, storeProject, { status: 'applied', after });
  live.set(event.resourceId, shared.applyChanges(live.get(event.resourceId), wanted.map((c) => ({ field: c.field, ...(c.action === 'set' ? { after: c.value } : {}) }))));
  await m.RecoveryRequest.collection.updateOne({ _id: request._id }, { $set: { createdAt: when, approvedAt: when, finishedAt: when, isDemo: true, 'timeline.$[].at': when } });
  await m.Event.collection.updateOne({ publicId: done.resultEventId }, { $set: { occurredAt: when, committedAt: when, createdAt: when } });
}

// One request waits for approval, so the recovery screens have something to act on.
const waiting = await createRequest({ auth, project: storeProject, event: await m.Event.findById(mistake._id), input: { fields: ['price'], reason: 'The price should be 85,000' } });
await m.RecoveryRequest.collection.updateOne({ _id: waiting._id }, { $set: { isDemo: true } });

const rule = await m.DetectionRule.findOne({ project: storeProject._id, field: 'price' });
const last = new Date(importAt.getTime() + affected.length * 400);
await m.Incident.create({
  project: storeProject._id, source: 'seed', isDemo: true, rule: rule._id, groupKey: 'all', title: rule.name, severity: 'high', resource: 'product',
  description: `${affected.length} product records had "price" updated within 5 min. The rule allows 8.`,
  ruleSnapshot: { name: rule.name, metric: 'count', operation: 'UPDATE', resource: 'product', field: 'price', threshold: 8, windowSeconds: 300, perActor: false },
  affectedCount: affected.length, firstEventAt: importAt, lastEventAt: last, timeline: [{ action: 'opened', by: 'Detection rule', at: last }], createdAt: last,
});
await m.Incident.create({
  project: storeProject._id, source: 'seed', isDemo: true, title: 'Mass deletion', severity: 'medium', status: 'dismissed', resource: 'product',
  description: 'Old test products were removed on purpose.', affectedCount: 0, createdAt: at(15),
  timeline: [{ action: 'opened', by: 'Example', at: at(15) }, { action: 'dismissed', by: DEMO.name, note: 'Planned clean-up', at: at(15, 20) }],
});

// ------------------------------------------------- usage and notifications

await m.UsageRecord.deleteMany({ organization: organization._id });
const perDay = await m.Event.aggregate([
  { $match: { project: { $in: [storeProject._id, cmsProject._id] } } },
  { $group: { _id: { project: '$project', day: { $dateToString: { format: '%Y-%m-%d', date: '$occurredAt' } } }, events: { $sum: 1 }, bytes: { $sum: '$sizeBytes' } } },
]);
await m.UsageRecord.insertMany(perDay.map((r) => ({ project: r._id.project, organization: organization._id, day: r._id.day, events: r.events, bytes: r.bytes, apiRequests: r.events })));
await m.Notification.deleteMany({ user: { $in: [user._id, admin._id] } });
await m.EmailMessage.deleteMany({ to: { $in: [DEMO.email, ADMIN.email] } });
await m.Job.deleteMany({ type: { $in: ['usage.check', 'detection.evaluate'] }, $or: [{ 'payload.organization': String(organization._id) }, { 'payload.project': { $in: [String(storeProject._id), String(cmsProject._id)] } }] });
const incident = await m.Incident.findOne({ project: storeProject._id, status: 'open' });
await m.Notification.create([
  { user: user._id, project: storeProject._id, type: 'incident.opened', title: `${incident.title} in Demo store`, body: incident.description, link: `/app/incidents/${incident.publicId}`, isDemo: true, createdAt: last },
]);
// Seeding is not a real connection. The store counts as connected once it sends a signed request.
await m.Project.updateMany({ organization: organization._id }, { $unset: { connection: '' } });

// -------------------------------------------------------------- demo store

const shop = await mongoose.createConnection(STORE_URI).asPromise();
await shop.dropDatabase();
await shop.collection('products').insertMany([...live].filter(([id]) => /^[0-9a-f]{24}$/.test(id)).map(([id, p]) => ({
  _id: new mongoose.Types.ObjectId(id), ...p, createdAt: new Date(p.createdAt), updatedAt: new Date(), __v: 0,
})));
await shop.close();

writeFileSync(path.join(ROOT_DIR, 'examples/demo-store/.env'), [
  '# Written by "npm run seed". Development credentials for the demo project.',
  `UNDO_PROJECT_ID=${store.project.id}`, `UNDO_PUBLIC_KEY=${store.credential.publicKey}`, `UNDO_SECRET_KEY=${store.credential.secretKey}`,
  `UNDO_API_URL=${process.env.DEMO_UNDO_API_URL || `http://localhost:${env.PORT}/api/v1`}`, `UNDO_DASHBOARD_URL=${env.APP_URL}`, `STORE_MONGODB_URI=${STORE_URI}`, '',
].join('\n'), { mode: 0o600 });

console.log(`
Demo data is ready. Records made by this script are marked as example data.

  Developer   ${DEMO.email}   ${DEMO.password}
  Platform    ${ADMIN.email}  ${ADMIN.password}

The demo store's credentials were written to examples/demo-store/.env.
Restart the demo store if it is already running.
`);
await disconnectDatabase();

async function removeDemoData() {
  const users = await m.User.find({ email: { $in: [DEMO.email, ADMIN.email] }, isDemo: true });
  const orgs = await m.Organization.find({ owner: { $in: users.map((u) => u._id) } });
  const projects = await m.Project.find({ organization: { $in: orgs.map((o) => o._id) } }).distinct('_id');
  const credentials = await m.ApiCredential.find({ project: { $in: projects } }).distinct('_id');
  await m.Nonce.deleteMany({ credential: { $in: credentials } });
  for (const model of Object.values(mongoose.models)) {
    if (model.schema.path('project')) await model.deleteMany({ project: { $in: projects } });
    if (model.schema.path('organization')) await model.deleteMany({ organization: { $in: orgs.map((o) => o._id) } });
    if (model.schema.path('user')) await model.deleteMany({ user: { $in: users.map((u) => u._id) } });
  }
  await m.Organization.deleteMany({ _id: { $in: orgs.map((o) => o._id) } });
  await m.User.deleteMany({ _id: { $in: users.map((u) => u._id) } });
}
