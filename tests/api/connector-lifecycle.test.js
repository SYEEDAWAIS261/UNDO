// M1 Batch B: connector health (heartbeat, derived states), the key cap and rotation rules, request
// and registration hardening, and audit entries written in their own transactions. Races are driven
// through the barriers of apps/api/src/utils/test-hooks.js, and every race test also asserts that
// the intended interleaving really happened.
import { readFileSync } from 'node:fs';
import request from 'supertest';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import {
  ApiCredential, AuditLog, ConnectorInstance, ConnectorResource, Nonce, Plan, Project, User,
} from '../../apps/api/src/models/index.js';
import { createApp } from '../../apps/api/src/app.js';
import { testHooks } from '../../apps/api/src/utils/test-hooks.js';
import * as connectors from '../../apps/api/src/services/connector.service.js';
import { nonceExpiry } from '../../apps/api/src/services/signature.service.js';
import { REGISTRATION_LIMITS } from '../../apps/api/src/middleware/limits.js';
import { createAccount, createProject, shared, startApi } from './harness.js';
import {
  createKey, manifestA, manifestB, newInstanceKey, nonce, register, self, steppedUp, v1, v2, v2Key,
} from './protocol-v2.js';

let api;
let owner;
beforeAll(async () => {
  api = await startApi();
  owner = await steppedUp(await createAccount(api));
});
afterAll(() => api.stop());

const openBarriers = [];
afterEach(() => {
  for (const name of Object.keys(testHooks)) testHooks[name] = null;
  while (openBarriers.length) openBarriers.pop().release();
});

const code = (res) => res.body?.error?.code;
const fresh = () => createProject(owner, { name: `Shop ${nonce().slice(0, 6)}` });
const projectDoc = (id) => Project.findOne({ publicId: id });
const instanceOf = (id) => ConnectorInstance.findOne({ publicId: id }).lean();
const keyDoc = (id) => ApiCredential.findOne({ publicId: id }).lean();

/** A one-shot barrier: the first call waits until release(); later calls pass straight through. */
function barrier() {
  let release; let reached;
  const released = new Promise((r) => { release = r; });
  const arrived = new Promise((r) => { reached = r; });
  let used = false;
  const seen = [];
  openBarriers.push({ release });
  return {
    seen, arrived, release,
    fn: async (context) => { seen.push(context); if (used) return; used = true; reached(context); await released; },
  };
}
/** A gate: every call waits until open(); `count()` says how many are waiting. */
function gate() {
  let open; let waiting = 0;
  const opened = new Promise((r) => { open = r; });
  openBarriers.push({ release: () => open() });
  return { open: () => open(), count: () => waiting, fn: async () => { waiting += 1; await opened; } };
}
const start = (req) => new Promise((resolve, reject) => { req.end((err, res) => (err && !res ? reject(err) : resolve(res))); });
const stillPending = (promise, ms) => Promise.race([promise.then(() => 'settled', () => 'settled'), new Promise((r) => { setTimeout(() => r('pending'), ms); })]);
const until = async (check, ms = 5000) => {
  const end = Date.now() + ms;
  while (!(await check())) { if (Date.now() > end) throw new Error('condition not met'); await new Promise((r) => { setTimeout(r, 10); }); }
};

const heartbeatPath = (instanceId) => `/api/v2/connectors/${instanceId}/heartbeat`;
const heartbeat = (key, instanceId, body, options = {}) => v2(api, key, { path: heartbeatPath(options.pathId ?? instanceId), instance: instanceId, body, ...options });
const beat = (digest, extra = {}) => ({ manifestDigest: digest, status: 'ok', ...extra });

async function registered(project = null) {
  const p = project || await fresh();
  const key = await v2Key(owner, p.id);
  const ik = newInstanceKey();
  const reg = (await register(api, key, ik, manifestA()).expect(200)).body.data;
  return { p, key, ik, reg };
}
const listed = async (p, query = '') => (await owner.get(`/projects/${p.id}/connectors${query}`).expect(200)).body.data;
const listedOne = async (p, id) => (await listed(p)).instances.find((i) => i.id === id);

