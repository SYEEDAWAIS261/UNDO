// Key rotation runs: full verification, passes and late arrivals, audit trail of every outcome.
import crypto from 'node:crypto';
import { spawn } from 'node:child_process';
import mongoose from 'mongoose';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { ApiCredential, AuditLog, WebhookEndpoint } from '../../apps/api/src/models/index.js';
import { audit } from '../../apps/api/src/services/audit.service.js';
import { createKeyRing } from '../../apps/api/src/utils/crypto.js';
import { MAX_PASSES, rotateSecrets } from '../../apps/api/src/services/secret-rotation.service.js';
import { createAccount, createProject, startApi } from './harness.js';

const K1 = '11'.repeat(32); // the key of the test API (tests/vitest.api.config.js)
const K2 = crypto.randomBytes(32).toString('hex');
const old = createKeyRing({ current: K1 });
const ring = createKeyRing({ current: K2, previous: [K1] });

let api; let account;
const secrets = {}; // publicId → the secret its owner holds

beforeAll(async () => { api = await startApi(); account = await createAccount(api); });
afterAll(async () => { await api.stop(); });

/** Three API keys and one webhook secret, all under K1, as before a rotation. Made once, reset per test. */
let original;
async function freshSecrets() {
  if (original) {
    await ApiCredential.deleteMany({ publicId: { $nin: Object.keys(original) } }); // records added by a test
    for (const k of Object.keys(secrets)) if (!(k in original)) delete secrets[k];
    for (const [id, secret] of Object.entries(original)) {
      const Model = id.startsWith('whe_') ? WebhookEndpoint : ApiCredential;
      await Model.updateOne({ publicId: id }, { $set: { secretEncrypted: old.encrypt(secret, id) } });
    }
    return;
  }
  for (let i = 0; i < 3; i += 1) {
    const p = await createProject(account, { name: `Shop ${i}` });
    const doc = await ApiCredential.findOne({ publicKey: p.credential.publicKey }).lean();
    secrets[doc.publicId] = p.credential.secretKey;
  }
  const hook = await createProject(account, { name: 'Hooks', integrationType: 'webhook' });
  const { secret } = (await account.put(`/projects/${hook.id}/webhook`, { url: 'http://127.0.0.1:9/undo' }).expect(200)).body.data;
  secrets[(await WebhookEndpoint.findOne().lean()).publicId] = secret;
  await ApiCredential.deleteMany({ publicId: { $nin: Object.keys(secrets) } }); // the webhook project's own key
  original = { ...secrets };
}
const storedValues = async () => [
  ...(await ApiCredential.find().select('+secretEncrypted').lean()),
  ...(await WebhookEndpoint.find().select('+secretEncrypted').lean()),
].map((d) => ({ id: d.publicId, value: d.secretEncrypted }));

/** Damages the encrypted data of one stored API secret, keeping its format and key id. */
async function damage(publicId) {
  const doc = await ApiCredential.findOne({ publicId }).select('+secretEncrypted').lean();
  const parts = doc.secretEncrypted.split('.');
  parts[parts.length - 1] = Buffer.from('damaged bytes').toString('base64');
  await ApiCredential.updateOne({ _id: doc._id }, { $set: { secretEncrypted: parts.join('.') } });
}

const runCommand = (args, keys) => new Promise((resolve) => {
  const child = spawn(process.execPath, ['apps/api/src/scripts/rotate-secrets.js', ...args], {
    env: { PATH: process.env.PATH, NODE_ENV: 'test', MONGODB_URI: api.dbUri.toString(), JWT_SECRET: process.env.JWT_SECRET, ...keys },
  });
  let output = '';
  child.stdout.on('data', (c) => { output += c; });
  child.stderr.on('data', (c) => { output += c; });
  child.on('close', (code) => resolve({ code, output }));
});

