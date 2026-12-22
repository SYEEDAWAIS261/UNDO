// Checks a running installation from the outside, through its public address:
//
//   UNDO_PASSWORD='...' node scripts/smoke-test.js https://undo.example.com you@example.com
//
// It signs in, creates a temporary project, records a change with the SDK, approves a restore,
// applies it, checks the history and deletes the project again. The account needs a confirmed
// email address and room for one more project.
import { Undo } from '@undo/sdk';

// --api-only skips the web-app check, for an API process on its own (the recovery drill's copy).
const apiOnly = process.argv.includes('--api-only');
const [origin, email] = process.argv.slice(2).filter((a) => a !== '--api-only');
const password = process.env.UNDO_PASSWORD;
if (!origin || !email || !password) {
  console.error("Usage: UNDO_PASSWORD='...' node scripts/smoke-test.js https://undo.example.com you@example.com");
  process.exit(1);
}
const baseUrl = `${origin.replace(/\/$/, '')}/api/v1`;
let token;
async function call(method, path, body) {
  const res = await fetch(baseUrl + path, { method, headers: { 'content-type': 'application/json', ...(token ? { authorization: `Bearer ${token}` } : {}) }, ...(body ? { body: JSON.stringify(body) } : {}) });
  const json = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(`${method} ${path}: HTTP ${res.status} ${json.error?.message || ''}`);
  return json.data;
}
async function step(name, work) {
  const started = Date.now();
  const value = await work();
  console.log(`ok   ${name} (${Date.now() - started} ms)`);
  return value;
}
function expect(condition, message) { if (!condition) throw new Error(message); }

const record = { price: 58000, stock: 7 };
let project;
try {
  if (!apiOnly) await step('web app is served', async () => expect((await (await fetch(origin)).text()).includes('<div id="root">'), 'The web app did not load'));
  await step('sign in', async () => { ({ accessToken: token } = await call('POST', '/auth/login', { email, password })); });
  const created = await step('create a project', () => call('POST', '/projects', { name: `Smoke test ${new Date().toISOString()}`, environment: 'staging' }));
  project = created.project;
  const undo = new Undo({ projectId: project.id, publicKey: created.credential.publicKey, secretKey: created.credential.secretKey, baseUrl });
  undo.registerHandler('product', {
    async applyFields({ changes }) {
      if (changes.some((c) => record[c.field] !== c.expected.value)) return { status: 'conflict' };
      for (const c of changes) record[c.field] = c.value;
      return { status: 'applied', after: Object.fromEntries(changes.map((c) => [c.field, { exists: true, value: record[c.field] }])) };
    },
  });
  await step('signed request', () => undo.ping());
  await step('register a handler', () => undo.syncHandlers());
  const event = await step('record a change', () => undo.captureUpdate({ resource: 'product', resourceId: 'smoke', before: { price: 85000, stock: 7 }, after: { ...record }, status: 'COMMITTED' }));
  const request = await step('request a restore', () => undo.restore({ eventId: event.id, fields: ['price'] }));
  await step('approve it', () => call('POST', `/recovery/requests/${request.id}/approve`));
  await step('apply it', () => undo.runPendingRestores());
  await step('verify the result', async () => {
    expect(record.price === 85000 && record.stock === 7, 'The restored record is wrong');
    expect((await undo.getRestore(request.id)).status === 'SUCCEEDED', 'The restore did not succeed');
    const { events } = await undo.getHistory({ resource: 'product', resourceId: 'smoke' });
    expect(events.length === 2 && events[0].operation === 'RESTORE', 'The restore is missing from history');
  });
} catch (error) {
  console.error(`FAIL ${error.message}`);
  process.exitCode = 1;
} finally {
  if (project) await step('delete the project', () => call('DELETE', `/projects/${project.id}`, { confirmName: project.name })).catch((e) => console.error(e.message));
}
if (!process.exitCode) console.log('\nThis installation works.');