describe('heartbeat', () => {
  it('uses a byte-for-byte copy of docs/protocol/v2/schemas/heartbeat.schema.json', () => {
    const approved = readFileSync(new URL('../../docs/protocol/v2/schemas/heartbeat.schema.json', import.meta.url));
    const served = readFileSync(new URL('../../apps/api/src/protocol/heartbeat.schema.json', import.meta.url));
    expect(served.equals(approved)).toBe(true);
  });

  it('records codes, counts and times, and the instance becomes healthy', async () => {
    const { p, key, reg } = await registered();
    expect((await listedOne(p, reg.instanceId)).health).toBe('unknown'); // D-B4: no heartbeat yet
    const body = beat(reg.manifestDigest, { queue: { pendingEvents: 3, oldestPendingSeconds: 12 }, lastEventAt: '2027-01-02T10:00:00Z', errors: { TIMEOUT: 2, INVALID_RECORD: 1 }, codes: ['SNAPSHOT_RUNNING'] });
    const res = await heartbeat(key, reg.instanceId, body).expect(200);
    expect(res.body.data).toEqual({
      instanceId: reg.instanceId, recorded: true, health: 'healthy', manifestDigest: reg.manifestDigest, policyRevision: 1, heartbeatSeconds: 60,
    });
    const doc = await instanceOf(reg.instanceId);
    expect(doc.heartbeats).toBe(1);
    expect(doc.heartbeat).toEqual({
      at: expect.any(Date), credential: (await keyDoc(key.id))._id, manifestDigest: reg.manifestDigest, status: 'ok', pendingEvents: 3, oldestPendingSeconds: 12,
      lastEventAt: new Date('2027-01-02T10:00:00Z'), errorCounts: [{ code: 'INVALID_RECORD', count: 1 }, { code: 'TIMEOUT', count: 2 }], codes: ['SNAPSHOT_RUNNING'],
    });
    const shown = await listedOne(p, reg.instanceId);
    expect(shown).toMatchObject({ health: 'healthy', heartbeats: 1, heartbeat: { status: 'ok', pendingEvents: 3, errors: [{ code: 'INVALID_RECORD', count: 1 }, { code: 'TIMEOUT', count: 2 }], codes: ['SNAPSHOT_RUNNING'] } });
    expect(new Date(shown.lastSeenAt).getTime()).toBe(doc.heartbeat.at.getTime());
  });

  it('degraded, drifted and, after a new registration, healthy again', async () => {
    const { p, key, ik, reg } = await registered();
    expect((await heartbeat(key, reg.instanceId, beat(reg.manifestDigest, { status: 'degraded' })).expect(200)).body.data.health).toBe('degraded');
    const other = `sha256:${'0'.repeat(64)}`;
    const drifted = (await heartbeat(key, reg.instanceId, beat(other)).expect(200)).body.data;
    expect(drifted).toMatchObject({ health: 'drifted', manifestDigest: reg.manifestDigest });
    // A new registration with another manifest: the heartbeat before it is not compared with it.
    const changed = manifestA();
    changed.connector.version = '9.9.9';
    const again = (await register(api, key, ik, changed).expect(200)).body.data;
    expect(again.manifestDigest).not.toBe(reg.manifestDigest);
    expect((await listedOne(p, reg.instanceId)).health).toBe('healthy');
    expect((await heartbeat(key, reg.instanceId, beat(reg.manifestDigest)).expect(200)).body.data.health).toBe('drifted');
    expect((await heartbeat(key, reg.instanceId, beat(again.manifestDigest)).expect(200)).body.data.health).toBe('healthy');
  });

  it('refuses a path that is not the signed instance, unknown, foreign and unheld instances, and other forms', async () => {
    const { p, key, reg } = await registered();
    const second = await registered(p);
    // The path names the other instance; the signed header names this one.
    const wrongPath = await heartbeat(key, reg.instanceId, beat(reg.manifestDigest), { pathId: second.reg.instanceId });
    expect([wrongPath.status, code(wrongPath)]).toEqual([403, 'INSTANCE_MISMATCH']);
    // A key that does not hold the instance, in the header and path alike.
    const notHeld = await heartbeat(key, second.reg.instanceId, beat(second.reg.manifestDigest));
    expect([notHeld.status, code(notHeld)]).toEqual([403, 'INSTANCE_MISMATCH']);
    const unknown = await heartbeat(key, 'cin_zzzzzzzzzzzzzzzzzzzzzzzz', beat(reg.manifestDigest));
    expect([unknown.status, code(unknown)]).toEqual([404, 'INSTANCE_UNKNOWN']);
    const foreign = await registered();
    const otherProject = await heartbeat(key, foreign.reg.instanceId, beat(foreign.reg.manifestDigest));
    expect([otherProject.status, code(otherProject)]).toEqual([404, 'INSTANCE_UNKNOWN']);
    const registerForm = await v2(api, key, { path: heartbeatPath(reg.instanceId), instance: `register:${newInstanceKey()}`, body: beat(reg.manifestDigest) });
    expect([registerForm.status, code(registerForm)]).toEqual([400, 'INSTANCE_FORM_INVALID']);
    const legacy = await createKey(owner, p.id, {});
    const legacyRes = await heartbeat(legacy, reg.instanceId, beat(reg.manifestDigest));
    expect([legacyRes.status, code(legacyRes)]).toEqual([403, 'CREDENTIAL_MODE_NOT_ALLOWED']);
    const badSignature = await heartbeat(key, reg.instanceId, beat(reg.manifestDigest), { secret: 'undo_sk_wrong' });
    expect([badSignature.status, code(badSignature)]).toEqual([401, 'INVALID_SIGNATURE']);
    expect((await instanceOf(reg.instanceId)).heartbeats).toBe(0);
    expect((await instanceOf(second.reg.instanceId)).heartbeats).toBe(0);
  });

  it('is replay-safe and v1 signatures are refused', async () => {
    const { key, reg } = await registered();
    const n = nonce();
    await heartbeat(key, reg.instanceId, beat(reg.manifestDigest), { useNonce: n }).expect(200);
    const replay = await heartbeat(key, reg.instanceId, beat(reg.manifestDigest), { useNonce: n });
    expect([replay.status, code(replay)]).toEqual([401, 'REPLAY_DETECTED']);
    const v1Signed = await v1(api, key, { method: 'POST', path: heartbeatPath(reg.instanceId), body: beat(reg.manifestDigest) });
    expect(v1Signed.status).toBe(401);
    expect((await instanceOf(reg.instanceId)).heartbeats).toBe(1);
  });

  it('validates strictly and stores nothing from a refused body', async () => {
    const { key, reg } = await registered();
    const cases = [
      [{ status: 'ok' }, '', 'required'],
      [beat('sha256:short'), '/manifestDigest', 'pattern'],
      [beat(reg.manifestDigest, { status: 'fine' }), '/status', 'enum'],
      [beat(reg.manifestDigest, { message: 'disk almost full' }), '/message', 'additionalProperties'],
      [beat(reg.manifestDigest, { errors: { 'disk full': 1 } }), '/errors/disk full', 'propertyNames'],
      [beat(reg.manifestDigest, { errors: { TIMEOUT: -1 } }), '/errors/TIMEOUT', 'minimum'],
      [beat(reg.manifestDigest, { codes: ['lowercase'] }), '/codes/0', 'pattern'],
      [beat(reg.manifestDigest, { codes: ['A1', 'A1'] }), '/codes/1', 'uniqueItems'],
      [beat(reg.manifestDigest, { lastEventAt: 'yesterday' }), '/lastEventAt', 'format'],
      [beat(reg.manifestDigest, { lastEventAt: '2027-02-30T10:00:00Z' }), '/lastEventAt', 'format'],
      [beat(reg.manifestDigest, { queue: { pendingEvents: 1.5 } }), '/queue/pendingEvents', 'type'],
      [beat(reg.manifestDigest, { queue: { note: 1 } }), '/queue/note', 'additionalProperties'],
    ];
    for (const [body, pointer, problem] of cases) {
      const res = await heartbeat(key, reg.instanceId, body);
      expect([res.status, code(res), res.body.error.details], JSON.stringify(body)).toEqual([400, 'VALIDATION_ERROR', [{ pointer, problem }]]);
      // Never the refused value, in any part of the answer.
      expect(JSON.stringify(res.body)).not.toContain('disk almost full');
    }
    // Strict JSON comes first (J1–J6).
    const duplicate = await heartbeat(key, reg.instanceId, `{"manifestDigest":"${reg.manifestDigest}","status":"ok","status":"ok"}`);
    expect([duplicate.status, code(duplicate)]).toEqual([400, 'DUPLICATE_KEY']);
    const doc = await instanceOf(reg.instanceId);
    expect(doc.heartbeats).toBe(0);
    expect(doc.heartbeat).toBeUndefined();
  });

  it('a heartbeat is never stored over a later one', async () => {
    const { key, reg } = await registered();
    const later = new Date(Date.now() + 60_000);
    await ConnectorInstance.collection.updateOne({ publicId: reg.instanceId }, { $set: { heartbeat: { at: later, manifestDigest: reg.manifestDigest, status: 'degraded' } } });
    const res = (await heartbeat(key, reg.instanceId, beat(reg.manifestDigest)).expect(200)).body.data;
    expect(res.recorded).toBe(false);
    expect((await instanceOf(reg.instanceId)).heartbeat).toMatchObject({ at: later, status: 'degraded' });
  });

  it('no_credential when no usable key holds the instance, revoked when the instance is', async () => {
    const { p, key, reg } = await registered();
    await heartbeat(key, reg.instanceId, beat(reg.manifestDigest)).expect(200);
    await ApiCredential.collection.updateOne({ publicId: key.id }, { $set: { expiresAt: new Date(Date.now() - 1000) } });
    expect((await listedOne(p, reg.instanceId)).health).toBe('no_credential');
    await ApiCredential.collection.updateOne({ publicId: key.id }, { $unset: { expiresAt: '' } });
    expect((await listedOne(p, reg.instanceId)).health).toBe('healthy');
    await owner.post(`/projects/${p.id}/connectors/${reg.instanceId}/revoke`).expect(200);
    expect((await listedOne(p, reg.instanceId)).health).toBe('revoked');
  });
});

