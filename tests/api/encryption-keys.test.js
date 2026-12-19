// Encryption key ring and key rotation: old values stay readable, new values name their key, and
// re-encryption can be stopped, repeated and reversed without breaking a single API key or webhook.
import crypto from 'node:crypto';
import { spawn } from 'node:child_process';
import express from 'express';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { ApiCredential, AuditLog, WebhookEndpoint } from '../../apps/api/src/models/index.js';
import { SecretError, createKeyRing, keyIdOf } from '../../apps/api/src/utils/crypto.js';
import { rotateSecrets, secretKeyStatus, secretsNotUnderCurrentKey } from '../../apps/api/src/services/secret-rotation.service.js';
import { PASSWORD, createAccount, createClient, createProject, startApi, waitFor } from './harness.js';

const K1 = '11'.repeat(32); // the key the test API runs with (tests/vitest.api.config.js)
const K2 = crypto.randomBytes(32).toString('hex');
const K3 = crypto.randomBytes(32).toString('hex');

/** The encryption of the release before key rotation, copied unchanged, to make and read old data. */
function legacyEncrypt(keyHex, plain, context) {
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv('aes-256-gcm', Buffer.from(keyHex, 'hex'), iv).setAAD(Buffer.from(context));
  const data = Buffer.concat([cipher.update(plain, 'utf8'), cipher.final()]);
  return ['v1', iv.toString('base64'), cipher.getAuthTag().toString('base64'), data.toString('base64')].join('.');
}
function legacyDecrypt(keyHex, stored, context) {
  const [version, iv, tag, data] = stored.split('.');
  if (version !== 'v1') throw new Error('Unknown secret format');
  const decipher = crypto.createDecipheriv('aes-256-gcm', Buffer.from(keyHex, 'hex'), Buffer.from(iv, 'base64'))
    .setAAD(Buffer.from(context)).setAuthTag(Buffer.from(tag, 'base64'));
  return Buffer.concat([decipher.update(Buffer.from(data, 'base64')), decipher.final()]).toString('utf8');
}

describe('key ring', () => {
  const ring = createKeyRing({ current: K2, previous: [K1] });

  it('encrypts with the current key and names it, without the secret or the key in the value', () => {
    const stored = ring.encrypt('undo_sk_plain-secret', 'cred_1');
    expect(stored.startsWith(`v2.${keyIdOf(K2)}.`)).toBe(true);
    expect(stored).not.toContain('plain-secret');
    expect(stored).not.toContain(Buffer.from('undo_sk_plain-secret').toString('base64'));
    expect(stored).not.toContain(K2);
    expect(ring.decrypt(stored, 'cred_1')).toBe('undo_sk_plain-secret');
    expect(ring.encrypt('same', 'c')).not.toBe(ring.encrypt('same', 'c')); // a new IV every time
  });

  it('reads values of the release before key rotation, under the current or a previous key', () => {
    expect(ring.decrypt(legacyEncrypt(K1, 'old-secret', 'cred_2'), 'cred_2')).toBe('old-secret');
    expect(createKeyRing({ current: K1 }).decrypt(legacyEncrypt(K1, 'old-secret', 'cred_2'), 'cred_2')).toBe('old-secret');
    expect(ring.inspect(legacyEncrypt(K1, 'x', 'c'), 'c')).toEqual({ format: 'v1', keyId: keyIdOf(K1), known: true, current: false });
  });

  it('refuses values that were moved, changed or made with an unknown key, and never says more than a key id', () => {
    const stored = ring.encrypt('s3cret-value', 'cred_3');
    const fails = (value, context, code) => {
      let error;
      try { ring.decrypt(value, context); } catch (e) { error = e; }
      expect(error).toBeInstanceOf(SecretError);
      expect(error.code).toBe(code);
      for (const hidden of ['s3cret-value', K1, K2, K3, value]) expect(error.message).not.toContain(hidden);
    };
    fails(stored, 'cred_other', 'DECRYPT_FAILED');
    fails(`${stored.slice(0, -4)}AAAA`, 'cred_3', 'DECRYPT_FAILED');
    fails(createKeyRing({ current: K3 }).encrypt('s3cret-value', 'cred_3'), 'cred_3', 'KEY_NOT_CONFIGURED');
    fails(legacyEncrypt(K3, 's3cret-value', 'cred_3'), 'cred_3', 'DECRYPT_FAILED');
    fails('plain text', 'cred_3', 'UNKNOWN_FORMAT');
  });

  it('refuses a key listed twice or of the wrong length', () => {
    expect(() => createKeyRing({ current: K1, previous: [K1] })).toThrow(/twice/);
    expect(() => createKeyRing({ current: 'ab' })).toThrow(/32 bytes/);
  });
});

