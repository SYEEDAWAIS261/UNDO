'use strict';
// SDK compatibility check for every Node version the SDK declares (engines: >=18).
// The main test suites use vitest, which needs Node 22.12 or later, so this check uses only
// Node itself: node:assert, node:http and the global fetch the SDK relies on.
// It runs in an empty project where only the release package is installed, so it checks signatures
// with its own copy of the documented protocol, not with the package's code.
// Run: node tests/sdk-compat/run.cjs   (UNDO_SDK_PACKAGE names the package; default @undo/sdk)
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const http = require('node:http');
const { inspect } = require('node:util');

const PACKAGE = process.env.UNDO_SDK_PACKAGE || '@undo/sdk';
const sdk = require(PACKAGE);

/** The signing protocol as documented (docs: Security), written out independently. */
const shared = {
  HEADERS: { key: 'x-undo-key', timestamp: 'x-undo-timestamp', nonce: 'x-undo-nonce', signature: 'x-undo-signature', delivery: 'x-undo-delivery' },
  mac: (secret, parts) => `v1=${crypto.createHmac('sha256', secret).update(parts.join('\n')).digest('hex')}`,
  hash: (body) => crypto.createHash('sha256').update(body ?? '').digest('hex'),
  verifyRequestSignature({ secret, method, path, timestamp, nonce, body, signature }) {
    const expected = Buffer.from(shared.mac(secret, ['undo-request-v1', method.toUpperCase(), path, String(timestamp), nonce, shared.hash(body)]));
    const given = Buffer.from(String(signature ?? ''));
    return given.length === expected.length && crypto.timingSafeEqual(given, expected);
  },
  signWebhook: ({ secret, deliveryId, timestamp, body }) => shared.mac(secret, ['undo-webhook-v1', deliveryId, String(timestamp), shared.hash(body)]),
};

const keys = { projectId: 'project_compat', publicKey: 'undo_pk_compat', secretKey: 'undo_sk_compat_secret_value' };
const quiet = { debug() {}, info() {}, warn() {}, error() {} };
const tests = [];
const test = (name, fn) => tests.push({ name, fn });

/** A local API that checks each request's signature, the way the real one does. */
async function fakeApi(answer) {
  const requests = [];
  const server = http.createServer((req, res) => {
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => {
      const body = Buffer.concat(chunks).toString();
      const h = (name) => req.headers[name];
      const valid = shared.verifyRequestSignature({
        secret: keys.secretKey, method: req.method, path: req.url,
        timestamp: h(shared.HEADERS.timestamp), nonce: h(shared.HEADERS.nonce), body, signature: h(shared.HEADERS.signature),
      });
      requests.push({ method: req.method, url: req.url, body: body && JSON.parse(body), key: h(shared.HEADERS.key), userAgent: h('user-agent'), valid });
      const [status, payload] = answer(requests.length, req);
      res.writeHead(status, { 'content-type': 'application/json' }).end(JSON.stringify(payload));
    });
  });
  await new Promise((resolve) => { server.listen(0, '127.0.0.1', resolve); });
  const baseUrl = `http://127.0.0.1:${server.address().port}/api/v1`;
  return { baseUrl, requests, close: () => new Promise((resolve) => { server.close(resolve); }) };
}

const ok = (data) => [200, { success: true, data }];

test('loads every export', () => {
  for (const name of ['Undo', 'UndoError', 'UndoConfigError', 'UndoValidationError', 'UndoApiError', 'UndoNetworkError', 'verifyWebhook', 'createMemoryLedger', 'createMongoLedger']) {
    assert.ok(sdk[name], name);
  }
});

test('loads with import as well, sharing the same objects', async () => {
  const esm = await import(PACKAGE);
  assert.equal(esm.Undo, sdk.Undo);
  assert.equal(esm.default, sdk);
  assert.deepEqual(Object.keys(esm).filter((k) => k !== 'default').sort(), Object.keys(sdk).sort());
});