describe('health derivation (deterministic)', () => {
  const at = new Date('2027-01-02T10:00:00.000Z');
  const base = {
    status: 'active', manifestDigest: 'sha256:a', lastRegisteredAt: new Date(at.getTime() - 1000),
    heartbeat: { at, credential: 'key-1', manifestDigest: 'sha256:a', status: 'ok' },
  };
  const health = (instance, now, heartbeatSeconds = 60, hasCredential = true) => connectors.instanceHealth(instance, { now, heartbeatSeconds, holders: hasCredential ? ['key-1'] : [] });

  it('stale only after more than three intervals, for any interval', () => {
    for (const seconds of [10, 60, 3600]) {
      const limit = at.getTime() + 3 * seconds * 1000;
      expect(health(base, at.getTime(), seconds)).toBe('healthy');
      expect(health(base, limit - 1, seconds)).toBe('healthy');
      expect(health(base, limit, seconds)).toBe('healthy'); // exactly three intervals: not yet
      expect(health(base, limit + 1, seconds)).toBe('stale');
    }
  });

  it('the first state that applies wins, in a fixed order', () => {
    const now = at.getTime() + 1000;
    const late = at.getTime() + 181_000;
    expect(health({ ...base, status: 'revoked' }, late, 60, false)).toBe('revoked');
    expect(health(base, late, 60, false)).toBe('no_credential');
    expect(health({ ...base, heartbeat: undefined }, late)).toBe('unknown');
    const driftedDegraded = { ...base, heartbeat: { ...base.heartbeat, manifestDigest: 'sha256:b', status: 'degraded' } };
    expect(health(driftedDegraded, late)).toBe('stale');
    expect(health(driftedDegraded, now)).toBe('drifted');
    expect(health({ ...base, heartbeat: { ...base.heartbeat, status: 'degraded' } }, now)).toBe('degraded');
    expect(health(base, now)).toBe('healthy');
    // A heartbeat sent before the last registration is not compared with its digest.
    expect(health({ ...driftedDegraded, lastRegisteredAt: new Date(at.getTime() + 1) }, now)).toBe('degraded');
    // A heartbeat counts only from a key that holds the instance now: another key's, or one with no
    // sender, is as if there were none.
    expect(connectors.instanceHealth(base, { now, heartbeatSeconds: 60, holders: ['key-2'] })).toBe('unknown');
    expect(connectors.instanceHealth(base, { now, heartbeatSeconds: 60, holders: ['key-2', 'key-1'] })).toBe('healthy');
    expect(health({ ...base, heartbeat: { ...base.heartbeat, credential: undefined } }, now)).toBe('unknown');
    expect(connectors.instanceHealth({ ...base, status: 'revoked' }, { now, heartbeatSeconds: 60, holders: ['key-1'] })).toBe('revoked');
    expect(connectors.HEALTH_STATES).toEqual(['healthy', 'degraded', 'stale', 'drifted', 'no_credential', 'revoked', 'unknown']);
  });

  it('the list uses the project heartbeat interval and counts every state', async () => {
    const p = await fresh();
    const a = await registered(p);
    const b = await registered(p);
    const c = await registered(p);
    await heartbeat(a.key, a.reg.instanceId, beat(a.reg.manifestDigest)).expect(200);
    await heartbeat(b.key, b.reg.instanceId, beat(b.reg.manifestDigest)).expect(200);
    // b's last heartbeat 31 s ago: stale with a 10 s interval, healthy with 60 s.
    await ConnectorInstance.collection.updateOne({ publicId: b.reg.instanceId }, { $set: { 'heartbeat.at': new Date(Date.now() - 31_000) } });
    expect((await listed(p)).health).toMatchObject({ healthy: 2, unknown: 1, stale: 0 });
    await owner.patch(`/projects/${p.id}/connector-policy`, { heartbeatSeconds: 10 }).expect(200);
    const view = await listed(p);
    expect(view.health).toEqual({ healthy: 1, degraded: 0, stale: 1, drifted: 0, no_credential: 0, revoked: 0, unknown: 1 });
    expect(view.instances.find((i) => i.id === b.reg.instanceId).health).toBe('stale');
    expect(view.instances.find((i) => i.id === c.reg.instanceId).health).toBe('unknown');
  });
});

describe('a heartbeat never outlives the key that sent it (L-3)', () => {
  const healthOf = async (p, id) => (await listedOne(p, id)).health;
  const newHolder = (p, id) => v2Key(owner, p.id, { bindTo: id });

  it('instance revoked, restored and tied to a new key: no heartbeat until the new key sends one', async () => {
    const { p, key, reg } = await registered();
    await heartbeat(key, reg.instanceId, beat(reg.manifestDigest)).expect(200);
    expect(await healthOf(p, reg.instanceId)).toBe('healthy');
    await owner.post(`/projects/${p.id}/connectors/${reg.instanceId}/revoke`).expect(200);
    expect((await instanceOf(reg.instanceId)).heartbeat).toBeUndefined(); // cleared by the revocation
    await owner.post(`/projects/${p.id}/connectors/${reg.instanceId}/restore`).expect(200);
    const next = await newHolder(p, reg.instanceId);
    expect(await healthOf(p, reg.instanceId)).toBe('unknown');
    expect((await heartbeat(next, reg.instanceId, beat(reg.manifestDigest)).expect(200)).body.data.health).toBe('healthy');
    expect(await healthOf(p, reg.instanceId)).toBe('healthy');
  });

  it('key revoked, then a new key tied to the instance: it does not inherit the old heartbeat', async () => {
    const { p, key, reg } = await registered();
    await heartbeat(key, reg.instanceId, beat(reg.manifestDigest)).expect(200);
    await owner.delete(`/projects/${p.id}/credentials/${key.id}`).expect(200);
    expect(await healthOf(p, reg.instanceId)).toBe('no_credential');
    await newHolder(p, reg.instanceId);
    expect(await healthOf(p, reg.instanceId)).toBe('unknown');
    const view = await listed(p);
    expect(view.health).toMatchObject({ unknown: 1, healthy: 0 });
  });

  it('key expired, then a new key tied to the instance: the same', async () => {
    const { p, key, reg } = await registered();
    await heartbeat(key, reg.instanceId, beat(reg.manifestDigest)).expect(200);
    await ApiCredential.collection.updateOne({ publicId: key.id }, { $set: { expiresAt: new Date(Date.now() - 1000) } });
    await newHolder(p, reg.instanceId);
    expect(await healthOf(p, reg.instanceId)).toBe('unknown');
  });

  it('rotation: the old key\'s heartbeat counts while it still works, and never once it stopped', async () => {
    const { p, key, reg } = await registered();
    await heartbeat(key, reg.instanceId, beat(reg.manifestDigest)).expect(200);
    const graced = (await owner.post(`/projects/${p.id}/credentials/rotate`, { credentialId: key.id, graceMinutes: 60 }).expect(201)).body.data.credential;
    expect(await healthOf(p, reg.instanceId)).toBe('healthy'); // the old key still works and holds it
    await heartbeat(graced, reg.instanceId, beat(reg.manifestDigest)).expect(200);
    const immediate = (await owner.post(`/projects/${p.id}/credentials/rotate`, { credentialId: graced.id, graceMinutes: 0 }).expect(201)).body.data.credential;
    expect(await healthOf(p, reg.instanceId)).toBe('unknown'); // graced stopped at once; its heartbeat no longer counts
    await heartbeat(immediate, reg.instanceId, beat(reg.manifestDigest)).expect(200);
    expect(await healthOf(p, reg.instanceId)).toBe('healthy');
  });

  it('the accepted race: a heartbeat recorded by a key revoked meanwhile never counts', async () => {
    const { p, key, reg } = await registered();
    const b = barrier();
    testHooks.heartbeatAfterKeyCheck = b.fn; // the key passed its check; it is revoked before the write
    const pending = start(heartbeat(key, reg.instanceId, beat(reg.manifestDigest)));
    await b.arrived;
    await owner.delete(`/projects/${p.id}/credentials/${key.id}`).expect(200);
    b.release();
    const res = await pending;
    expect(res.status).toBe(200);
    expect(res.body.data).toMatchObject({ recorded: true, health: 'no_credential' });
    expect(await healthOf(p, reg.instanceId)).toBe('no_credential');
    await newHolder(p, reg.instanceId);
    expect(await healthOf(p, reg.instanceId)).toBe('unknown'); // not healthy from the revoked key's heartbeat
    const next = await heartbeat(key, reg.instanceId, beat(reg.manifestDigest));
    expect([next.status, code(next)]).toEqual([401, 'CREDENTIAL_REVOKED']);
  });

  it('a heartbeat that no longer counts is not shown; a current one is', async () => {
    const { p, key, reg } = await registered();
    await heartbeat(key, reg.instanceId, beat(reg.manifestDigest, { status: 'degraded', errors: { TIMEOUT: 3 }, queue: { pendingEvents: 7 } })).expect(200);
    const current = await listedOne(p, reg.instanceId);
    expect(current).toMatchObject({ health: 'degraded', heartbeats: 1, heartbeat: { status: 'degraded', pendingEvents: 7, errors: [{ code: 'TIMEOUT', count: 3 }] } });
    expect(new Date(current.lastSeenAt).getTime()).toBe((await instanceOf(reg.instanceId)).heartbeat.at.getTime());
    await owner.delete(`/projects/${p.id}/credentials/${key.id}`).expect(200);
    await v2Key(owner, p.id, { bindTo: reg.instanceId });
    const stale = await listedOne(p, reg.instanceId);
    expect(stale).toMatchObject({ health: 'unknown', heartbeat: null });
    expect(JSON.stringify(stale)).not.toContain('TIMEOUT');
    // Last seen falls back to the registration: the old heartbeat is no sign of life any more.
    expect(new Date(stale.lastSeenAt).getTime()).toBe(new Date(stale.lastRegisteredAt).getTime());
    // Health counts agree with what is shown.
    expect((await listed(p)).health).toMatchObject({ unknown: 1, degraded: 0 });
  });

  it('the stored heartbeat holds the sender only as an internal reference, never shown', async () => {
    const { p, key, reg } = await registered();
    await heartbeat(key, reg.instanceId, beat(reg.manifestDigest)).expect(200);
    const doc = await instanceOf(reg.instanceId);
    expect(String(doc.heartbeat.credential)).toBe(String((await keyDoc(key.id))._id));
    const shown = await listedOne(p, reg.instanceId);
    expect(Object.keys(shown.heartbeat).sort()).toEqual(['at', 'codes', 'errors', 'lastEventAt', 'manifestDigest', 'oldestPendingSeconds', 'pendingEvents', 'status']);
    expect(JSON.stringify(shown)).not.toContain(String(doc.heartbeat.credential));
  });
});