describe('rotating the encryption key', () => {
  let api; let account; let receiver; let received = 0;
  const secrets = {}; // public id → the secret customers hold
  const stored = async () => [
    ...(await ApiCredential.find().select('+secretEncrypted').lean()).map((d) => ({ id: d.publicId, value: d.secretEncrypted })),
    ...(await WebhookEndpoint.find().select('+secretEncrypted').lean()).map((d) => ({ id: d.publicId, value: d.secretEncrypted })),
  ];
  let sdkProject; let hookProject;

  beforeAll(async () => {
    api = await startApi();
    account = await createAccount(api);
    sdkProject = await createProject(account);
    hookProject = await createProject(account, { integrationType: 'webhook' });
    const app = express();
    app.post('/undo', express.raw({ type: 'application/json' }), (req, res, next) => { received += 1; receiver.handler(req, res, next); });
    receiver = { server: app.listen(0) };
    await new Promise((r) => { receiver.server.once('listening', r); });
    const { secret } = (await account.put(`/projects/${hookProject.id}/webhook`, { url: `http://127.0.0.1:${receiver.server.address().port}/undo` }).expect(200)).body.data;
    receiver.handler = createClient(api, hookProject, { webhookSecret: secret }).webhookHandler();

    for (const p of [sdkProject, hookProject]) {
      const doc = await ApiCredential.findOne({ publicKey: p.credential.publicKey });
      secrets[doc.publicId] = p.credential.secretKey;
    }
    secrets[(await WebhookEndpoint.findOne()).publicId] = secret;
  });
  afterAll(async () => {
    receiver.server.close();
    await api.stop();
  });

  const pingWebhook = (http = account) => http.post(`/projects/${hookProject.id}/webhook/test`).expect(200).then((r) => r.body.data);

  it('keeps working with secrets stored by the release before key rotation', async () => {
    for (const { id } of await stored()) {
      const Model = id.startsWith('whe_') ? WebhookEndpoint : ApiCredential;
      await Model.updateOne({ publicId: id }, { $set: { secretEncrypted: legacyEncrypt(K1, secrets[id], id) } });
    }
    expect((await stored()).every((s) => s.value.startsWith('v1.'))).toBe(true);
    await createClient(api, sdkProject).ping();
    expect(await pingWebhook()).toMatchObject({ ok: true });
  });

  it('stores new secrets with the current key and its id', async () => {
    const { data } = (await account.post(`/projects/${sdkProject.id}/credentials`, { name: 'Second key' }).expect(201)).body;
    const doc = await ApiCredential.findOne({ publicKey: data.publicKey }).select('+secretEncrypted').lean();
    secrets[doc.publicId] = data.secretKey;
    expect(doc.secretEncrypted.startsWith(`v2.${keyIdOf(K1)}.`)).toBe(true);
    await createClient(api, { ...sdkProject, credential: data }).ping();
  });

  it('re-encrypts in steps, can be stopped, and changes nothing when run again', async () => {
    const ring = createKeyRing({ current: K2, previous: [K1] });
    expect(await rotateSecrets({ ring })).toMatchObject({ mode: 'check', reencrypted: 0, remaining: 4, failed: 0, complete: false });
    expect((await stored()).every((s) => !s.value.startsWith(`v2.${ring.currentKeyId}`))).toBe(true); // a check writes nothing

    const first = await rotateSecrets({ ring, apply: true, limit: 1 }); // as if stopped after one record
    expect(first).toMatchObject({ reencrypted: 1, remaining: 3, failed: 0, complete: false });
    const second = await rotateSecrets({ ring, apply: true });
    expect(second).toMatchObject({ reencrypted: 3, remaining: 0, failed: 0, complete: true });
    const third = await rotateSecrets({ ring, apply: true });
    expect(third).toMatchObject({ reencrypted: 0, remaining: 0, complete: true });
    expect(third.stores.apiCredentials.current + third.stores.webhookEndpoints.current).toBe(4);

    expect(await secretsNotUnderCurrentKey({ ring })).toBe(0);
    expect(await secretsNotUnderCurrentKey({ ring: createKeyRing({ current: K1 }) })).toBe(4);
    for (const { id, value } of await stored()) {
      expect(value.startsWith(`v2.${ring.currentKeyId}.`)).toBe(true);
      expect(ring.decrypt(value, id)).toBe(secrets[id]);
    }
    const logs = await AuditLog.find({ action: 'encryption.rotation_finished' }).sort({ _id: 1 }).lean();
    expect(logs.map((l) => [l.details.reencrypted, l.details.outcome])).toEqual([[1, 'incomplete'], [3, 'completed'], [0, 'completed']]);
    expect(await AuditLog.countDocuments({ action: 'encryption.rotation_started' })).toBe(3);
    const everything = JSON.stringify([first, second, third, logs]);
    for (const hidden of [K1, K2, ...Object.values(secrets)]) expect(everything).not.toContain(hidden);
  });

  it('never overwrites a secret that was replaced while it ran', async () => {
    const ring = createKeyRing({ current: K3, previous: [K2, K1] });
    const [target] = await ApiCredential.find().select('+secretEncrypted').lean();
    const replacement = ring.encrypt('rotated-by-customer', target.publicId);
    const original = ApiCredential.updateOne.bind(ApiCredential);
    let raced = false;
    ApiCredential.updateOne = async (filter, update) => {
      if (!raced && String(filter._id) === String(target._id)) {
        raced = true; // the customer rotates this key between the read and the write
        await original({ _id: target._id }, { $set: { secretEncrypted: replacement } });
      }
      return original(filter, update);
    };
    try {
      const report = await rotateSecrets({ ring, apply: true });
      expect(report.stores.apiCredentials.changedMeanwhile).toBe(1);
      // The customer's own new secret is under the current key, so the verification counts it as done.
      expect(report).toMatchObject({ outcome: 'completed', complete: true });
    } finally {
      ApiCredential.updateOne = original;
    }
    expect((await ApiCredential.findById(target._id).select('+secretEncrypted').lean()).secretEncrypted).toBe(replacement);
    // Replaced right after the re-encrypted value was written: counted for a later run, not as done.
    const [other] = await WebhookEndpoint.find().select('+secretEncrypted').lean();
    await WebhookEndpoint.updateOne({ _id: other._id }, { $set: { secretEncrypted: createKeyRing({ current: K2 }).encrypt(secrets[other.publicId], other.publicId) } });
    const late = ring.encrypt('rotated-right-after', other.publicId);
    const originalHook = WebhookEndpoint.updateOne.bind(WebhookEndpoint);
    WebhookEndpoint.updateOne = async (filter, update) => {
      const result = await originalHook(filter, update);
      if (String(filter._id) === String(other._id)) await originalHook({ _id: other._id }, { $set: { secretEncrypted: late } });
      return result;
    };
    try {
      const report = await rotateSecrets({ ring, apply: true });
      expect(report.stores.webhookEndpoints).toMatchObject({ changedMeanwhile: 1, reencrypted: 0, failed: 0 });
    } finally {
      WebhookEndpoint.updateOne = originalHook;
    }
    expect((await WebhookEndpoint.findById(other._id).select('+secretEncrypted').lean()).secretEncrypted).toBe(late);
    await WebhookEndpoint.updateOne({ _id: other._id }, { $set: { secretEncrypted: createKeyRing({ current: K2 }).encrypt(secrets[other.publicId], other.publicId) } });

    // Back to the state of the previous test: every secret under K2.
    const k2 = createKeyRing({ current: K2, previous: [K3] });
    expect(await rotateSecrets({ ring: k2, apply: true })).toMatchObject({ failed: 0 });
    await ApiCredential.updateOne({ _id: target._id }, { $set: { secretEncrypted: k2.encrypt(secrets[target.publicId], target.publicId) } });
    expect((await stored()).every((s) => s.value.startsWith(`v2.${keyIdOf(K2)}.`))).toBe(true);
  });

  it('works in a real API process that has only the new key', async () => {
    const env = {
      // development, not test: the test logger is silent, and the output is checked below.
      PATH: process.env.PATH, NODE_ENV: 'development', PORT: '0', LOG_LEVEL: 'info', MONGODB_URI: api.dbUri.toString(),
      JWT_SECRET: process.env.JWT_SECRET, ENCRYPTION_KEY: K2, APP_URL: 'http://localhost:5173', ALLOW_PRIVATE_WEBHOOKS: 'true', WORKER_INLINE: 'false',
    };
    const port = 4600 + Math.floor(Math.random() * 300);
    const child = spawn(process.execPath, ['apps/api/src/server.js'], { env: { ...env, PORT: String(port) } });
    let output = '';
    child.stdout.on('data', (c) => { output += c; });
    child.stderr.on('data', (c) => { output += c; });
    try {
      const origin = `http://127.0.0.1:${port}`;
      await waitFor(() => fetch(`${origin}/health/ready`).then((r) => r.ok).catch(() => false), { timeout: 15_000, message: 'the second API' });
      const remote = { ...api, baseUrl: `${origin}/api/v1` };
      for (const p of [sdkProject, hookProject]) await createClient(remote, p).ping();
      const login = await fetch(`${origin}/api/v1/auth/login`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ email: account.email, password: PASSWORD }) }).then((r) => r.json());
      const before = received;
      const test = await fetch(`${origin}/api/v1/projects/${hookProject.id}/webhook/test`, { method: 'POST', headers: { authorization: `Bearer ${login.data.accessToken}` } }).then((r) => r.json());
      expect(test.data).toMatchObject({ ok: true });
      expect(received).toBe(before + 1);
      expect(output).toMatch(/UNDO API is listening/); // proves the log is read
      expect(output).not.toMatch(/stored secret\(s\)/);
    } finally {
      child.kill();
    }
  });

  it('reports secrets that no configured key can read, without stopping the others or showing values', async () => {
    const broken = await createProject(account, { name: 'Broken' });
    const docs = await ApiCredential.find({ project: (await ApiCredential.findOne({ publicKey: broken.credential.publicKey })).project }).select('+secretEncrypted').lean();
    const [unknownKey] = docs;
    await ApiCredential.updateOne({ _id: unknownKey._id }, { $set: { secretEncrypted: createKeyRing({ current: K3 }).encrypt('lost-secret', unknownKey.publicId) } });
    const damaged = await createProject(account, { name: 'Damaged' });
    const damagedDoc = await ApiCredential.findOne({ publicKey: damaged.credential.publicKey }).select('+secretEncrypted').lean();
    await ApiCredential.updateOne({ _id: damagedDoc._id }, { $set: { secretEncrypted: `${damagedDoc.secretEncrypted.slice(0, -6)}AAAAAA` } });

    const ring = createKeyRing({ current: K2, previous: [K1] });
    const report = await rotateSecrets({ ring, apply: true });
    expect(report.failures.map((f) => [f.id, f.code]).sort()).toEqual([[unknownKey.publicId, 'KEY_NOT_CONFIGURED'], [damagedDoc.publicId, 'DECRYPT_FAILED']].sort());
    expect(report.complete).toBe(false);
    expect(report.stores.apiCredentials.current).toBeGreaterThanOrEqual(3);
    expect(await secretKeyStatus({ ring })).toMatchObject({ failed: 2 });
    for (const hidden of [K1, K2, K3, 'lost-secret', damaged.credential.secretKey]) expect(JSON.stringify(report)).not.toContain(hidden);

    // The running API, which has only K1, answers clearly and says nothing about the key.
    const error = await createClient(api, damaged).ping().catch((e) => e);
    expect(error.status ?? error.httpStatus).toBe(503);
    expect(JSON.stringify(error)).not.toContain(K1);
    // An API started now warns about them at once, by count only. The start-up check is quick and
    // decrypts nothing: it sees the value whose key is missing, while the damaged value, which names
    // a configured key, only shows as using a previous key. The command above found both.
    const child = spawn(process.execPath, ['apps/api/src/server.js'], {
      env: { PATH: process.env.PATH, NODE_ENV: 'development', PORT: String(4900 + Math.floor(Math.random() * 90)), LOG_LEVEL: 'warn', MONGODB_URI: api.dbUri.toString(), JWT_SECRET: process.env.JWT_SECRET, ENCRYPTION_KEY: K2, ENCRYPTION_PREVIOUS_KEYS: K1, WORKER_INLINE: 'false' },
    });
    let log = '';
    child.stdout.on('data', (c) => { log += c; });
    child.stderr.on('data', (c) => { log += c; });
    try {
      await waitFor(() => /API: 1 stored secret\(s\) need an encryption key that is not configured/.test(log) && /API: \d+ stored secret\(s\) still use a previous key/.test(log), { timeout: 15_000, message: 'the startup warning' }).catch((e) => { throw new Error(`${e.message}. Output: ${log.slice(0, 600)}`); });
    } finally {
      child.kill();
    }
    for (const hidden of [K1, K2, K3, 'lost-secret']) expect(log).not.toContain(hidden);
    await ApiCredential.deleteMany({ _id: { $in: [unknownKey._id, damagedDoc._id] } });
  });

  it('can go back to the format of the release before key rotation', async () => {
    const back = createKeyRing({ current: K1, previous: [K2] });
    expect(await rotateSecrets({ ring: back, apply: true, target: 'legacy' })).toMatchObject({ failed: 0, complete: true });
    for (const { id, value } of await stored()) {
      expect(value.startsWith('v1.')).toBe(true);
      expect(legacyDecrypt(K1, value, id)).toBe(secrets[id]); // what the older release does
    }
    await createClient(api, sdkProject).ping(); // the test API has only K1
    expect(await pingWebhook()).toMatchObject({ ok: true });
  });

  it('has a command that checks, re-encrypts and reports by exit code', async () => {
    const run = (args, keys) => new Promise((resolve) => {
      const child = spawn(process.execPath, ['apps/api/src/scripts/rotate-secrets.js', ...args], {
        env: { PATH: process.env.PATH, NODE_ENV: 'test', LOG_LEVEL: 'warn', MONGODB_URI: api.dbUri.toString(), JWT_SECRET: process.env.JWT_SECRET, ...keys },
      });
      let output = '';
      child.stdout.on('data', (c) => { output += c; });
      child.stderr.on('data', (c) => { output += c; });
      child.on('close', (code) => resolve({ code, output }));
    });
    const keys = { ENCRYPTION_KEY: K2, ENCRYPTION_PREVIOUS_KEYS: K1 };
    const check = await run([], keys);
    expect(check).toMatchObject({ code: 2 });
    expect(check.output).toMatch(/Checking only/);
    const apply = await run(['--apply'], keys);
    expect(apply.code).toBe(0);
    expect(apply.output).toMatch(/Every secret uses the current key/);
    expect((await run([], { ENCRYPTION_KEY: K2 })).code).toBe(0); // the old key is no longer needed
    const missing = await run([], { ENCRYPTION_KEY: K3 });
    expect(missing.code).toBe(1);
    expect(missing.output).toMatch(/KEY_NOT_CONFIGURED/);
    expect((await run(['--bogus'], keys)).code).toBe(1);
    for (const { output } of [check, apply, missing]) for (const hidden of [K1, K2, K3, ...Object.values(secrets)]) expect(output).not.toContain(hidden);
  });
});