test('states its version and sends it in the User-Agent', async () => {
  assert.match(sdk.version, /^\d+\.\d+\.\d+(-[0-9A-Za-z.]+)?$/);
  const api = await fakeApi(() => ok({ event: { id: 'evt_1' } }));
  try {
    const undo = new sdk.Undo({ ...keys, baseUrl: api.baseUrl, logger: quiet });
    await undo.capture({ resource: 'product', resourceId: 1, operation: 'UPDATE', before: { price: 1 }, after: { price: 2 } });
    assert.equal(api.requests[0].userAgent, `undo-sdk-node/${sdk.version} node/${process.versions.node}`);
  } finally { await api.close(); }
});

test('rejects bad configuration', () => {
  assert.throws(() => new sdk.Undo({ ...keys, publicKey: 'undo_sk_wrong' }), (e) => e.code === 'CONFIG_ERROR');
  assert.throws(() => new sdk.Undo({ ...keys, baseUrl: 'nope' }), (e) => e.code === 'CONFIG_ERROR');
});

test('never shows the secret key when the client is logged', () => {
  const undo = new sdk.Undo({ ...keys, webhookSecret: 'undo_whsec_hidden_value', logger: quiet });
  const text = inspect(undo, { depth: 5 }) + JSON.stringify(undo);
  assert.doesNotMatch(text, /compat_secret_value|whsec_hidden_value/);
});

test('signs requests that the API accepts, over real HTTP', async () => {
  const api = await fakeApi((n, req) => (req.url.endsWith('/integrations/ping') ? ok({ project: { id: keys.projectId } }) : [201, { success: true, data: { event: { id: `evt_${n}` } } }]));
  try {
    const undo = new sdk.Undo({ ...keys, baseUrl: api.baseUrl, logger: quiet });
    const pinged = await undo.ping();
    assert.equal(pinged.project.id, keys.projectId);
    const captured = await undo.captureUpdate({ resource: 'product', resourceId: 7, before: { price: 1 }, after: { price: 2 } });
    assert.ok(captured.event.id.startsWith('evt_'));
    assert.equal(api.requests.length, 2);
    for (const r of api.requests) {
      assert.equal(r.valid, true, `${r.method} ${r.url} has a valid signature`);
      assert.equal(r.key, keys.publicKey);
    }
    assert.equal(api.requests[1].body.operation, 'UPDATE');
    assert.equal(JSON.stringify(api.requests).includes(keys.secretKey), false);
  } finally { await api.close(); }
});

test('retries a temporary failure, then succeeds', async () => {
  const api = await fakeApi((n) => (n === 1 ? [503, { success: false, error: { code: 'UNAVAILABLE', message: 'm', requestId: 'r' } }] : ok({ project: { id: keys.projectId } })));
  try {
    const undo = new sdk.Undo({ ...keys, baseUrl: api.baseUrl, logger: quiet, retryBaseMs: 1 });
    await undo.ping();
    assert.equal(api.requests.length, 2);
    assert.equal(api.requests[0].url, api.requests[1].url);
  } finally { await api.close(); }
});

test('reports API errors with their code and does not retry them', async () => {
  const api = await fakeApi(() => [403, { success: false, error: { code: 'INSUFFICIENT_SCOPE', message: 'm', requestId: 'r' } }]);
  try {
    const undo = new sdk.Undo({ ...keys, baseUrl: api.baseUrl, logger: quiet, retryBaseMs: 1 });
    await assert.rejects(undo.ping(), (e) => e instanceof sdk.UndoApiError && e.code === 'INSUFFICIENT_SCOPE');
    assert.equal(api.requests.length, 1);
  } finally { await api.close(); }
});

test('reports a network failure', async () => {
  const undo = new sdk.Undo({ ...keys, baseUrl: 'http://127.0.0.1:9/api/v1', logger: quiet, retryBaseMs: 1, maxRetries: 0 });
  await assert.rejects(undo.ping(), (e) => e instanceof sdk.UndoNetworkError);
});