describe('heartbeat races (deterministic)', () => {
  it('a revocation that commits between the key check and the write: the write matches nothing', async () => {
    const { p, key, reg } = await registered();
    const b = barrier();
    testHooks.heartbeatAfterKeyCheck = b.fn; // the key still held the instance when it was checked
    const pending = start(heartbeat(key, reg.instanceId, beat(reg.manifestDigest)));
    await b.arrived;
    await owner.post(`/projects/${p.id}/connectors/${reg.instanceId}/revoke`).expect(200);
    b.release();
    const res = await pending;
    expect([res.status, code(res)]).toEqual([403, 'INSTANCE_REVOKED']);
    const doc = await instanceOf(reg.instanceId);
    expect([doc.status, doc.heartbeats, doc.heartbeat]).toEqual(['revoked', 0, undefined]);
  });

  it('a key revoked while its heartbeat is held: the heartbeat is refused and writes nothing', async () => {
    const { p, key, reg } = await registered();
    const b = barrier();
    testHooks.heartbeatBeforeWrite = b.fn;
    const pending = start(heartbeat(key, reg.instanceId, beat(reg.manifestDigest)));
    await b.arrived;
    await owner.delete(`/projects/${p.id}/credentials/${key.id}`).expect(200);
    b.release();
    const res = await pending;
    expect([res.status, code(res)]).toEqual([403, 'INSTANCE_MISMATCH']);
    expect((await instanceOf(reg.instanceId)).heartbeats).toBe(0);
  });

  it('a heartbeat authenticated before a revocation and released after the restore writes nothing', async () => {
    const { p, key, reg } = await registered();
    const b = barrier();
    testHooks.heartbeatBeforeWrite = b.fn;
    const pending = start(heartbeat(key, reg.instanceId, beat(reg.manifestDigest)));
    await b.arrived;
    await owner.post(`/projects/${p.id}/connectors/${reg.instanceId}/revoke`).expect(200);
    await owner.post(`/projects/${p.id}/connectors/${reg.instanceId}/restore`).expect(200);
    b.release();
    const res = await pending;
    // The revocation took the instance from the key; after the restore no key holds it.
    expect([res.status, code(res)]).toEqual([403, 'INSTANCE_MISMATCH']);
    const doc = await instanceOf(reg.instanceId);
    expect([doc.status, doc.heartbeats, doc.heartbeat]).toEqual(['active', 0, undefined]);
  });

  it('a heartbeat that commits inside a re-registration: the registration retries, both are kept', async () => {
    const { key, ik, reg } = await registered();
    const changed = manifestA();
    changed.connector.version = '3.0.0';
    const b = barrier();
    testHooks.registrationAfterPolicyRead = b.fn;
    const pending = start(register(api, key, ik, changed));
    await b.arrived;
    const hb = (await heartbeat(key, reg.instanceId, beat(reg.manifestDigest)).expect(200)).body.data;
    expect(hb.recorded).toBe(true);
    b.release();
    const res = await pending;
    expect(res.status).toBe(200);
    expect(b.seen).toHaveLength(2); // the registration's instance write conflicted with the heartbeat
    const doc = await instanceOf(reg.instanceId);
    expect([doc.connectorVersion, doc.manifestDigest, doc.registrations, doc.heartbeats]).toEqual(['3.0.0', res.body.data.manifestDigest, 2, 1]);
  });

  it('a heartbeat held while a re-registration commits: both are kept and the instance stays healthy', async () => {
    const { p, key, ik, reg } = await registered();
    const b = barrier();
    testHooks.heartbeatBeforeWrite = b.fn;
    const pending = start(heartbeat(key, reg.instanceId, beat(reg.manifestDigest)));
    await b.arrived;
    await register(api, key, ik, manifestA()).expect(200);
    b.release();
    expect((await pending).status).toBe(200);
    const doc = await instanceOf(reg.instanceId);
    expect([doc.registrations, doc.heartbeats, doc.status]).toEqual([2, 1, 'active']);
    expect((await listedOne(p, reg.instanceId)).health).toBe('healthy');
  });
});

describe('installations list', () => {
  it('pages newest first, with totals, key counts by mode and no key ids', async () => {
    const p = await fresh();
    const made = [];
    for (let n = 0; n < 3; n += 1) made.push((await registered(p)).reg.instanceId);
    const first = await listed(p, '?limit=2');
    expect([first.page, first.limit, first.total]).toEqual([1, 2, 3]);
    expect(first.instances.map((i) => i.id)).toEqual([made[2], made[1]]);
    const second = await listed(p, '?limit=2&page=2');
    expect(second.instances.map((i) => i.id)).toEqual([made[0]]);
    expect(first.instances[0].heldBy).toEqual({ single_instance: 1, multi_instance: 0 });
    const keys = await ApiCredential.find({ project: (await projectDoc(p.id))._id }).lean();
    for (const k of keys) expect(JSON.stringify(first)).not.toContain(k.publicId);
    expect((await owner.get(`/projects/${p.id}/connectors?limit=101`)).status).toBe(400);
  });
});

