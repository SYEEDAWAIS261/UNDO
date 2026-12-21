// Shared rate limits: the MongoDB counter store, the two failure modes, and trusted proxies.
// Two real API processes sharing counters are tested in rate-limits-processes.test.js.
import crypto from 'node:crypto';
import express from 'express';
import request from 'supertest';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { AuditLog, EmailMessage, Event, RateLimitCounter, Session, User } from '../../apps/api/src/models/index.js';
import { MongoRateLimitStore, hashIdentity } from '../../apps/api/src/services/rate-limit-store.js';
import { createLimiter, trustedProxyCheck, warnAboutRateLimitStore } from '../../apps/api/src/middleware/limits.js';
import { logger } from '../../apps/api/src/config/logger.js';
import { PASSWORD, createAccount, createProject, shared, startApi, uniqueEmail } from './harness.js';

let api;
beforeAll(async () => { api = await startApi(); });
afterAll(async () => { await api.stop(); });
afterEach(() => { vi.restoreAllMocks(); });

const store = (name, windowMs = 60_000, timeoutMs) => {
  const s = new MongoRateLimitStore({ name: `${name}${crypto.randomBytes(3).toString('hex')}`, timeoutMs });
  s.init({ windowMs });
  return s;
};

describe('the counter store', () => {
  it('counts simultaneous requests exactly once each, also the very first ones', async () => {
    const s = store('race');
    const results = await Promise.all(Array.from({ length: 100 }, () => s.increment('203.0.113.7')));
    expect(results.map((r) => r.totalHits).sort((a, b) => a - b)).toEqual(Array.from({ length: 100 }, (_, i) => i + 1));
    expect(await RateLimitCounter.countDocuments({ _id: { $regex: `^${s.name}:` } })).toBe(1);
  });

  it('starts a new count in the next window, and reports when the window ends', async () => {
    const s = store('window', 400);
    const first = await s.increment('a');
    expect(first.totalHits).toBe(1);
    expect(first.resetTime.getTime() % 400).toBe(0);
    expect(first.resetTime.getTime()).toBeGreaterThan(Date.now());
    await s.increment('a');
    await new Promise((r) => { setTimeout(r, first.resetTime.getTime() - Date.now() + 20); });
    expect((await s.increment('a')).totalHits).toBe(1);
  });

  it('keeps counters of different callers and limiters apart', async () => {
    const a = store('a');
    const b = store('b');
    await a.increment('x');
    await a.increment('x');
    expect((await a.increment('y')).totalHits).toBe(1);
    expect((await b.increment('x')).totalHits).toBe(1);
  });

  it('stores an HMAC, never the address, email or key, and expires it after the window', async () => {
    const s = store('privacy');
    const identities = ['198.51.100.23', 'account:alice@example.com', 'key:undo_pk_abcdef123456:198.51.100.23'];
    for (const id of identities) await s.increment(id);
    const docs = await RateLimitCounter.find({ _id: { $regex: `^${s.name}:` } }).lean();
    expect(docs).toHaveLength(3);
    const text = JSON.stringify(docs);
    for (const raw of ['198.51.100.23', 'alice', 'example.com', 'undo_pk_abcdef123456']) expect(text).not.toContain(raw);
    for (const id of identities) expect(text).toContain(hashIdentity(s.name, id));
    for (const d of docs) expect(d.expiresAt.getTime()).toBeGreaterThan(Date.now() + 60_000 - 1000);
    const indexes = await RateLimitCounter.collection.indexes();
    expect(indexes.find((i) => i.key.expiresAt === 1)).toMatchObject({ expireAfterSeconds: 0 });
  });

  it('decrements and resets', async () => {
    const s = store('reset');
    await s.increment('k');
    await s.increment('k');
    await s.decrement('k');
    expect((await s.increment('k')).totalHits).toBe(2);
    await s.resetKey('k');
    expect((await s.increment('k')).totalHits).toBe(1);
  });

  it('fails with a store error when MongoDB errors or does not answer in time', async () => {
    const s = store('fail', 60_000, 150);
    vi.spyOn(RateLimitCounter.collection, 'findOneAndUpdate').mockRejectedValueOnce(new Error('connection lost'));
    await expect(s.increment('k')).rejects.toMatchObject({ name: 'RateLimitStoreError' });
    vi.spyOn(RateLimitCounter.collection, 'findOneAndUpdate').mockReturnValueOnce(new Promise(() => {}));
    const started = Date.now();
    await expect(s.increment('k')).rejects.toMatchObject({ name: 'RateLimitStoreError' });
    expect(Date.now() - started).toBeLessThan(1000);
  });
});

