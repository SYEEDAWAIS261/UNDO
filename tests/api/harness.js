// Runs the real API over HTTP against a real MongoDB database that belongs to one test file.
import { createRequire } from 'node:module';
import crypto from 'node:crypto';
import mongoose from 'mongoose';
import request from 'supertest';
import { createApp } from '../../apps/api/src/app.js';
import { connectDatabase, createIndexes } from '../../apps/api/src/config/database.js';
import { ensurePlans } from '../../apps/api/src/services/plan.service.js';
import { startWorker } from '../../apps/api/src/jobs/queue.js';
import { handlers } from '../../apps/api/src/jobs/handlers.js';
import { EmailMessage, Subscription, User } from '../../apps/api/src/models/index.js';
import { administeredOrganizations } from '../../apps/api/src/services/access.service.js';

const require = createRequire(import.meta.url);
export const sdk = require('@undo/sdk');
export const shared = require('@undo/shared');
export const PASSWORD = 'Correct-horse-42';

/** appName: names this test file's connection, so a server-wide failpoint can target it alone. */
/**
 * `worker: false` starts no worker, for a test that starts its own at a moment it chooses. `pool`
 * overrides the MongoDB pool options (a small pool, command monitoring).
 */
export async function startApi({ appName, worker = true, pool } = {}) {
  const name = `undo_test_${crypto.randomBytes(5).toString('hex')}`;
  const uri = new URL(process.env.TEST_MONGODB_URI);
  uri.pathname = `/${name}`;
  if (appName) uri.searchParams.set('appName', appName);
  await connectDatabase(uri.toString(), pool);
  await createIndexes();
  await ensurePlans();
  const stopWorker = worker ? startWorker(handlers) : async () => {};
  const server = createApp().listen(0);
  await new Promise((resolve) => { server.once('listening', resolve); });
  const origin = `http://127.0.0.1:${server.address().port}`;
  return {
    origin, baseUrl: `${origin}/api/v1`, http: request(origin), dbUri: uri,
    async stop() {
      await stopWorker();
      server.closeAllConnections();
      await new Promise((resolve) => { server.close(resolve); });
      await mongoose.connection.dropDatabase();
      await mongoose.disconnect();
    },
  };
}

export const uniqueEmail = (name = 'user') => `${name}-${crypto.randomBytes(4).toString('hex')}@example.com`;

export async function lastEmail(to) {
  return EmailMessage.findOne({ to }).sort({ createdAt: -1 }).lean();
}
export const tokenFrom = (email) => /token=([\w-]+)/.exec(email.text)[1];

/** Registers, confirms and signs in a user through the public API. */
export async function createAccount(api, { name = 'Test User', plan = 'business' } = {}) {
  const email = uniqueEmail();
  const registered = await api.http.post('/api/v1/auth/register').send({ name, email, password: PASSWORD, confirmPassword: PASSWORD, acceptTerms: true });
  if (registered.status !== 201) throw new Error(JSON.stringify(registered.body));
  await api.http.post('/api/v1/auth/verify-email').send({ token: tokenFrom(await lastEmail(email)) }).expect(200);
  const login = await api.http.post('/api/v1/auth/login').send({ email, password: PASSWORD }).expect(200);
  const user = await User.findOne({ email });
  const [organization] = await administeredOrganizations(user._id);
  await Subscription.updateOne({ organization: organization._id }, { planKey: plan });
  const token = login.body.data.accessToken;
  const call = (method) => (path, body) => {
    const r = api.http[method](`/api/v1${path}`).set('Authorization', `Bearer ${token}`);
    return body === undefined ? r : r.send(body);
  };
  return { email, token, user, organization, cookie: login.headers['set-cookie'], get: call('get'), post: call('post'), patch: call('patch'), put: call('put'), delete: call('delete') };
}

export async function createProject(account, overrides = {}) {
  const res = await account.post('/projects', { name: 'Shop', environment: 'development', integrationType: 'sdk', ...overrides });
  if (res.status !== 201) throw new Error(JSON.stringify(res.body));
  return { ...res.body.data.project, credential: res.body.data.credential };
}

const quiet = { debug() {}, info() {}, warn() {}, error() {}, log() {} };
export const createClient = (api, project, options = {}) => new sdk.Undo({
  projectId: project.id, publicKey: project.credential.publicKey, secretKey: project.credential.secretKey,
  baseUrl: api.baseUrl, logger: quiet, retryBaseMs: 10, ...options,
});

export async function waitFor(check, { timeout = 8000, message = 'condition' } = {}) {
  const end = Date.now() + timeout;
  for (;;) {
    const value = await check();
    if (value) return value;
    if (Date.now() > end) throw new Error(`Timed out waiting for ${message}`);
    await new Promise((resolve) => { setTimeout(resolve, 40); });
  }
}