describe('every stored secret is decrypted when checked (fix 1)', () => {
  beforeEach(freshSecrets);

  it('finds a damaged value that carries the current key id', async () => {
    const target = Object.keys(secrets).find((id) => id.startsWith('cred_'));
    await damage(target); // still "v2.<id of K1>." and so far counted as done without decrypting
    const check = await rotateSecrets({ ring: old });
    expect(check.failures).toEqual([expect.objectContaining({ id: target, code: 'DECRYPT_FAILED' })]);
    expect(check).toMatchObject({ complete: false, failed: 1 });
    expect(check.stores.apiCredentials.verified).toBe(2);
    expect(check.stores.webhookEndpoints.verified).toBe(1);
    const command = await runCommand([], { ENCRYPTION_KEY: K1 });
    expect(command.code).toBe(1);
    expect(command.output).toContain(`${target}: DECRYPT_FAILED`);
  });

  it('finds a damaged value in the older format when going back to it', async () => {
    expect(await rotateSecrets({ ring: old, apply: true, target: 'legacy' })).toMatchObject({ complete: true });
    const target = Object.keys(secrets).find((id) => id.startsWith('cred_'));
    await damage(target);
    const check = await rotateSecrets({ ring: old, target: 'legacy' });
    expect(check.failures).toEqual([expect.objectContaining({ id: target, code: 'DECRYPT_FAILED' })]);
    expect(check.complete).toBe(false);
  });

  it('counts every readable secret under the current key as verified', async () => {
    expect(await rotateSecrets({ ring, apply: true })).toMatchObject({ failed: 0, complete: true });
    const check = await rotateSecrets({ ring });
    expect(check.stores.apiCredentials).toMatchObject({ total: 3, verified: 3, current: 3, failed: 0 });
    for (const { id, value } of await storedValues()) expect(ring.decrypt(value, id)).toBe(secrets[id]);
  });
});

/**
 * Stores a new API secret under K1, with an _id lower than every existing one, as another process
 * could: _ids are made by the process that creates the record, not by the database.
 */
async function insertBehind() {
  const _id = new mongoose.Types.ObjectId(`000000${crypto.randomBytes(9).toString('hex')}`);
  const publicId = `cred_late${crypto.randomBytes(6).toString('hex')}`;
  const secret = `undo_sk_late_${crypto.randomBytes(8).toString('hex')}`;
  const { project } = await ApiCredential.findOne().lean();
  await ApiCredential.collection.insertOne({
    _id, publicId, project, name: 'Created during the rotation', publicKey: `pk_${publicId}`, secretLast4: secret.slice(-4),
    secretEncrypted: old.encrypt(secret, publicId), status: 'active', createdAt: new Date(), updatedAt: new Date(),
  });
  secrets[publicId] = secret;
  return publicId;
}
const valueOf = async (publicId) => (await ApiCredential.findOne({ publicId }).select('+secretEncrypted').lean()).secretEncrypted;
const underNewKey = async (publicId) => {
  const value = await valueOf(publicId);
  return value.startsWith(`v2.${ring.currentKeyId}.`) && ring.decrypt(value, publicId) === secrets[publicId];
};

describe('records created while a rotation runs (fix 3)', () => {
  beforeEach(freshSecrets);

  it('re-encrypts a record that appeared behind the scan in a pass that rewrote others', async () => {
    let late;
    const report = await rotateSecrets({ ring, apply: true, hooks: {
      afterRecord: async ({ pass, phase }) => { if (pass === 1 && phase === 'rewrite' && !late) late = await insertBehind(); },
    } });
    expect(report).toMatchObject({ outcome: 'completed', complete: true, passes: 2, reencrypted: 5, remaining: 0 });
    expect(await underNewKey(late)).toBe(true);
  });

  it('runs another pass when the pass itself rewrote nothing', async () => {
    expect(await rotateSecrets({ ring, apply: true })).toMatchObject({ outcome: 'completed', passes: 1 });
    let late;
    const report = await rotateSecrets({ ring, apply: true, hooks: {
      afterRecord: async ({ pass, phase }) => { if (pass === 1 && phase === 'rewrite' && !late) late = await insertBehind(); },
    } });
    expect(report).toMatchObject({ outcome: 'completed', passes: 2, reencrypted: 1, remaining: 0 });
    expect(await underNewKey(late)).toBe(true);
  });

  it('finds a record that appeared behind the verification scan by the final count', async () => {
    let late;
    const report = await rotateSecrets({ ring, apply: true, hooks: {
      afterRecord: async ({ pass, phase }) => { if (pass === 1 && phase === 'verify' && !late) late = await insertBehind(); },
    } });
    expect(report).toMatchObject({ outcome: 'completed', passes: 2, remaining: 0 });
    expect(await underNewKey(late)).toBe(true);
  });

  it('stops after the maximum number of passes while such records keep appearing, and says so', async () => {
    const report = await rotateSecrets({ ring, apply: true, hooks: {
      afterRecord: async ({ phase, doc }) => { if (phase === 'verify' && doc.publicId === Object.keys(secrets)[0]) await insertBehind(); },
    } });
    expect(report).toMatchObject({ outcome: 'incomplete', complete: false, passes: MAX_PASSES });
    expect(report.remaining).toBeGreaterThan(0);
  });

  it('with --limit, rewrites exactly that many records in one pass and reports the rest', async () => {
    const before = await storedValues();
    const report = await rotateSecrets({ ring, apply: true, limit: 1 });
    expect(report).toMatchObject({ outcome: 'incomplete', passes: 1, reencrypted: 1, remaining: 3 });
    const after = await storedValues();
    expect(after.filter((s, i) => s.value !== before[i].value)).toHaveLength(1);
    expect(after.filter((s) => s.value.startsWith(`v2.${ring.currentKeyId}.`))).toHaveLength(1);
  });

  it('never reports a check as complete while a record under an older key exists', async () => {
    expect(await rotateSecrets({ ring, apply: true })).toMatchObject({ outcome: 'completed' });
    const late = await insertBehind();
    const before = await valueOf(late);
    expect(await rotateSecrets({ ring })).toMatchObject({ mode: 'check', outcome: 'incomplete', complete: false, remaining: 1 });
    expect(await valueOf(late)).toBe(before); // a check writes nothing
    expect(before.startsWith(`v2.${old.currentKeyId}.`)).toBe(true);
  });
});