/** A small app with one limiter, to test limits without the real routes' high test settings. */
function miniApp({ limit = 3, key = (req) => req.ip, failMode = 'open', storeKind = 'mongo', hops = 0, timeoutMs } = {}) {
  const app = express();
  app.set('trust proxy', hops);
  app.use(express.json());
  app.use(createLimiter({ name: `mini${crypto.randomBytes(3).toString('hex')}`, windowMs: 60_000, limit, key, failMode, store: storeKind, timeoutMs }));
  app.post('/x', (req, res) => res.json({ ok: true, ip: req.ip }));
  app.use((error, _req, res, _next) => res.status(error.status || 500).json({ error: { code: error.code } }));
  return request(app);
}

describe('limits', () => {
  it('refuses the request after the limit with 429 and Retry-After', async () => {
    const app = miniApp({ limit: 3 });
    for (let i = 0; i < 3; i += 1) await app.post('/x').expect(200);
    const refused = await app.post('/x').expect(429);
    expect(refused.body.error.code).toBe('RATE_LIMITED');
    expect(Number(refused.headers['retry-after'])).toBeGreaterThan(0);
  });

  it('counts one account across addresses', async () => {
    const app = miniApp({ limit: 2, hops: 1, key: (req) => `account:${req.body.email}` });
    await app.post('/x').set('X-Forwarded-For', '203.0.113.1').send({ email: 'a@example.com' }).expect(200);
    await app.post('/x').set('X-Forwarded-For', '203.0.113.2').send({ email: 'a@example.com' }).expect(200);
    await app.post('/x').set('X-Forwarded-For', '203.0.113.3').send({ email: 'a@example.com' }).expect(429);
    await app.post('/x').set('X-Forwarded-For', '203.0.113.3').send({ email: 'b@example.com' }).expect(200);
  });
});

/** Makes every counter update fail, as when MongoDB cannot be reached. */
const breakStore = () => vi.spyOn(RateLimitCounter.collection, 'findOneAndUpdate').mockRejectedValue(new Error('connection lost'));

function signed(project, { method = 'GET', path = '/api/v1/integrations/ping', body = '', secret = project.credential.secretKey, nonce = crypto.randomBytes(16).toString('hex') } = {}) {
  const timestamp = Math.floor(Date.now() / 1000);
  const r = api.http[method.toLowerCase()](path).set({
    'x-undo-key': project.credential.publicKey, 'x-undo-timestamp': String(timestamp), 'x-undo-nonce': nonce,
    'x-undo-signature': shared.signRequest({ secret, method, path, timestamp, nonce, body }),
  });
  return body ? r.set('Content-Type', 'application/json').send(body) : r;
}

describe('when the store fails: sign-in and account routes refuse', () => {
  it('answers 503 on every one of the 9 routes and does nothing else', async () => {
    const account = await createAccount(api);
    const emailsBefore = await EmailMessage.countDocuments();
    const sessionsBefore = await Session.countDocuments();
    const auditBefore = await AuditLog.countDocuments();
    const newEmail = uniqueEmail('blocked');
    breakStore();
    const auth = { Authorization: `Bearer ${account.token}` };
    const attempts = [
      ['/auth/register', { name: 'New', email: newEmail, password: PASSWORD, confirmPassword: PASSWORD, acceptTerms: true }],
      ['/auth/login', { email: account.email, password: PASSWORD }],
      ['/auth/verify-email', { token: 'a'.repeat(43) }],
      ['/auth/resend-verification', { email: account.email }],
      ['/auth/forgot-password', { email: account.email }],
      ['/auth/reset-password', { token: 'a'.repeat(43), password: PASSWORD, confirmPassword: PASSWORD }],
      ['/me/password', { currentPassword: PASSWORD, password: 'Another-horse-43', confirmPassword: 'Another-horse-43' }, auth],
      ['/me/delete', { password: PASSWORD, confirm: 'DELETE' }, auth],
      ['/contact', { name: 'A', email: 'a@example.com', subject: 'Hello', message: 'A message long enough.' }],
    ];
    for (const [path, body, headers = {}] of attempts) {
      const res = await api.http.post(`/api/v1${path}`).set(headers).send(body);
      expect(res.status, path).toBe(503);
      expect(res.body.error.code, path).toBe('RATE_LIMIT_UNAVAILABLE');
    }
    vi.restoreAllMocks();
    expect(await User.countDocuments({ email: newEmail })).toBe(0);
    expect(await EmailMessage.countDocuments()).toBe(emailsBefore);
    expect(await Session.countDocuments()).toBe(sessionsBefore);
    expect(await AuditLog.countDocuments()).toBe(auditBefore);
    expect((await User.findById(account.user._id)).status).toBe('active');
  });

  it('also refuses when the store does not answer within the time limit', async () => {
    vi.spyOn(RateLimitCounter.collection, 'findOneAndUpdate').mockReturnValue(new Promise(() => {}));
    const started = Date.now();
    const res = await api.http.post('/api/v1/auth/login').send({ email: 'nobody@example.com', password: PASSWORD });
    expect(res.status).toBe(503);
    expect(res.body.error.code).toBe('RATE_LIMIT_UNAVAILABLE');
    expect(Date.now() - started).toBeLessThan(6000); // up to three limiters wait 1.5 s each
  }, 15_000);
});