describe('key cap (D-B3)', () => {
  const makeKeys = async (p, n) => { for (let i = 0; i < n; i += 1) await createKey(owner, p.id, { name: `k${i}` }); };
  const usable = async (p) => ApiCredential.countDocuments({ project: (await projectDoc(p.id))._id, status: 'active', $or: [{ expiresAt: null }, { expiresAt: { $gt: new Date() } }] });

  it('counts active, unexpired keys only', async () => {
    const p = await fresh(); // comes with its first key
    await makeKeys(p, 9);
    const refused = await owner.post(`/projects/${p.id}/credentials`, { name: 'eleventh' });
    expect([refused.status, code(refused)]).toEqual([409, 'TOO_MANY_KEYS']);
    const one = await ApiCredential.findOne({ project: (await projectDoc(p.id))._id, name: 'k0' });
    await ApiCredential.collection.updateOne({ _id: one._id }, { $set: { expiresAt: new Date(Date.now() - 1000) } });
    await createKey(owner, p.id, { name: 'after expiry' });
    const two = await ApiCredential.findOne({ project: (await projectDoc(p.id))._id, name: 'k1' });
    await owner.delete(`/projects/${p.id}/credentials/${two.publicId}`).expect(200);
    await v2Key(owner, p.id, { name: 'after revocation' });
    expect(code(await owner.post(`/projects/${p.id}/credentials`, { name: 'x', mode: 'single_instance' }))).toBe('TOO_MANY_KEYS');
    expect(await usable(p)).toBe(10);
  });

  it('two creations racing for the last place: one is made, the other refused (legacy and v2)', async () => {
    for (const mode of ['legacy', 'single_instance']) {
      const p = await fresh();
      await makeKeys(p, 8); // 9 usable
      const b = barrier();
      testHooks.keyCapAfterCount = b.fn;
      const first = start(owner.post(`/projects/${p.id}/credentials`, { name: 'first', mode }));
      expect((await b.arrived).usable).toBe(9);
      const second = start(owner.post(`/projects/${p.id}/credentials`, { name: 'second', mode }));
      expect(await stillPending(second, 1000)).toBe('pending'); // it waits for the first transaction
      b.release();
      const [r1, r2] = [await first, await second];
      expect(r1.status).toBe(201);
      expect([r2.status, code(r2)]).toEqual([409, 'TOO_MANY_KEYS']);
      expect(b.seen).toHaveLength(1); // the second counted only after the first committed, and was refused before the barrier
      expect(await usable(p)).toBe(10);
    }
  });

  it('twenty parallel creations never exceed the cap', async () => {
    const p = await fresh();
    const results = await Promise.all(Array.from({ length: 20 }, (_, n) => owner.post(`/projects/${p.id}/credentials`, { name: `p${n}`, mode: n % 2 ? 'single_instance' : 'legacy' })));
    expect(results.filter((r) => r.status === 201)).toHaveLength(9);
    expect(results.filter((r) => code(r) === 'TOO_MANY_KEYS')).toHaveLength(11);
    expect(await usable(p)).toBe(10);
  });

  it('rotation with a grace period needs room; without one it does not', async () => {
    for (const mode of ['legacy', 'single_instance']) {
      const p = await fresh();
      await makeKeys(p, 8);
      const key = await createKey(owner, p.id, { name: 'rotate me', mode });
      const graced = await owner.post(`/projects/${p.id}/credentials/rotate`, { credentialId: key.id, graceMinutes: 30 });
      expect([graced.status, code(graced)]).toEqual([409, 'TOO_MANY_KEYS']);
      expect((await keyDoc(key.id)).replacedAt).toBeUndefined(); // nothing of the refused rotation was kept
      const now = await owner.post(`/projects/${p.id}/credentials/rotate`, { credentialId: key.id, graceMinutes: 0 });
      expect(now.status).toBe(201);
      expect(await usable(p)).toBe(10);
    }
  });

  it('a project over the limit can still replace a key at once, but not keep both', async () => {
    const p = await fresh();
    await makeKeys(p, 9);
    const extra = await ApiCredential.findOne({ project: (await projectDoc(p.id))._id, name: 'k0' }).lean();
    // An eleventh usable key, as the old non-atomic limit could leave behind.
    const { _id: _unused, ...copy } = extra;
    await ApiCredential.collection.insertOne({ ...copy, publicId: `cred_${nonce().slice(0, 20)}`, publicKey: `undo_pk_${nonce()}`, name: 'over' });
    expect(await usable(p)).toBe(11);
    const key = await createKey(owner, p.id, { name: 'leaked' }).catch(() => null);
    expect(key).toBeNull();
    const leaked = await ApiCredential.findOne({ project: (await projectDoc(p.id))._id, name: 'k1' }).lean();
    expect(code(await owner.post(`/projects/${p.id}/credentials/rotate`, { credentialId: leaked.publicId, graceMinutes: 60 }))).toBe('TOO_MANY_KEYS');
    await owner.post(`/projects/${p.id}/credentials/rotate`, { credentialId: leaked.publicId, graceMinutes: 0 }).expect(201);
    expect(await usable(p)).toBe(11);
  });

  it('a creation racing a graced rotation for the last place: one of them is refused', async () => {
    const p = await fresh();
    await makeKeys(p, 7);
    const key = await v2Key(owner, p.id, { name: 'rotate me' }); // 9 usable
    const b = barrier();
    testHooks.keyCapAfterCount = b.fn;
    const rotation = start(owner.post(`/projects/${p.id}/credentials/rotate`, { credentialId: key.id, graceMinutes: 30 }));
    expect((await b.arrived).usable).toBe(9);
    const creation = start(owner.post(`/projects/${p.id}/credentials`, { name: 'late' }));
    expect(await stillPending(creation, 1000)).toBe('pending');
    b.release();
    expect((await rotation).status).toBe(201);
    expect(code(await creation)).toBe('TOO_MANY_KEYS');
    expect(await usable(p)).toBe(10);
  });
});