/** The two audit entries of one run. */
async function entriesOf(runId) {
  const found = await AuditLog.find({ target: runId }).sort({ _id: 1 }).lean();
  return found.map((e) => ({ action: e.action, ...e.details }));
}
function failAuditWrites(action) {
  const original = AuditLog.create.bind(AuditLog);
  AuditLog.create = async (doc, ...rest) => {
    if (doc?.action === action) throw new Error('simulated: the audit log cannot be written');
    return original(doc, ...rest);
  };
  return () => { AuditLog.create = original; };
}
const noSecretsIn = (value) => {
  const text = JSON.stringify(value);
  for (const hidden of [K1, K2, ...Object.values(secrets)]) expect(text).not.toContain(hidden);
};

describe('audit trail of rotation runs (fix 4)', () => {
  beforeEach(async () => { await freshSecrets(); await AuditLog.deleteMany({}); });

  it('the shared audit helper says whether the entry was stored', async () => {
    expect(await audit({ action: 'test.entry', actor: { label: 'test' } })).toBe(true);
    const restore = failAuditWrites('test.entry');
    try { expect(await audit({ action: 'test.entry', actor: { label: 'test' } })).toBe(false); } finally { restore(); }
  });

  it('completed: a started and a finished entry with the same run id', async () => {
    const report = await rotateSecrets({ ring, apply: true });
    expect(report).toMatchObject({ outcome: 'completed', auditStored: true });
    const entries = await entriesOf(report.runId);
    expect(entries).toEqual([
      expect.objectContaining({ action: 'encryption.rotation_started', runId: report.runId, target: 'current', limit: null }),
      expect.objectContaining({ action: 'encryption.rotation_finished', runId: report.runId, outcome: 'completed', passes: 1, reencrypted: 4, remaining: 0, failed: 0 }),
    ]);
    noSecretsIn([report, entries]);
  });

  it('incomplete: --limit leaves work, which the finished entry records', async () => {
    const report = await rotateSecrets({ ring, apply: true, limit: 2 });
    expect((await entriesOf(report.runId)).at(-1)).toMatchObject({ outcome: 'incomplete', reencrypted: 2, remaining: 2 });
  });

  it('failed: an unreadable secret is named in the finished entry by id only', async () => {
    const target = Object.keys(secrets).find((id) => id.startsWith('cred_'));
    await damage(target);
    const report = await rotateSecrets({ ring, apply: true });
    expect((await entriesOf(report.runId)).at(-1)).toMatchObject({ outcome: 'failed', failed: 1, failedIds: [target] });
  });

  it('stopped: the record in hand is finished, everything else stays untouched', async () => {
    const before = await storedValues();
    let visited = 0;
    const report = await rotateSecrets({ ring, apply: true, shouldStop: () => visited >= 1, hooks: { afterRecord: () => { visited += 1; } } });
    expect(report).toMatchObject({ outcome: 'stopped', complete: false, remaining: null });
    expect((await entriesOf(report.runId)).at(-1)).toMatchObject({ outcome: 'stopped', reencrypted: 1 });
    const after = await storedValues();
    expect(after.filter((s, i) => s.value !== before[i].value)).toHaveLength(1);
    for (const { id, value } of after) expect(ring.decrypt(value, id)).toBe(secrets[id]); // every value stays readable
  });

  it('interrupted: a database error ends the run, with only its name and code in the audit log', async () => {
    const original = ApiCredential.updateOne.bind(ApiCredential);
    let writes = 0;
    ApiCredential.updateOne = async (...args) => {
      writes += 1;
      if (writes === 2) throw Object.assign(new Error('connection lost to mongodb://admin:s3cr3tpass@db.internal:27017'), { name: 'MongoNetworkError', code: 'ECONNRESET' });
      return original(...args);
    };
    let report;
    try { report = await rotateSecrets({ ring, apply: true }); } finally { ApiCredential.updateOne = original; }
    expect(report).toMatchObject({ outcome: 'interrupted', remaining: null, error: { name: 'MongoNetworkError', code: 'ECONNRESET' } });
    expect(report.error.message).toContain('mongodb://***@db.internal');
    const finished = (await entriesOf(report.runId)).at(-1);
    expect(finished).toMatchObject({ outcome: 'interrupted', reencrypted: 1, error: { name: 'MongoNetworkError', code: 'ECONNRESET' } });
    expect(JSON.stringify([report, finished])).not.toContain('s3cr3tpass');
    expect(JSON.stringify(finished)).not.toContain('connection lost');
    for (const { id, value } of await storedValues()) expect(ring.decrypt(value, id)).toBe(secrets[id]);
    expect(await rotateSecrets({ ring, apply: true })).toMatchObject({ outcome: 'completed', reencrypted: 3 }); // a re-run continues
  });

  it('not started: if the started entry cannot be stored, nothing is changed', async () => {
    const before = await storedValues();
    const restore = failAuditWrites('encryption.rotation_started');
    let report;
    try { report = await rotateSecrets({ ring, apply: true }); } finally { restore(); }
    expect(report).toMatchObject({ outcome: 'not_started', complete: false, reencrypted: 0, auditStored: false });
    expect(await storedValues()).toEqual(before);
    expect(await AuditLog.countDocuments({})).toBe(0);
  });

  it('a finished entry that cannot be stored does not turn a completed rotation into a failed one', async () => {
    const restore = failAuditWrites('encryption.rotation_finished');
    let report;
    try { report = await rotateSecrets({ ring, apply: true }); } finally { restore(); }
    expect(report).toMatchObject({ outcome: 'completed', complete: true, auditStored: false });
    for (const { id, value } of await storedValues()) {
      expect(value.startsWith(`v2.${ring.currentKeyId}.`)).toBe(true);
      expect(ring.decrypt(value, id)).toBe(secrets[id]);
    }
    expect(await entriesOf(report.runId)).toEqual([expect.objectContaining({ action: 'encryption.rotation_started' })]);
  });

  it('the same for an incomplete run: the outcome stays incomplete', async () => {
    const restore = failAuditWrites('encryption.rotation_finished');
    let report;
    try { report = await rotateSecrets({ ring, apply: true, limit: 1 }); } finally { restore(); }
    expect(report).toMatchObject({ outcome: 'incomplete', auditStored: false, remaining: 3 });
  });

  it('a check writes no audit entries', async () => {
    await rotateSecrets({ ring });
    expect(await AuditLog.countDocuments({})).toBe(0);
  });
});