describe('when the store fails: every other request continues, with every check still applied', () => {
  let account; let project;
  beforeAll(async () => { account = await createAccount(api); project = await createProject(account); });

  it('records a correctly signed change', async () => {
    breakStore();
    const body = JSON.stringify({ resource: 'product', resourceId: `p-${crypto.randomBytes(3).toString('hex')}`, operation: 'UPDATE', before: { price: 1 }, after: { price: 2 }, status: 'COMMITTED' });
    const res = await signed(project, { method: 'POST', path: '/api/v1/events', body });
    expect(res.status).toBe(201);
    vi.restoreAllMocks();
    expect(await Event.countDocuments({ publicId: res.body.data.event.id })).toBe(1);
  });

  it('still refuses a wrong signature, a replay, a missing signature, a missing scope and an invalid body', async () => {
    const owner = account;
    const narrow = (await owner.post(`/projects/${project.id}/credentials`, { name: 'Recorder', scopes: ['events:write'] }).expect(201)).body.data;
    breakStore();
    expect((await signed(project, { secret: 'undo_sk_wrong' })).body.error.code).toBe('INVALID_SIGNATURE');
    const nonce = crypto.randomBytes(16).toString('hex');
    expect((await signed(project, { nonce })).status).toBe(200);
    expect((await signed(project, { nonce })).body.error.code).toBe('REPLAY_DETECTED');
    expect((await api.http.get('/api/v1/integrations/ping')).body.error.code).toBe('SIGNATURE_REQUIRED');
    const recorder = { ...project, credential: narrow };
    const denied = await signed(recorder, { path: '/api/v1/incidents' });
    expect(denied.status).toBe(403);
    expect(denied.body.error.code).toBe('INSUFFICIENT_SCOPE');
    const invalid = await signed(project, { method: 'POST', path: '/api/v1/events', body: JSON.stringify({ resource: '' }) });
    expect(invalid.status).toBe(400);
  });

  it('serves the dashboard to signed-in users, and still refuses others', async () => {
    const stranger = await createAccount(api);
    breakStore();
    await account.get('/projects').expect(200);
    expect((await api.http.get('/api/v1/projects')).status).toBe(401);
    expect((await api.http.get('/api/v1/projects').set('Authorization', 'Bearer not-a-token')).status).toBe(401);
    expect((await stranger.get(`/projects/${project.id}`)).status).toBe(404);
  });
});