describe('rotation (L3, L4)', () => {
  it('an expired key is not replaced, in any mode', async () => {
    const p = await fresh();
    for (const mode of ['legacy', 'single_instance']) {
      const key = await createKey(owner, p.id, { name: `expired ${mode}`, mode });
      await ApiCredential.collection.updateOne({ publicId: key.id }, { $set: { expiresAt: new Date(Date.now() - 1000) } });
      const res = await owner.post(`/projects/${p.id}/credentials/rotate`, { credentialId: key.id, graceMinutes: 0 });
      expect([res.status, code(res)]).toEqual([409, 'CREDENTIAL_EXPIRED']);
      expect(await ApiCredential.exists({ rotatedFrom: key.id })).toBeNull();
    }
  });

  it('the replacement keeps the old key expiry, never a grace end, also after a second legacy rotation', async () => {
    const p = await fresh();
    for (const mode of ['legacy', 'single_instance']) {
      const key = await createKey(owner, p.id, { name: `expiring ${mode}`, mode, expiresInDays: 30 });
      const original = (await keyDoc(key.id)).expiresAt;
      const rotated = (await owner.post(`/projects/${p.id}/credentials/rotate`, { credentialId: key.id, graceMinutes: 60 }).expect(201)).body.data;
      expect((await keyDoc(rotated.credential.id)).expiresAt).toEqual(original);
      const graceEnd = (await keyDoc(key.id)).expiresAt;
      expect(graceEnd.getTime()).toBeLessThan(original.getTime());
      if (mode === 'legacy') {
        // A legacy key in its grace period may be rotated again; its replacement keeps the original expiry.
        const again = (await owner.post(`/projects/${p.id}/credentials/rotate`, { credentialId: key.id, graceMinutes: 0 }).expect(201)).body.data;
        expect((await keyDoc(again.credential.id)).expiresAt).toEqual(original);
      }
    }
    // K never expires. R1 replaces it with a week of grace; R1 is rotated with an hour of grace; then K
    // is rotated again: the new replacement must not inherit R1's grace end.
    const k = await createKey(owner, p.id, { name: 'chain' });
    const r1 = (await owner.post(`/projects/${p.id}/credentials/rotate`, { credentialId: k.id, graceMinutes: 10080 }).expect(201)).body.data.credential;
    await owner.post(`/projects/${p.id}/credentials/rotate`, { credentialId: r1.id, graceMinutes: 60 }).expect(201);
    expect((await keyDoc(r1.id)).expiresAt).toBeInstanceOf(Date);
    const r3 = (await owner.post(`/projects/${p.id}/credentials/rotate`, { credentialId: k.id, graceMinutes: 0 }).expect(201)).body.data.credential;
    expect((await keyDoc(r3.id)).expiresAt ?? null).toBeNull();
    const never = await v2Key(owner, p.id, { name: 'no expiry' });
    const replacement = (await owner.post(`/projects/${p.id}/credentials/rotate`, { credentialId: never.id, graceMinutes: 0 }).expect(201)).body.data;
    expect((await keyDoc(replacement.credential.id)).expiresAt ?? null).toBeNull();
  });

  it('narrowing v1 scopes keeps connector:register, and narrowing v2 scopes keeps the v1 ones', async () => {
    const p = await fresh();
    const key = await v2Key(owner, p.id, { scopes: ['events:write', 'restores:handle'], connectorScopes: ['connector:register', 'snapshots:write'] });
    const a = (await owner.post(`/projects/${p.id}/credentials/rotate`, { credentialId: key.id, scopes: ['events:write'] }).expect(201)).body.data.credential;
    expect(a.scopes.sort()).toEqual(['connector:register', 'events:write', 'snapshots:write']);
    const b = (await owner.post(`/projects/${p.id}/credentials/rotate`, { credentialId: a.id, connectorScopes: ['connector:register'] }).expect(201)).body.data.credential;
    expect(b.scopes.sort()).toEqual(['connector:register', 'events:write']);
    const widened = await owner.post(`/projects/${p.id}/credentials/rotate`, { credentialId: b.id, connectorScopes: ['connector:register', 'snapshots:write'] });
    expect(code(widened)).toBe('SCOPE_WIDENING');
    // The rotated key still registers.
    await register(api, b, newInstanceKey(), manifestA()).expect(200);
    // exactScopes, as the dashboard sends it: the lists are the whole new set, so no v1 scope is kept.
    const onlyV2 = (await owner.post(`/projects/${p.id}/credentials/rotate`, { credentialId: b.id, connectorScopes: ['connector:register'], exactScopes: true }).expect(201)).body.data.credential;
    expect(onlyV2.scopes).toEqual(['connector:register']);
    const none = await owner.post(`/projects/${p.id}/credentials/rotate`, { credentialId: onlyV2.id, exactScopes: true });
    expect([none.status, code(none), none.body.error.details]).toEqual([400, 'VALIDATION_ERROR', [{ location: 'body', field: 'scopes', message: 'Keep at least one permission' }]]);
    expect(await ApiCredential.countDocuments({ rotatedFrom: onlyV2.id })).toBe(0);
    // Empty lists are refused for every key, as before protocol v2.
    expect(code(await owner.post(`/projects/${p.id}/credentials/rotate`, { credentialId: onlyV2.id, scopes: [], connectorScopes: ['connector:register'] }))).toBe('VALIDATION_ERROR');
    // A legacy key answers exactly as before: connectorScopes is a widening, and empty lists are
    // validation errors with the same message.
    const legacy = await createKey(owner, p.id, {});
    expect(code(await owner.post(`/projects/${p.id}/credentials/rotate`, { credentialId: legacy.id, connectorScopes: ['connector:register'] }))).toBe('SCOPE_WIDENING');
    // exactScopes changes nothing for a legacy key: its `scopes` list is always the whole set.
    const exact = (await owner.post(`/projects/${p.id}/credentials/rotate`, { credentialId: legacy.id, scopes: ['events:write'], exactScopes: true }).expect(201)).body.data.credential;
    expect(exact.scopes).toEqual(['events:write']);
  });
});

describe('v1 rotation answers are those of the committed implementation (L-2)', () => {
  // Recorded from c29e02e, before M1 Batch B: status, code, message and every detail, in order.
  const recorded = JSON.parse(readFileSync(new URL('./fixtures/rotate-v1-answers.json', import.meta.url), 'utf8')).answers;
  it('for every empty-list combination, a foreign project and an unknown key', async () => {
    const other = await createAccount(api);
    const p = await fresh();
    const foreign = await createProject(other);
    const key = await createKey(owner, p.id, { name: 'legacy' });
    const cases = {
      invalidScopeEmptyConnector: [p.id, { credentialId: key.id, scopes: ['bogus'], connectorScopes: [] }],
      badGraceEmptyScopes: [p.id, { credentialId: key.id, graceMinutes: -1, scopes: [] }],
      hugeGraceEmptyConnector: [p.id, { credentialId: key.id, graceMinutes: 99999, connectorScopes: [] }],
      longIdEmptyScopes: [p.id, { credentialId: 'x'.repeat(65), scopes: [] }],
      foreignProjectEmptyScopes: [foreign.id, { credentialId: key.id, scopes: [] }],
      emptyScopes: [p.id, { credentialId: key.id, scopes: [] }],
      emptyConnector: [p.id, { credentialId: key.id, connectorScopes: [] }],
      bothEmpty: [p.id, { credentialId: key.id, scopes: [], connectorScopes: [] }],
      unknownEmptyScopes: [p.id, { credentialId: 'cred_nothing', scopes: [] }],
      exactScopesJunk: [p.id, { credentialId: 'cred_nothing', exactScopes: 'x' }],
    };
    expect(Object.keys(cases).sort()).toEqual(Object.keys(recorded).sort());
    for (const [name, [pid, body]] of Object.entries(cases)) {
      const res = await owner.post(`/projects/${pid}/credentials/rotate`, body);
      expect({ status: res.status, code: res.body.error?.code, message: res.body.error?.message, details: res.body.error?.details ?? null }, name).toEqual(recorded[name]);
    }
    expect(await ApiCredential.exists({ rotatedFrom: key.id })).toBeNull();
    // The foreign project stays private: validation answers before access, exactly as before, and a
    // valid body on it is still refused as not found.
    const valid = await owner.post(`/projects/${foreign.id}/credentials/rotate`, { credentialId: key.id });
    expect(valid.status).toBe(404);
  });
});