describe('start-up warnings in the worker (fix 6)', () => {
  beforeEach(freshSecrets);

  const startWorker = (keys) => new Promise((resolve) => {
    // development, not test: the test logger is silent, and the output is checked.
    const child = spawn(process.execPath, ['apps/api/src/worker.js'], {
      env: { PATH: process.env.PATH, NODE_ENV: 'development', LOG_LEVEL: 'info', MONGODB_URI: api.dbUri.toString(), JWT_SECRET: process.env.JWT_SECRET, ...keys },
    });
    let output = '';
    child.stdout.on('data', (c) => { output += c; });
    child.stderr.on('data', (c) => { output += c; });
    const deadline = setTimeout(() => child.kill(), 12_000);
    const check = setInterval(() => {
      if (/UNDO worker is running/.test(output) && (/stored secret/.test(output) || Date.now() - startedAt > 4000)) child.kill();
    }, 100);
    const startedAt = Date.now();
    child.on('close', () => { clearTimeout(deadline); clearInterval(check); resolve(output); });
  });

  it('warns when the worker does not have the key its secrets need, without showing it', async () => {
    const output = await startWorker({ ENCRYPTION_KEY: K2 }); // the secrets are under K1
    expect(output).toMatch(/Worker: 4 stored secret\(s\) need an encryption key that is not configured/);
    for (const hidden of [K1, K2, ...Object.values(secrets)]) expect(output).not.toContain(hidden);
  });

  it('warns about secrets still under a previous key', async () => {
    const output = await startWorker({ ENCRYPTION_KEY: K2, ENCRYPTION_PREVIOUS_KEYS: K1 });
    expect(output).toMatch(/Worker: 4 stored secret\(s\) still use a previous key/);
  });

  it('says nothing when every secret uses its current key', async () => {
    const output = await startWorker({ ENCRYPTION_KEY: K1 });
    expect(output).toMatch(/UNDO worker is running/);
    expect(output).not.toMatch(/stored secret/);
  });
});