test('verifies webhooks and refuses changed or old ones', () => {
  const secret = 'undo_whsec_compat';
  const deliveryId = 'dlv_1';
  const body = JSON.stringify({ deliveryId, type: 'restore.requested' });
  const sign = (timestamp, b = body) => ({
    [shared.HEADERS.delivery]: deliveryId, [shared.HEADERS.timestamp]: String(timestamp),
    [shared.HEADERS.signature]: shared.signWebhook({ secret, deliveryId, timestamp: String(timestamp), body: b }),
  });
  const now = Math.floor(Date.now() / 1000);
  assert.equal(sdk.verifyWebhook({ rawBody: body, headers: sign(now), secret }).type, 'restore.requested');
  assert.equal(sdk.verifyWebhook({ rawBody: Buffer.from(body), headers: sign(now), secret }).deliveryId, deliveryId);
  assert.throws(() => sdk.verifyWebhook({ rawBody: body.replace('requested', 'approved'), headers: sign(now), secret }), sdk.UndoValidationError);
  assert.throws(() => sdk.verifyWebhook({ rawBody: body, headers: sign(now - 3600), secret }), sdk.UndoValidationError);
  assert.throws(() => sdk.verifyWebhook({ rawBody: JSON.parse(body), headers: sign(now), secret }), sdk.UndoValidationError);
});

test('remembers finished restores in the memory ledger, up to its limit', async () => {
  const ledger = sdk.createMemoryLedger(2);
  const [a, b, c] = [crypto.randomUUID(), crypto.randomUUID(), crypto.randomUUID()];
  assert.equal(await ledger.get(a), null);
  await ledger.save(a, { status: 'RESTORED' });
  await ledger.save(b, { status: 'RESTORED' });
  await ledger.save(c, { status: 'FAILED' });
  assert.equal(await ledger.get(a), null);
  assert.deepEqual(await ledger.get(c), { status: 'FAILED' });
});

// Restores and privacy (1.0.0-rc.2): the same rules on every Node version.
const restoreOf = (changes, extra = {}) => ({ recoveryId: 'rec_c', resource: 'product', resourceId: 'p1', mode: 'fields', changes, ...extra });
const applied = (after) => ({ applyFields: async () => ({ status: 'applied', before: {}, after }) });

test('keeps an excluded value out of a restore result and proves it with a private check', async () => {
  const undo = new sdk.Undo({ ...keys, logger: quiet, excludeFields: ['costPrice'] });
  undo.registerHandler('product', applied({ costPrice: { exists: true, value: 7 } }));
  const result = await undo.registry.execute(
    restoreOf([{ field: 'costPrice', action: 'set', value: 7, expected: { exists: false } }], { accepts: { skippedFields: true, privateChecks: true }, privatePaths: [] }),
    { excludeFields: ['costPrice'] },
  );
  assert.equal(result.status, 'applied');
  assert.deepEqual(result.redactedFields, ['costPrice']);
  assert.deepEqual(result.privateChecks, [{ field: 'costPrice', check: 'equals_requested', ok: true }]);
  assert.ok(!JSON.stringify(result).includes('"value":7'));
});

test('refuses before writing when an older server cannot verify a private value', async () => {
  let called = false;
  const undo = new sdk.Undo({ ...keys, logger: quiet, excludeFields: ['costPrice'] });
  undo.registerHandler('product', { applyFields: async () => { called = true; return { status: 'applied' }; } });
  const result = await undo.registry.execute(restoreOf([{ field: 'costPrice', action: 'set', value: 7, expected: { exists: false } }]), { excludeFields: ['costPrice'] });
  assert.equal(result.code, 'PRIVACY_NEEDS_NEWER_SERVER');
  assert.equal(called, false);
});

test('reports a thrown error as a code, without its text', async () => {
  const undo = new sdk.Undo({ ...keys, logger: quiet });
  undo.registerHandler('product', { applyFields: async () => { throw new Error('disk full: S3CR3T'); } });
  const result = await undo.registry.execute(restoreOf([{ field: 'price', action: 'set', value: 1, expected: { exists: false } }]), {});
  assert.equal(result.code, 'HANDLER_EXCEPTION');
  assert.ok(!JSON.stringify(result).includes('S3CR3T'));
});

(async () => {
  let failed = 0;
  for (const { name, fn } of tests) {
    try {
      await fn();
      console.log(`ok - ${name}`);
    } catch (error) {
      failed += 1;
      console.log(`not ok - ${name}\n  ${String(error && error.stack || error).split('\n').slice(0, 4).join('\n  ')}`);
    }
  }
  console.log(`\nNode ${process.version}: ${tests.length - failed} passed, ${failed} failed`);
  process.exitCode = failed ? 1 : 0;
})();