describe('credential races (deterministic)', () => {
  it('parallel uses of one nonce: exactly one is accepted', async () => {
    const { key, reg } = await registered();
    const n = nonce();
    const results = await Promise.all(Array.from({ length: 10 }, () => self(api, key, reg.instanceId, { useNonce: n })));
    expect(results.filter((r) => r.status === 200)).toHaveLength(1);
    expect(results.filter((r) => code(r) === 'REPLAY_DETECTED')).toHaveLength(9);
  });

  it('parallel rotations of one v2 key: one replacement', async () => {
    const p = await fresh();
    const key = await v2Key(owner, p.id);
    const results = await Promise.all(Array.from({ length: 6 }, () => owner.post(`/projects/${p.id}/credentials/rotate`, { credentialId: key.id, graceMinutes: 0 })));
    expect(results.filter((r) => r.status === 201)).toHaveLength(1);
    expect(results.filter((r) => ['CREDENTIAL_REPLACED', 'CREDENTIAL_REVOKED'].includes(code(r)))).toHaveLength(5);
    expect(await ApiCredential.countDocuments({ rotatedFrom: key.id })).toBe(1);
  });

  it('a rotation held during the first registration of the pending key: the registration waits, then both keys hold it', async () => {
    const p = await fresh();
    const key = await v2Key(owner, p.id);
    const b = barrier();
    testHooks.credentialAfterAudit = b.fn;
    const rotation = start(owner.post(`/projects/${p.id}/credentials/rotate`, { credentialId: key.id, graceMinutes: 30 }));
    expect((await b.arrived).action).toBe('credential.rotated');
    const reg = start(register(api, key, newInstanceKey(), manifestA()));
    expect(await stillPending(reg, 1000)).toBe('pending');
    b.release();
    const replacement = (await rotation).body.data.credential;
    const res = await reg;
    // The old key was marked replaced first: it cannot bind a new instance any more.
    expect([res.status, code(res)]).toEqual([403, 'INSTANCE_MISMATCH']);
    expect([(await keyDoc(key.id)).state, (await keyDoc(replacement.id)).state]).toEqual(['pending', 'pending']);
    expect(await ConnectorInstance.countDocuments({ project: (await projectDoc(p.id))._id })).toBe(0);
  });

  it('two rekey registrations with different instance keys: exactly one applies', async () => {
    const { p, reg } = await registered();
    const rekey = await v2Key(owner, p.id, { bindTo: reg.instanceId, rekey: true });
    const b = barrier();
    testHooks.registrationAfterPolicyRead = b.fn;
    const [k1, k2] = [newInstanceKey(), newInstanceKey()];
    const first = start(register(api, rekey, k1, manifestA()));
    await b.arrived;
    const second = start(register(api, rekey, k2, manifestA()));
    const secondRes = await second;
    b.release();
    const firstRes = await first;
    const statuses = [firstRes, secondRes].map((r) => [r.status, code(r)]).sort();
    expect(statuses).toEqual([[200, undefined], [403, 'INSTANCE_MISMATCH']].sort());
    const doc = await instanceOf(reg.instanceId);
    expect([k1, k2]).toContain(doc.instanceKey);
    expect((await keyDoc(rekey.id)).state).toBe('bound');
  });
});

describe('nonce expiry (L1)', () => {
  it('a used nonce is kept until its request can no longer pass the timestamp check', async () => {
    const skew = shared.MAX_CLOCK_SKEW_SECONDS;
    const now = Date.now();
    const nowSeconds = Math.floor(now / 1000);
    for (const ts of [nowSeconds - skew, nowSeconds, nowSeconds + skew]) {
      const acceptedUntil = (ts + skew + 1) * 1000;
      expect(nonceExpiry(String(ts), now).getTime()).toBeGreaterThanOrEqual(acceptedUntil);
      expect(nonceExpiry(String(ts), now).getTime()).toBeGreaterThanOrEqual(now + 2 * skew * 1000);
      expect(shared.isTimestampFresh(String(ts), Math.floor((acceptedUntil - 1) / 1000))).toBe(true);
      expect(shared.isTimestampFresh(String(ts), Math.floor(acceptedUntil / 1000))).toBe(false);
    }
    // The stored nonce of a request dated the full window ahead, v2 and v1 alike.
    const { p, key, reg } = await registered();
    const ahead = Math.floor(Date.now() / 1000) + skew;
    const n = nonce();
    await self(api, key, reg.instanceId, { timestamp: ahead, useNonce: n }).expect(200);
    expect((await Nonce.findOne({ nonce: n }).lean()).expiresAt.getTime()).toBeGreaterThanOrEqual((ahead + skew + 1) * 1000);
    const legacy = await createKey(owner, p.id, {});
    const n1 = nonce();
    const v1Ahead = Math.floor(Date.now() / 1000) + skew;
    expect((await v1(api, legacy, { timestamp: v1Ahead, useNonce: n1 })).status).toBe(200);
    expect((await Nonce.findOne({ nonce: n1 }).lean()).expiresAt.getTime()).toBeGreaterThanOrEqual((v1Ahead + skew + 1) * 1000);
  });
});

describe('registration hardening', () => {
  it('a project deleted or suspended while a new registration is open gets no instance', async () => {
    for (const [change, expected] of [[{ deletedAt: new Date() }, [401, 'PROJECT_DELETED']], [{ status: 'suspended' }, [403, 'PROJECT_SUSPENDED']]]) {
      const p = await fresh();
      const key = await v2Key(owner, p.id);
      const b = barrier();
      testHooks.registrationAfterPolicyRead = b.fn;
      const pending = start(register(api, key, newInstanceKey(), manifestA()));
      await b.arrived; // authenticated, and its snapshot still shows an active project
      await Project.updateOne({ publicId: p.id }, { $set: change });
      b.release();
      const res = await pending;
      expect([res.status, code(res)]).toEqual(expected);
      // The first pass read an active project (it reached the barrier); its project write conflicted
      // with the change, and the retry refused at its first read, before the barrier.
      expect(b.seen).toHaveLength(1);
      expect(await ConnectorInstance.countDocuments({ project: (await projectDoc(p.id))._id })).toBe(0);
    }
  });

  it(`at most ${REGISTRATION_LIMITS.perInstanceKey} registrations of one instance key per window`, async () => {
    const p = await fresh();
    const key = await v2Key(owner, p.id);
    const ik = newInstanceKey();
    for (let n = 0; n < REGISTRATION_LIMITS.perInstanceKey; n += 1) {
      const res = await register(api, key, ik, manifestA());
      expect(res.status, JSON.stringify(res.body)).toBe(200);
    }
    const limited = await register(api, key, ik, manifestA());
    expect([limited.status, code(limited)]).toEqual([429, 'RATE_LIMITED']);
    expect(await AuditLog.countDocuments({ target: (await ConnectorInstance.findOne({ instanceKey: ik })).publicId, action: { $in: ['connector.registered', 'connector.reregistered'] } })).toBe(REGISTRATION_LIMITS.perInstanceKey);
    // The count is per instance key: another one, in the same project, still registers.
    await register(api, await v2Key(owner, p.id), newInstanceKey(), manifestA()).expect(200);
  });

  it('another key of the project cannot use up an installation\'s registrations', async () => {
    const p = await fresh();
    const key = await v2Key(owner, p.id);
    const ik = newInstanceKey();
    await register(api, key, ik, manifestA()).expect(200);
    // A key without connector:register, and a key bound to another installation, both sign with the
    // victim's instance key, which is not a secret.
    const noScope = await v2Key(owner, p.id, { scopes: ['events:write'], connectorScopes: ['snapshots:write'] });
    const other = (await registered(p)).key;
    for (let n = 0; n < REGISTRATION_LIMITS.perInstanceKey + 2; n += 1) {
      expect(code(await register(api, noScope, ik, manifestA()))).toBe('INSUFFICIENT_SCOPE');
      // That key spends only its own count (it may register): refused, then limited, never the owner.
      expect(['INSTANCE_MISMATCH', 'RATE_LIMITED']).toContain(code(await register(api, other, ik, manifestA())));
    }
    await register(api, key, ik, manifestA()).expect(200);
  });

  it('a re-registration that overlaps a suspension may finish; the next request is refused', async () => {
    const { p, key, ik } = await registered();
    const b = barrier();
    testHooks.registrationAfterPolicyRead = b.fn;
    const pending = start(register(api, key, ik, manifestA()));
    await b.arrived;
    await Project.updateOne({ publicId: p.id }, { $set: { status: 'suspended' } });
    b.release();
    expect((await pending).status).toBe(200); // it created nothing; documented in the API reference
    const next = await register(api, key, ik, manifestA());
    expect([next.status, code(next)]).toEqual([403, 'PROJECT_SUSPENDED']);
  });

  it('stale grants that cannot be repaired answer /self with a coded 503, never a 500', async () => {
    const { p, key, reg } = await registered();
    await owner.patch(`/projects/${p.id}/connector-policy`, { restore: { maxLevel: 'checked_write' } }).expect(200);
    await ConnectorInstance.collection.updateOne({ publicId: reg.instanceId }, { $set: { policyRevision: 1, manifestJson: '{' } });
    const res = await self(api, key, reg.instanceId);
    expect([res.status, code(res)]).toEqual([503, 'SERVER_BUSY']);
    expect(JSON.stringify(res.body)).not.toContain('manifestJson');
    const rows = await ConnectorResource.find({ instance: (await instanceOf(reg.instanceId))._id }).lean();
    expect(rows.every((r) => r.policyRevision === 2)).toBe(true); // the sweep had repaired the rows; /self still refused the stale instance
  });
});