describe('log lines about the store', () => {
  it('warn once per failure mode when it fails, and report once when it recovers', async () => {
    const account = await createAccount(api);
    // Earlier tests leave the store marked as failing: let both modes recover first.
    await account.get('/projects').expect(200);
    await api.http.post('/api/v1/auth/login').send({ email: account.email, password: 'wrong' }).expect(401);
    const warn = vi.spyOn(logger, 'warn');
    const info = vi.spyOn(logger, 'info');
    const lines = (spy, text) => spy.mock.calls.filter(([, message]) => String(message).includes(text));
    breakStore();
    for (let i = 0; i < 5; i += 1) await account.get('/projects').expect(200);
    for (let i = 0; i < 5; i += 1) await api.http.post('/api/v1/auth/login').send({ email: account.email, password: 'wrong' }).expect(503);
    expect(lines(warn, 'requests continue without rate limiting')).toHaveLength(1);
    expect(lines(warn, 'refused with 503')).toHaveLength(1);
    RateLimitCounter.collection.findOneAndUpdate.mockRestore();
    await account.get('/projects').expect(200);
    await api.http.post('/api/v1/auth/login').send({ email: account.email, password: 'wrong' }).expect(401);
    const recovered = lines(info, 'Rate-limit store recovered');
    expect(recovered.map(([fields]) => fields.mode).sort()).toEqual(['closed', 'open']);
    expect(recovered.every(([fields]) => fields.affected >= 5)).toBe(true);
    expect(JSON.stringify(warn.mock.calls)).not.toContain(account.email);
  });

  it('warn when the memory fallback is used in production', () => {
    const log = { warn: vi.fn() };
    warnAboutRateLimitStore(log, { store: 'memory', production: true });
    expect(log.warn).toHaveBeenCalledWith(expect.stringContaining('RATE_LIMIT_STORE=memory'));
    warnAboutRateLimitStore(log, { store: 'memory', production: false });
    warnAboutRateLimitStore(log, { store: 'mongo', production: true });
    expect(log.warn).toHaveBeenCalledTimes(1);
  });
});

describe('trusted proxies', () => {
  it('with 0 hops, a forged X-Forwarded-For does not change the address that is counted', async () => {
    const app = miniApp({ limit: 2, storeKind: 'memory', hops: 0 });
    for (const forged of ['203.0.113.1', '203.0.113.2']) await app.post('/x').set('X-Forwarded-For', forged).expect(200);
    await app.post('/x').set('X-Forwarded-For', '203.0.113.3').expect(429);
  });

  it('with 1 hop, the address the proxy saw is counted, whatever the client adds in front', async () => {
    const app = miniApp({ limit: 2, storeKind: 'memory', hops: 1 });
    expect((await app.post('/x').set('X-Forwarded-For', '198.51.100.9, 203.0.113.5').expect(200)).body.ip).toBe('203.0.113.5');
    await app.post('/x').set('X-Forwarded-For', '198.51.100.10, 203.0.113.5').expect(200);
    await app.post('/x').set('X-Forwarded-For', '198.51.100.11, 203.0.113.5').expect(429);
    await app.post('/x').set('X-Forwarded-For', '203.0.113.6').expect(200);
  });

  it('with 2 hops, the client in front of both proxies is counted', async () => {
    const app = miniApp({ limit: 1, storeKind: 'memory', hops: 2 });
    expect((await app.post('/x').set('X-Forwarded-For', '198.51.100.1, 203.0.113.7, 10.0.0.2').expect(200)).body.ip).toBe('203.0.113.7');
    await app.post('/x').set('X-Forwarded-For', '198.51.100.2, 203.0.113.7, 10.0.0.2').expect(429);
  });

  it('warns once when the setting looks wrong, and never blocks', () => {
    const run = (check, headers, path = '/api/v1/projects') => { const next = vi.fn(); check({ path, headers }, {}, next); expect(next).toHaveBeenCalledOnce(); };
    const zero = { warn: vi.fn() };
    const zeroCheck = trustedProxyCheck({ hops: 0, production: true, log: zero });
    run(zeroCheck, { 'x-forwarded-for': '203.0.113.1' });
    run(zeroCheck, { 'x-forwarded-for': '203.0.113.2' });
    expect(zero.warn).toHaveBeenCalledTimes(1);
    expect(zero.warn.mock.calls[0][0]).toContain('TRUST_PROXY_HOPS is 0');

    const quiet = { warn: vi.fn() };
    run(trustedProxyCheck({ hops: 0, production: false, log: quiet }), { 'x-forwarded-for': '203.0.113.1' });
    run(trustedProxyCheck({ hops: 1, production: true, log: quiet }), { 'x-forwarded-for': '203.0.113.1' });
    run(trustedProxyCheck({ hops: 2, production: true, log: quiet }), { 'x-forwarded-for': '203.0.113.1' }, '/health/ready');
    expect(quiet.warn).not.toHaveBeenCalled();

    const short = { warn: vi.fn() };
    const shortCheck = trustedProxyCheck({ hops: 2, production: true, log: short });
    run(shortCheck, { 'x-forwarded-for': '203.0.113.1' });
    run(shortCheck, {});
    expect(short.warn).toHaveBeenCalledTimes(1);
    expect(short.warn.mock.calls[0][1]).toContain('higher than the number of proxies');
  });
});