describe('one in-flight budget for v1 and v2 (load test)', () => {
  it('v2 requests held in flight use up the budget of v1 requests, and v1 requests held use up v2\'s', async () => {
    const limit = 4;
    const server = createApp({ maxInFlight: limit }).listen(0);
    await new Promise((r) => { server.once('listening', r); });
    const http = request(`http://127.0.0.1:${server.address().port}`);
    const local = { http };
    try {
      const p = await fresh();
      const keys = await Promise.all(Array.from({ length: limit }, () => v2Key(owner, p.id)));
      const g = gate();
      testHooks.registrationAfterPolicyRead = g.fn;
      const held = keys.map((k) => start(register(local, k, newInstanceKey(), manifestA())));
      await until(() => g.count() === limit);
      expect(server.listening).toBe(true);
      // The budget is used up by v2: v1 and v2 requests alike are shed, at once and before any work.
      const burst = await Promise.all([
        ...Array.from({ length: 25 }, () => http.get('/api/v1/plans')),
        ...Array.from({ length: 25 }, () => http.get('/api/v2/connectors/self')),
      ]);
      expect(burst.every((r) => r.status === 503 && code(r) === 'SERVER_BUSY')).toBe(true);
      expect(burst.every((r) => r.headers['retry-after'] === '1')).toBe(true);
      g.open();
      for (const r of await Promise.all(held)) expect(r.status).toBe(200);
      // Free again. Now v1 requests (key creations, held inside their transaction) fill the budget.
      await http.get('/api/v1/plans').expect(200);
      const v1Gate = gate();
      testHooks.keyCapAfterCount = v1Gate.fn;
      const projects = await Promise.all(Array.from({ length: limit }, () => fresh()));
      const creations = projects.map((q) => start(http.post(`/api/v1/projects/${q.id}/credentials`).set('Authorization', `Bearer ${owner.token}`).send({ name: 'held' })));
      await until(() => v1Gate.count() === limit);
      const shed = await Promise.all([
        ...Array.from({ length: 25 }, () => register(local, keys[0], newInstanceKey(), manifestA())),
        ...Array.from({ length: 25 }, () => http.get('/api/v1/plans')),
      ]);
      expect(shed.every((r) => r.status === 503 && code(r) === 'SERVER_BUSY')).toBe(true);
      v1Gate.open();
      for (const r of await Promise.all(creations)) expect(r.status).toBe(201);
      await register(local, keys[0], newInstanceKey(), manifestA()).expect((r) => { if (![200, 403].includes(r.status)) throw new Error(`status ${r.status}`); });
    } finally {
      testHooks.registrationAfterPolicyRead = null;
      testHooks.keyCapAfterCount = null;
      server.closeAllConnections();
      await new Promise((r) => { server.close(r); });
    }
  });
});

describe('audit entries in their own transactions (L12)', () => {
  it('a plan switch records one entry with the plan it left; switching to the same plan records none', async () => {
    const account = await createAccount(api);
    const org = account.organization.publicId;
    await account.post('/billing/plan', { organizationId: org, planKey: 'pro' }).expect(200);
    await account.post('/billing/plan', { organizationId: org, planKey: 'pro' }).expect(200);
    const entries = await AuditLog.find({ action: 'billing.plan_changed', organization: account.organization._id }).lean();
    expect(entries).toHaveLength(1);
    expect(entries[0]).toMatchObject({ target: 'pro', details: { from: 'business' } });
  });

  it('an admin plan edit records the names of what changed, and nothing when nothing did', async () => {
    const admin = await createAccount(api);
    await User.updateOne({ _id: admin.user._id }, { platformRole: 'admin' });
    const original = await Plan.findOne({ key: 'pro' }).lean();
    const body = {
      name: original.name, description: original.description, price: { amount: original.price.amount ?? null, currency: original.price.currency || 'USD' },
      limits: original.limits, capabilities: { ...original.capabilities }, features: original.features, isPublic: original.isPublic,
    };
    try {
      // The first save may store a currency the seeded plan left out; saving the same again changes nothing.
      await admin.put('/admin/plans/pro', body).expect(200);
      const before = await AuditLog.countDocuments({ action: 'admin.plan_changed', target: 'pro' });
      await admin.put('/admin/plans/pro', body).expect(200);
      expect(await AuditLog.countDocuments({ action: 'admin.plan_changed', target: 'pro' })).toBe(before);
      await admin.put('/admin/plans/pro', { ...body, description: 'Edited', limits: { ...body.limits, projects: 7 } }).expect(200);
      const entries = await AuditLog.find({ action: 'admin.plan_changed', target: 'pro' }).sort({ createdAt: -1 }).lean();
      expect(entries).toHaveLength(before + 1);
      expect(entries[0]).toMatchObject({ category: 'admin', actor: { user: admin.user._id }, details: { changed: ['description', 'limits.projects'] } });
    } finally {
      await Plan.collection.replaceOne({ _id: original._id }, original);
    }
  });
});

describe('D-B2: existing installations after a plan downgrade', () => {
  it('re-register, while new installations are refused', async () => {
    const account = await steppedUp(await createAccount(api));
    const p = await createProject(account);
    await account.patch(`/projects/${p.id}/connector-policy`, { credentials: { allowMultiInstance: true } }).expect(200);
    const key = await createKey(account, p.id, { name: 'host', mode: 'multi_instance', instanceLimit: 5, connectorIds: ['org.example.shopcart', 'org.example.warehouse'] });
    const ik = newInstanceKey();
    const first = (await register(api, key, ik, manifestA()).expect(200)).body.data;
    await account.post('/billing/plan', { organizationId: account.organization.publicId, planKey: 'pro' }).expect(200);
    const again = await register(api, key, ik, manifestA());
    expect(again.status).toBe(200);
    expect(again.body.data.instanceId).toBe(first.instanceId);
    const fresh2 = await register(api, key, newInstanceKey(), manifestB());
    expect([fresh2.status, code(fresh2)]).toEqual([402, 'PLAN_FEATURE_REQUIRED']);
  });
});
