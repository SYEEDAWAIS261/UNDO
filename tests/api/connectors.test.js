// M1 Batch A: protocol v2 connector identity, registration, credential binding and grants
// (docs/protocol/v2/01, 07), with v1 running beside it in the same project.
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { ApiCredential, AuditLog, ConnectorInstance, ConnectorResource, Integration, Nonce, ProjectMember } from '../../apps/api/src/models/index.js';
import { createAccount, createClient, createProject, shared, startApi } from './harness.js';
import * as connectors from '../../apps/api/src/services/connector.service.js';
import { isTrusted } from '../../apps/api/src/services/grant.service.js';
import {
  clone, createKey, grantedExample, manifestA, manifestB, newInstanceKey, nonce, register, registration, self, steppedUp, v1, v2, v2Key,
} from './protocol-v2.js';

let api;
let owner;
let project;
beforeAll(async () => {
  api = await startApi();
  owner = await createAccount(api);
  project = await createProject(owner);
});
afterAll(() => api.stop());

const errorCode = (res) => res.body?.error?.code;
const instanceDoc = (id) => ConnectorInstance.findOne({ publicId: id }).lean();
const keyDoc = (id) => ApiCredential.findOne({ publicId: id }).lean();
async function fresh() {
  const p = await createProject(owner, { name: `Shop ${nonce().slice(0, 6)}` });
  return p;
}

describe('legacy keys and scopes', () => {
  it('existing keys stay legacy and never hold a v2 scope, even without a stored list', async () => {
    const first = await keyDoc(project.credential.id);
    expect(first.mode).toBeUndefined();
    // Through the driver: Mongoose drops updates to an immutable path.
    await ApiCredential.collection.updateOne({ _id: first._id }, { $unset: { scopes: '' } });
    const ping = await v1(api, project.credential).expect(200);
    expect(ping.body.data.scopes).toEqual([...shared.SCOPES]);
    expect(ping.body.data.scopes).not.toContain('connector:register');
    const listed = (await owner.get(`/projects/${project.id}/credentials`).expect(200)).body.data.find((c) => c.id === project.credential.id);
    expect(listed).toMatchObject({ mode: 'legacy', legacy: true, scopes: [...shared.SCOPES] });
    expect(listed.state).toBeUndefined();
  });

  it('refuses a v2 scope on a legacy key at the API and in the database', async () => {
    const res = await owner.post(`/projects/${project.id}/credentials`, { name: 'x', scopes: ['events:write', 'connector:register'] });
    expect(res.status).toBe(400);
    expect(errorCode(res)).toBe('VALIDATION_ERROR');
    const doc = new ApiCredential({ project: (await keyDoc(project.credential.id)).project, name: 'x', publicKey: `pk_${nonce()}`, secretEncrypted: 'x', secretLast4: 'abcd', scopes: ['connector:register'] });
    await expect(doc.validate()).rejects.toThrow(/legacy key cannot hold/);
  });

  it('a legacy key cannot widen into a v2 scope by rotation, and v1 validation is unchanged', async () => {
    const legacy = await createKey(owner, project.id, {});
    // The v1 `scopes` enum is the frozen v1 list, so a v2 name there fails exactly as before v2.
    const res = await owner.post(`/projects/${project.id}/credentials/rotate`, { credentialId: legacy.id, scopes: ['events:write', 'connector:register'] });
    expect([res.status, errorCode(res)]).toEqual([400, 'VALIDATION_ERROR']);
    expect(res.body.error.details.map((d) => d.field)).toEqual(['scopes.1']);
    const created = await owner.post(`/projects/${project.id}/credentials`, { name: 'x', scopes: ['connector:register'] });
    expect([created.status, created.body.error.details.map((d) => d.field)]).toEqual([400, ['scopes.0']]);
    const widened = await owner.post(`/projects/${project.id}/credentials/rotate`, { credentialId: legacy.id, connectorScopes: ['connector:register'] });
    expect([widened.status, errorCode(widened)]).toEqual([422, 'SCOPE_WIDENING']);
    expect((await owner.post(`/projects/${project.id}/credentials`, { name: 'x', connectorScopes: ['connector:register'] })).status).toBe(400);
  });

  it('publishes the frozen v1 scope list in OpenAPI for key creation and rotation', async () => {
    const doc = (await api.http.get('/api/openapi.json').expect(200)).body;
    for (const path of ['/projects/{id}/credentials', '/projects/{id}/credentials/rotate']) {
      const body = doc.paths[path].post.requestBody.content['application/json'].schema;
      expect(body.properties.scopes.items.enum).toEqual([...shared.SCOPES]);
      expect(body.properties.connectorScopes.items.enum).toEqual([...shared.V2_ONLY_SCOPES]);
    }
  });

  it('a new v2 key gets the v2 connector preset and starts pending', async () => {
    const key = await v2Key(owner, project.id);
    expect(key).toMatchObject({ mode: 'single_instance', state: 'pending', instances: [], bindTo: null, rekey: false, scopes: [...shared.V2_SCOPE_PRESETS.connector] });
    expect(key.secretKey).toMatch(/^undo_sk_/);
    const stored = await ApiCredential.findOne({ publicId: key.id }).select('+secretEncrypted').lean();
    expect(stored.secretEncrypted).not.toContain(key.secretKey);
    expect((await owner.get(`/projects/${project.id}/credentials`).expect(200)).body.data.find((c) => c.id === key.id).secretKey).toBeUndefined();
  });
});

describe('v2 authentication', () => {
  let key;
  let project; // its own: the 10-active-key limit applies per project
  beforeAll(async () => { project = await fresh(); key = await v2Key(owner, project.id); });

  it('refuses a legacy key on the v2 route after a valid v2 signature', async () => {
    const legacy = await createKey(owner, project.id, {});
    const res = await register(api, legacy, newInstanceKey(), manifestA());
    expect(res.status).toBe(403);
    expect(res.body.error).toMatchObject({ code: 'CREDENTIAL_MODE_NOT_ALLOWED', message: 'This API key cannot be used for this request' });
  });

  it('refuses a v2 key on every v1 route (D28), only after its signature is valid', async () => {
    for (const [method, path, body] of [['GET', '/api/v1/integrations/ping'], ['GET', `/api/v1/events?projectId=${project.id}`], ['PUT', '/api/v1/integrations', { resources: [{ resource: 'product', capabilities: { restoreFields: true, recreate: false } }] }],
      ['POST', '/api/v1/integrations/restores/claim', {}]]) {
      const res = await v1(api, key, { method, path, body });
      expect([res.status, errorCode(res)]).toEqual([403, 'PROTOCOL_DOWNGRADE_REFUSED']);
    }
    const forged = await v1(api, { ...key, secretKey: 'undo_sk_wrong' });
    expect(errorCode(forged)).toBe('INVALID_SIGNATURE');
    expect(await Integration.countDocuments({ project: (await keyDoc(key.id)).project })).toBe(0);
  });

  it('checks headers, protocol and the instance form before the key', async () => {
    const ik = newInstanceKey();
    expect(errorCode(await register(api, key, ik, manifestA(), { protocol: null }))).toBe('SIGNATURE_REQUIRED');
    const old = await register(api, key, ik, manifestA(), { protocol: '1.0' });
    expect([old.status, old.body.error.code, old.body.error.details]).toEqual([400, 'PROTOCOL_UNSUPPORTED', { supported: ['2.0'] }]);
    for (const instance of ['cin_test00000000000000000001', 'register:short', `register:${ik}!`, 'cin_legacy', '']) {
      const res = await v2(api, key, { instance, body: registration(ik, manifestA()) });
      expect([res.status, errorCode(res)]).toEqual(instance === '' ? [401, 'SIGNATURE_REQUIRED'] : [400, 'INSTANCE_FORM_INVALID']);
    }
    const wrongForm = await self(api, key, `register:${ik}`);
    expect(errorCode(wrongForm)).toBe('INSTANCE_FORM_INVALID');
  });

  it('signs the protocol and the instance line: stripping or swapping either breaks the signature', async () => {
    const ik = newInstanceKey();
    expect(errorCode(await register(api, key, ik, manifestA(), { signProtocol: '1.9' }))).toBe('INVALID_SIGNATURE');
    expect(errorCode(await register(api, key, ik, manifestA(), { signInstance: `register:${newInstanceKey()}` }))).toBe('INVALID_SIGNATURE');
    // A v1 signature over the same bytes is not accepted on v2.
    const body = JSON.stringify(registration(ik, manifestA()));
    const ts = String(Math.floor(Date.now() / 1000)); const n = nonce();
    const v1sig = shared.signRequest({ secret: key.secretKey, method: 'POST', path: '/api/v2/connectors/register', timestamp: ts, nonce: n, body });
    const res = await api.http.post('/api/v2/connectors/register').set({ 'x-undo-key': key.publicKey, 'x-undo-timestamp': ts, 'x-undo-nonce': n, 'x-undo-signature': v1sig, 'x-undo-protocol': '2.0', 'x-undo-instance': `register:${ik}`, 'Content-Type': 'application/json' }).send(body);
    expect(errorCode(res)).toBe('INVALID_SIGNATURE');
    expect(await ConnectorInstance.countDocuments({ instanceKey: ik })).toBe(0);
  });

  it('rejects a replay, and a fresh retry is idempotent', async () => {
    const k = await v2Key(owner, project.id);
    const ik = newInstanceKey();
    const n = nonce();
    const first = await register(api, k, ik, manifestA(), { useNonce: n }).expect(200);
    expect(errorCode(await register(api, k, ik, manifestA(), { useNonce: n }))).toBe('REPLAY_DETECTED');
    const again = await register(api, k, ik, manifestA()).expect(200);
    expect(again.body.data.instanceId).toBe(first.body.data.instanceId);
    expect(await ConnectorInstance.countDocuments({ instanceKey: ik })).toBe(1);
  });

  it('parses the body strictly only after the signature, and a refused body still uses up its nonce', async () => {
    const ik = newInstanceKey();
    const good = JSON.stringify(registration(ik, manifestA()));
    const bodies = [
      ['DUPLICATE_KEY', good.replace('{"protocol":', '{"instanceKey":"x","protocol":'), '/instanceKey'],
      ['LONE_SURROGATE', good.replace('"Example shop"', '"\\ud800"'), '/manifest/connector/displayName'],
      ['NUMBER_OUT_OF_RANGE', good.replace('"maxBatch":200', '"maxBatch":9007199254740992'), '/manifest/limits/maxBatch'],
      ['NUMBER_OUT_OF_RANGE', good.replace('"maxBatch":200', '"maxBatch":1e400'), '/manifest/limits/maxBatch'],
      ['INVALID_NUMBER', good.replace('"maxBatch":200', '"maxBatch":0200'), '/manifest/limits/maxBatch'],
      ['FORBIDDEN_KEY', good.replace('"limits":', '"__proto__":{},"limits":'), '/manifest/__proto__'],
      ['TOO_DEEP', good.replace('"limits":{"maxBatch":200}', `"x-deep":${'['.repeat(39)}${']'.repeat(39)},"limits":{"maxBatch":200}`), undefined],
      ['INVALID_JSON', `${good},`, undefined],
    ];
    for (const [code, body, pointer] of bodies) {
      const n = nonce();
      const res = await v2(api, key, { instance: `register:${ik}`, body, useNonce: n });
      expect([res.status, errorCode(res)]).toEqual([400, code]);
      if (pointer) expect(res.body.error.details).toEqual({ pointer });
      expect(JSON.stringify(res.body)).not.toContain('Example shop');
      expect(await Nonce.exists({ nonce: n })).toBeTruthy();
    }
    const bom = Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), Buffer.from(good)]);
    expect(errorCode(await v2(api, key, { instance: `register:${ik}`, body: bom }))).toBe('INVALID_JSON');
    const badUtf8 = Buffer.from(good.replace('Example shop', 'Example sh\u0000p').replace('\u0000', '')); badUtf8[badUtf8.indexOf('Example') + 2] = 0xff;
    expect(errorCode(await v2(api, key, { instance: `register:${ik}`, body: badUtf8 }))).toBe('INVALID_JSON');
    expect(errorCode(await v2(api, key, { instance: `register:${ik}`, body: good, contentType: 'text/plain' }))).toBe('INVALID_JSON');
    expect(errorCode(await v2(api, key, { instance: `register:${ik}`, body: good, contentType: 'application/json; charset=iso-8859-1' }))).toBe('INVALID_JSON');
    expect((await v2(api, key, { instance: `register:${ik}`, body: good, contentType: 'application/json; charset=UTF-8' })).status).toBe(200);
  });

  it('refuses a body over the v2 limit before reading it as JSON', async () => {
    const ik = newInstanceKey();
    const m = manifestA();
    m['x-padding'] = 'x'.repeat(600 * 1024);
    const res = await register(api, key, ik, m);
    expect([res.status, errorCode(res)]).toEqual([413, 'PAYLOAD_TOO_LARGE']);
  });

  it('checks the envelope, the instance key, the protocol and the manifest with pointers only', async () => {
    const ik = newInstanceKey();
    const k = await v2Key(owner, project.id);
    const send = (body) => v2(api, k, { instance: `register:${ik}`, body });
    expect((await send({ ...registration(ik, manifestA()), extra: 1 })).body.error).toMatchObject({ code: 'VALIDATION_ERROR', details: [{ pointer: '/extra', problem: 'not_allowed' }] });
    expect((await send({ protocol: { supported: ['2.0'] }, manifest: manifestA() })).body.error.details).toEqual([{ pointer: '/instanceKey', problem: 'required' }]);
    expect(errorCode(await send(registration(newInstanceKey(), manifestA())))).toBe('INSTANCE_KEY_MISMATCH');
    const refused = grantedExample();
    const unsupported = await send(registration(ik, manifestA(), ['1.0']));
    expect([unsupported.status, unsupported.body.error.details]).toEqual([400, { supported: ['2.0'] }]);
    const bad = manifestA();
    bad.resources[1].restore.retryFence.fields = 'value_cas';
    const invalid = await send(registration(ik, bad));
    expect([invalid.status, invalid.body.error]).toEqual([422, { code: 'MANIFEST_INVALID', message: 'The manifest is not valid', details: { pointer: '/resources/1/restore/retryFence/fields' }, requestId: expect.any(String) }]);
    expect(refused).toBeTruthy();
    expect(await ConnectorInstance.countDocuments({ instanceKey: ik })).toBe(0);
    expect((await keyDoc(k.id)).state).toBe('pending');
  });

  it('needs connector:register and an active key', async () => {
    const narrow = await v2Key(owner, project.id, { scopes: ['events:write'] });
    const res = await register(api, narrow, newInstanceKey(), manifestA());
    expect([res.status, errorCode(res)]).toEqual([403, 'INSUFFICIENT_SCOPE']);
    const gone = await v2Key(owner, project.id);
    await owner.delete(`/projects/${project.id}/credentials/${gone.id}`).expect(200);
    expect(errorCode(await register(api, gone, newInstanceKey(), manifestA()))).toBe('CREDENTIAL_REVOKED');
  });
});

describe('registration', () => {
  let project;
  beforeEach(async () => { project = await fresh(); });
  it('binds a pending key; grants, digests and credential match the approved example in canonical form', async () => {
    const key = await v2Key(owner, project.id);
    const ik = newInstanceKey();
    const res = await register(api, key, ik, manifestA()).expect(200);
    const expected = grantedExample().response.data;
    // Canonical (RFC 8785) equality field by field. instanceId is random, excludedFields comes from the
    // project, and server.features lists only what this server implements (01 section 3).
    for (const field of ['protocol', 'manifestDigest', 'policyRevision', 'granted', 'grantDigests', 'downgrades', 'credential']) {
      expect(shared.jcs(res.body.data[field]), field).toBe(shared.jcs(expected[field]));
    }
    expect(Object.keys(res.body.data).sort()).toEqual(Object.keys(expected).sort());
    expect(res.body.data.instanceId).toMatch(/^cin_[a-z0-9]{24}$/);
    expect(res.body.data.policy).toEqual({ ...expected.policy, excludedFields: [] });
    expect(res.body.data.server).toEqual({ features: [] });
    const doc = await instanceDoc(res.body.data.instanceId);
    expect(doc).toMatchObject({ instanceKey: ik, connectorId: 'org.example.shopcart', status: 'active', registrations: 1, protocol: '2.0' });
    expect((await keyDoc(key.id)).instances.map(String)).toEqual([String(doc._id)]);
    expect(await AuditLog.exists({ action: 'connector.registered', target: doc.publicId })).toBeTruthy();
    // Nothing is trusted before conformance testing.
    for (const g of Object.values(res.body.data.granted)) expect(JSON.stringify(g.assurance)).not.toContain('conformance_tested');
  });

  it('parallel retries of one registration create one instance', async () => {
    const key = await v2Key(owner, project.id);
    const ik = newInstanceKey();
    const results = await Promise.all(Array.from({ length: 8 }, () => register(api, key, ik, manifestA())));
    expect(results.map((r) => r.status)).toEqual(Array(8).fill(200));
    expect(new Set(results.map((r) => r.body.data.instanceId)).size).toBe(1);
    expect(await ConnectorInstance.countDocuments({ instanceKey: ik })).toBe(1);
    expect((await keyDoc(key.id)).instances).toHaveLength(1);
  });

  it('two pending keys racing for one instance key: exactly one binds', async () => {
    const [a, b] = await Promise.all([v2Key(owner, project.id), v2Key(owner, project.id)]);
    const ik = newInstanceKey();
    const results = await Promise.all([register(api, a, ik, manifestA()), register(api, b, ik, manifestA())]);
    expect(results.map((r) => r.status).sort()).toEqual([200, 403]);
    expect(errorCode(results.find((r) => r.status === 403))).toBe('INSTANCE_MISMATCH');
    expect(await ConnectorInstance.countDocuments({ instanceKey: ik })).toBe(1);
    const states = [(await keyDoc(a.id)).state, (await keyDoc(b.id)).state].sort();
    expect(states).toEqual(['bound', 'pending']);
  });

  it('one pending key racing two instance keys: it binds one, never both', async () => {
    const key = await v2Key(owner, project.id);
    const keys = [newInstanceKey(), newInstanceKey(), newInstanceKey()];
    const results = await Promise.all(keys.map((ik) => register(api, key, ik, manifestA())));
    expect(results.filter((r) => r.status === 200)).toHaveLength(1);
    expect(results.filter((r) => errorCode(r) === 'INSTANCE_MISMATCH')).toHaveLength(2);
    expect((await keyDoc(key.id)).instances).toHaveLength(1);
    expect(await ConnectorInstance.countDocuments({ instanceKey: { $in: keys } })).toBe(1);
  });

  it('an instance key is not a secret: another key cannot join an instance by presenting it', async () => {
    const [a, b] = await Promise.all([v2Key(owner, project.id), v2Key(owner, project.id)]);
    const ik = newInstanceKey();
    const first = await register(api, a, ik, manifestA()).expect(200);
    const res = await register(api, b, ik, manifestA());
    expect([res.status, errorCode(res)]).toEqual([403, 'INSTANCE_MISMATCH']);
    expect(errorCode(await self(api, b, first.body.data.instanceId))).toBe('INSTANCE_MISMATCH');
    expect((await keyDoc(b.id)).state).toBe('pending');
  });

  it('a bound key cannot register a second instance; the same key with another connector conflicts', async () => {
    const key = await v2Key(owner, project.id);
    const ik = newInstanceKey();
    await register(api, key, ik, manifestA()).expect(200);
    expect(errorCode(await register(api, key, newInstanceKey(), manifestA()))).toBe('INSTANCE_MISMATCH');
    const conflict = await register(api, key, ik, manifestB());
    expect([conflict.status, errorCode(conflict)]).toEqual([409, 'INSTANCE_KEY_CONFLICT']);
  });

  it('re-registration recomputes grants on a capability change and keeps them on a cosmetic one', async () => {
    const key = await v2Key(owner, project.id);
    const ik = newInstanceKey();
    const first = (await register(api, key, ik, manifestA()).expect(200)).body.data;
    const cosmetic = manifestA();
    cosmetic.connector.displayName = 'Renamed shop';
    cosmetic.resources[0].label = 'Item';
    const second = (await register(api, key, ik, cosmetic).expect(200)).body.data;
    expect(second.instanceId).toBe(first.instanceId);
    expect(second.manifestDigest).not.toBe(first.manifestDigest);
    expect(second.grantDigests).toEqual(first.grantDigests);

    const changed = manifestA();
    changed.connector.version = '0.4.0';
    changed.resources[0].capture = ['full'];
    changed.resources.pop(); // order is no longer declared
    changed.resources.push({ ...clone(manifestA().resources[1]), name: 'invoice' });
    const third = (await register(api, key, ik, changed).expect(200)).body.data;
    expect(third.grantDigests.product).not.toBe(first.grantDigests.product);
    expect(third.granted.product.capture).toEqual(['full']);
    expect(Object.keys(third.granted).sort()).toEqual(['invoice', 'product']);
    const now = (await self(api, key, first.instanceId).expect(200)).body.data;
    expect(now.grantDigests).toEqual(third.grantDigests);
    const order = await ConnectorResource.findOne({ instance: (await instanceDoc(first.instanceId))._id, resource: 'order' }).lean();
    expect(order).toMatchObject({ status: 'removed', granted: null, grantDigest: null });
    const doc = await instanceDoc(first.instanceId);
    expect(doc).toMatchObject({ registrations: 3, connectorVersion: '0.4.0', manifestDigest: third.manifestDigest });
  });

  it('a policy change raises the revision and recomputes every instance\'s grants', async () => {
    const p = await fresh();
    const key = await v2Key(owner, p.id);
    const ik = newInstanceKey();
    const before = (await register(api, key, ik, manifestA()).expect(200)).body.data;
    const policy = await owner.patch(`/projects/${p.id}/connector-policy`, { restore: { maxLevel: 'checked_write' }, capture: { allowedModes: ['full', 'after_only'] } }).expect(200);
    expect(policy.body.data).toMatchObject({ revision: 2, restore: { maxLevel: 'checked_write' }, capture: { allowedModes: ['full', 'after_only'] } });
    const now = (await self(api, key, before.instanceId).expect(200)).body.data;
    expect(now.policyRevision).toBe(2);
    expect(now.granted.product.restore).toMatchObject({ fields: 'checked_write', retryFence: { fields: 'none', recreate: 'instruction_marker' } });
    expect(now.granted.order.capture).toEqual(['full']);
    const again = (await register(api, key, ik, manifestA()).expect(200)).body.data;
    expect(again.policyRevision).toBe(2);
    expect(again.grantDigests).toEqual(now.grantDigests);
    expect(again.downgrades.map((d) => d.reason)).toEqual(['POLICY_MAX_RESTORE_LEVEL', 'FENCE_REQUIRES_ATOMIC_LEVEL', 'POLICY_CAPTURE_MODE']);
    expect((await owner.patch(`/projects/${p.id}/connector-policy`, { restore: { maxLevel: 'legacy_unverified' } })).status).toBe(400);
    expect((await owner.patch(`/projects/${p.id}/connector-policy`, {})).status).toBe(400);
  });
});

describe('two connectors in one project', () => {
  let p; let keyA; let keyB; let a; let b; let other;
  beforeAll(async () => {
    p = await fresh();
    [keyA, keyB] = await Promise.all([v2Key(owner, p.id), v2Key(owner, p.id)]);
    a = (await register(api, keyA, newInstanceKey(), manifestA()).expect(200)).body.data;
    b = (await register(api, keyB, newInstanceKey(), manifestB()).expect(200)).body.data;
    const stranger = await createAccount(api);
    other = await createProject(stranger);
    other.v2 = await v2Key(stranger, other.id);
  });

  it('each instance has its own resource namespace and grants', async () => {
    expect(a.instanceId).not.toBe(b.instanceId);
    expect(Object.keys(a.granted)).toEqual(Object.keys(b.granted));
    const rows = await ConnectorResource.find({ resource: 'product', instance: { $in: [(await instanceDoc(a.instanceId))._id, (await instanceDoc(b.instanceId))._id] } }).lean();
    expect(rows).toHaveLength(2);
    expect((await self(api, keyA, a.instanceId).expect(200)).body.data.instanceId).toBe(a.instanceId);
    expect((await self(api, keyB, b.instanceId).expect(200)).body.data.instanceId).toBe(b.instanceId);
  });

  it('a key cannot act for the other connector\'s instance, or for another project\'s', async () => {
    expect(errorCode(await self(api, keyA, b.instanceId))).toBe('INSTANCE_MISMATCH');
    expect(errorCode(await self(api, keyB, a.instanceId))).toBe('INSTANCE_MISMATCH');
    const foreign = await self(api, other.v2, a.instanceId);
    expect([foreign.status, errorCode(foreign)]).toEqual([404, 'INSTANCE_UNKNOWN']);
    expect(errorCode(await self(api, keyA, 'cin_zzzzzzzzzzzzzzzzzzzzzzzz'))).toBe('INSTANCE_UNKNOWN');
    // The other project's key may register the same instance key: identity is per project.
    const ik = (await instanceDoc(a.instanceId)).instanceKey;
    const theirs = await register(api, other.v2, ik, manifestA()).expect(200);
    expect(theirs.body.data.instanceId).not.toBe(a.instanceId);
  });

  it('a manifest change on one instance leaves the other untouched', async () => {
    const before = (await self(api, keyB, b.instanceId).expect(200)).body.data;
    const changed = manifestA();
    changed.resources[0].capture = ['full'];
    await register(api, keyA, (await instanceDoc(a.instanceId)).instanceKey, changed).expect(200);
    expect((await self(api, keyB, b.instanceId).expect(200)).body.data).toEqual(before);
  });

  it('the v1 SDK keeps working beside them, and v1 PUT /integrations never touches v2 resources', async () => {
    const snapshot = async () => (await ConnectorResource.find({ project: (await instanceDoc(a.instanceId)).project }).sort({ _id: 1 }).lean()).map((r) => [String(r._id), r.resource, r.status, r.grantDigest, String(r.updatedAt)]);
    const before = await snapshot();
    const legacy = await createKey(owner, p.id, {});
    const client = createClient(api, { id: p.id, credential: legacy });
    client.registerHandler('product', { applyFields: async () => ({ status: 'applied', after: {} }) });
    client.registerHandler('legacyOnly', { applyFields: async () => ({ status: 'applied', after: {} }) });
    expect((await client.syncHandlers()).registered).toEqual(['product', 'legacyOnly']);
    const narrowed = createClient(api, { id: p.id, credential: legacy });
    narrowed.registerHandler('legacyOnly', { applyFields: async () => ({ status: 'applied', after: {} }) });
    await narrowed.syncHandlers(); // the v1 deleteMany path: drops product from the v1 rows
    const integrations = await Integration.find({ project: (await instanceDoc(a.instanceId)).project }).lean();
    expect(integrations.map((i) => i.resource)).toEqual(['legacyOnly']);
    expect(await snapshot()).toEqual(before);
    const captured = await client.capture({ resource: 'product', resourceId: 'p1', operation: 'UPDATE', before: { price: '1.00' }, after: { price: '2.00' } });
    expect(captured.captured).toBe(true);
    expect((await client.ping()).scopes).toEqual(shared.SCOPE_PRESETS.connector);
  });

  it('revoking one instance leaves the other working', async () => {
    const res = await owner.post(`/projects/${p.id}/connectors/${a.instanceId}/revoke`).expect(200);
    expect(res.body.data).toMatchObject({ id: a.instanceId, status: 'revoked', credential: 'no_credential' });
    expect(errorCode(await self(api, keyA, a.instanceId))).toBe('INSTANCE_REVOKED');
    expect(errorCode(await register(api, keyA, (await instanceDoc(a.instanceId)).instanceKey, manifestA()))).toBe('INSTANCE_REVOKED');
    expect((await keyDoc(keyA.id)).instances).toEqual([]);
    await self(api, keyB, b.instanceId).expect(200);
    const listed = (await owner.get(`/projects/${p.id}/connectors`).expect(200)).body.data;
    expect(listed.instances.map((i) => [i.id, i.status]).sort()).toEqual([[a.instanceId, 'revoked'], [b.instanceId, 'active']].sort());
    expect(listed.instances.find((i) => i.id === b.instanceId).resources.map((r) => r.resource)).toEqual(['order', 'product']);
  });
});

describe('credential lifecycle', () => {
  it('rotation copies mode, state and instances; the old key never gains an instance', async () => {
    const p = await fresh();
    const key = await v2Key(owner, p.id);
    const ik = newInstanceKey();
    const reg = (await register(api, key, ik, manifestA()).expect(200)).body.data;
    const rotated = (await owner.post(`/projects/${p.id}/credentials/rotate`, { credentialId: key.id, graceMinutes: 30 }).expect(201)).body.data;
    expect(rotated.credential).toMatchObject({ mode: 'single_instance', state: 'bound', instances: [reg.instanceId], bindTo: reg.instanceId, rotatedFrom: key.id });
    expect(rotated.previous).toMatchObject({ replaced: true, status: 'active' });
    await self(api, key, reg.instanceId).expect(200);
    await self(api, rotated.credential, reg.instanceId).expect(200);
    await register(api, key, ik, manifestA()).expect(200);
    const second = await owner.post(`/projects/${p.id}/credentials/rotate`, { credentialId: key.id, graceMinutes: 30 });
    expect([second.status, errorCode(second)]).toEqual([409, 'CREDENTIAL_REPLACED']);

    const pending = await v2Key(owner, p.id);
    const replacement = (await owner.post(`/projects/${p.id}/credentials/rotate`, { credentialId: pending.id, graceMinutes: 30 }).expect(201)).body.data.credential;
    expect(replacement.state).toBe('pending');
    expect(errorCode(await register(api, pending, newInstanceKey(), manifestA()))).toBe('INSTANCE_MISMATCH');
    await register(api, replacement, newInstanceKey(), manifestA()).expect(200);
    const immediate = (await owner.post(`/projects/${p.id}/credentials/rotate`, { credentialId: replacement.id, graceMinutes: 0 }).expect(201)).body.data;
    expect(immediate.previous.status).toBe('revoked');
  });

  it('a revoked key leaves its instance in place with no credential', async () => {
    const p = await fresh();
    const key = await v2Key(owner, p.id);
    const reg = (await register(api, key, newInstanceKey(), manifestA()).expect(200)).body.data;
    await owner.delete(`/projects/${p.id}/credentials/${key.id}`).expect(200);
    const [instance] = (await owner.get(`/projects/${p.id}/connectors`).expect(200)).body.data.instances;
    expect(instance).toMatchObject({ id: reg.instanceId, status: 'active', credential: 'no_credential' });
  });

  it('bindTo binds a new key to an existing instance; rekey replaces a lost instance key once (D26)', async () => {
    const p = await fresh();
    const first = await v2Key(owner, p.id);
    const lostKey = newInstanceKey();
    const reg = (await register(api, first, lostKey, manifestA()).expect(200)).body.data;

    // D-B1: a key for a live instance, with or without rekey, needs the same proof as restoring one.
    for (const body of [{ bindTo: reg.instanceId }, { bindTo: reg.instanceId, rekey: true }]) {
      const noStepUp = await owner.post(`/projects/${p.id}/credentials`, { name: 'bound', mode: 'single_instance', ...body });
      expect(noStepUp.status).toBe(403);
      expect(['TWO_FACTOR_REQUIRED', 'STEP_UP_REQUIRED']).toContain(errorCode(noStepUp));
    }
    expect(await ApiCredential.countDocuments({ project: (await instanceDoc(reg.instanceId)).project, name: 'bound' })).toBe(0);
    await steppedUp(owner);
    const bound = await v2Key(owner, p.id, { bindTo: reg.instanceId });
    expect(bound).toMatchObject({ state: 'bound', instances: [reg.instanceId], bindTo: reg.instanceId });
    await register(api, bound, lostKey, manifestA()).expect(200);
    await self(api, bound, reg.instanceId).expect(200);

    const rekey = await v2Key(owner, p.id, { bindTo: reg.instanceId, rekey: true });
    expect(rekey).toMatchObject({ state: 'pending', rekey: true, instances: [] });
    const newKey = newInstanceKey();
    const res = (await register(api, rekey, newKey, manifestA()).expect(200)).body.data;
    expect(res.instanceId).toBe(reg.instanceId);
    expect(await instanceDoc(reg.instanceId)).toMatchObject({ instanceKey: newKey, rekeyedAt: expect.any(Date) });
    const rekeyed = await keyDoc(rekey.id);
    expect(rekeyed.state).toBe('bound');
    expect(rekeyed.rekey).toBeUndefined();
    expect(errorCode(await register(api, rekey, newInstanceKey(), manifestA()))).toBe('INSTANCE_MISMATCH');
    expect(errorCode(await register(api, first, lostKey, manifestA()))).toBe('INSTANCE_MISMATCH');
    expect(await AuditLog.exists({ action: 'credential.rekeyed', target: reg.instanceId })).toBeTruthy();
    expect(await AuditLog.exists({ action: 'credential.created', 'details.rekey': true })).toBeTruthy();
    expect((await owner.post(`/projects/${p.id}/credentials`, { name: 'x', mode: 'single_instance', bindTo: 'cin_zzzzzzzzzzzzzzzzzzzzzzzz' })).status).toBe(404);
  });

  it('a revoked instance is restored with a step-up and then held by no key', async () => {
    const p = await fresh();
    const key = await v2Key(owner, p.id);
    const ik = newInstanceKey();
    const reg = (await register(api, key, ik, manifestA()).expect(200)).body.data;
    await owner.post(`/projects/${p.id}/connectors/${reg.instanceId}/revoke`).expect(200);
    await steppedUp(owner).catch(() => owner); // already enrolled by an earlier test is fine
    await owner.post(`/projects/${p.id}/connectors/${reg.instanceId}/restore`).expect(200);
    expect(errorCode(await self(api, key, reg.instanceId))).toBe('INSTANCE_MISMATCH');
    const bound = await v2Key(owner, p.id, { bindTo: reg.instanceId });
    await register(api, bound, ik, manifestA()).expect(200);
  });
});

describe('multi_instance keys', () => {
  let p;
  beforeAll(async () => { p = await fresh(); });

  it('need the project policy, the plan feature and a step-up', async () => {
    const body = { name: 'host', mode: 'multi_instance', instanceLimit: 2, connectorIds: ['org.example.shopcart'] };
    expect(errorCode(await owner.post(`/projects/${p.id}/credentials`, body))).toBe('POLICY_VIOLATION');
    await owner.patch(`/projects/${p.id}/connector-policy`, { credentials: { allowMultiInstance: true } }).expect(200);
    expect((await owner.post(`/projects/${p.id}/credentials`, { ...body, instanceLimit: undefined })).status).toBe(400);
    const key = await createKey(owner, p.id, body);
    expect(key).toMatchObject({ mode: 'multi_instance', state: 'active', instanceLimit: 2, connectorIds: ['org.example.shopcart'], instances: [] });
  });

  it('register up to the limit, under concurrency, and only allowed connectors', async () => {
    const key = await createKey(owner, p.id, { name: 'host', mode: 'multi_instance', instanceLimit: 2, connectorIds: ['org.example.shopcart'] });
    const keys = [newInstanceKey(), newInstanceKey(), newInstanceKey(), newInstanceKey()];
    const results = await Promise.all(keys.map((ik) => register(api, key, ik, manifestA())));
    expect(results.filter((r) => r.status === 200)).toHaveLength(2);
    expect(results.filter((r) => errorCode(r) === 'INSTANCE_LIMIT_REACHED')).toHaveLength(2);
    expect((await keyDoc(key.id)).instances).toHaveLength(2);
    expect(await ConnectorInstance.countDocuments({ instanceKey: { $in: keys } })).toBe(2);
    const done = results.find((r) => r.status === 200);
    const ik = keys[results.indexOf(done)];
    await register(api, key, ik, manifestA()).expect(200);
    const other = await createKey(owner, p.id, { name: 'host2', mode: 'multi_instance', instanceLimit: 5, connectorIds: ['org.example.shopcart'] });
    expect(errorCode(await register(api, other, newInstanceKey(), manifestB()))).toBe('POLICY_VIOLATION');
    expect(errorCode(await register(api, other, ik, manifestA()))).toBe('INSTANCE_MISMATCH');
  });

  it('stop registering new instances when the policy is turned off', async () => {
    const key = await createKey(owner, p.id, { name: 'host3', mode: 'multi_instance', instanceLimit: 3, connectorIds: ['org.example.shopcart'] });
    await owner.patch(`/projects/${p.id}/connector-policy`, { credentials: { allowMultiInstance: false } }).expect(200);
    expect(errorCode(await register(api, key, newInstanceKey(), manifestA()))).toBe('POLICY_VIOLATION');
  });

  it('are refused on a plan without the feature', async () => {
    const small = await createAccount(api, { plan: 'pro' });
    const sp = await createProject(small);
    await steppedUp(small);
    await small.patch(`/projects/${sp.id}/connector-policy`, { credentials: { allowMultiInstance: true } }).expect(200);
    const res = await small.post(`/projects/${sp.id}/credentials`, { name: 'host', mode: 'multi_instance', instanceLimit: 2, connectorIds: ['org.example.shopcart'] });
    expect([res.status, errorCode(res)]).toEqual([402, 'PLAN_FEATURE_REQUIRED']);
  });
});

describe('server-side enforcement of grants', () => {
  it('uses only the calling instance\'s stored grant, after policy, never the v1 rows', async () => {
    const p = await fresh();
    const [ka, kb] = await Promise.all([v2Key(owner, p.id), v2Key(owner, p.id)]);
    const a = (await register(api, ka, newInstanceKey(), manifestA()).expect(200)).body.data;
    const onlyFull = manifestB();
    onlyFull.resources[0].capture = ['full'];
    const b = (await register(api, kb, newInstanceKey(), onlyFull).expect(200)).body.data;
    const ia = await ConnectorInstance.findOne({ publicId: a.instanceId });
    const ib = await ConnectorInstance.findOne({ publicId: b.instanceId });
    const ok = await connectors.requireGrant(ia, 'product', 'capture.after_only');
    expect(ok.grantDigest).toBe(a.grantDigests.product);
    expect(isTrusted(ok.grant, 'capture.after_only')).toBe(false);
    await expect(connectors.requireGrant(ib, 'product', 'capture.after_only')).rejects.toMatchObject({ status: 403, code: 'CAPABILITY_NOT_GRANTED' });
    await expect(connectors.requireGrant(ia, 'invoice', 'restore.fields')).rejects.toMatchObject({ code: 'CAPABILITY_NOT_GRANTED' });
    await owner.patch(`/projects/${p.id}/connector-policy`, { restore: { allowRecreate: false } }).expect(200);
    await expect(connectors.requireGrant(ia, 'product', 'restore.recreate')).rejects.toMatchObject({ code: 'CAPABILITY_NOT_GRANTED' });
    // A v2 registration gives v1 nothing: v1 restore planning still sees no handler.
    expect((await owner.get(`/projects/${p.id}/integrations`).expect(200)).body.data.resources).toEqual([]);
  });
});

describe('races found in review', () => {
  // The registration-versus-policy race is tested deterministically in connector-review.test.js.

  it('a key bound to an instance racing its revocation never holds the revoked instance', async () => {
    const p = await fresh();
    for (let round = 0; round < 3; round += 1) {
      const key = await v2Key(owner, p.id);
      const reg = (await register(api, key, newInstanceKey(), manifestA()).expect(200)).body.data;
      const [made, revokedRes] = await Promise.all([
        owner.post(`/projects/${p.id}/credentials`, { name: 'bound', mode: 'single_instance', bindTo: reg.instanceId }),
        owner.post(`/projects/${p.id}/connectors/${reg.instanceId}/revoke`),
      ]);
      expect(revokedRes.status).toBe(200);
      expect([201, 404]).toContain(made.status);
      const instance = await instanceDoc(reg.instanceId);
      expect(await ApiCredential.countDocuments({ instances: instance._id })).toBe(0);
      for (const id of [key.id, made.body.data?.id].filter(Boolean)) await owner.delete(`/projects/${p.id}/credentials/${id}`);
    }
  });

  it('an instance route refuses a protocol other than the one the instance registered with', async () => {
    const p = await fresh();
    const key = await v2Key(owner, p.id);
    const reg = (await register(api, key, newInstanceKey(), manifestA()).expect(200)).body.data;
    await ConnectorInstance.collection.updateOne({ publicId: reg.instanceId }, { $set: { protocol: '2.1' } });
    const res = await self(api, key, reg.instanceId);
    expect([res.status, errorCode(res), res.body.error.details]).toEqual([400, 'PROTOCOL_UNSUPPORTED', { supported: ['2.1'] }]);
  });

  it('enforcement refuses a revoked instance by itself', async () => {
    const p = await fresh();
    const key = await v2Key(owner, p.id);
    const reg = (await register(api, key, newInstanceKey(), manifestA()).expect(200)).body.data;
    await owner.post(`/projects/${p.id}/connectors/${reg.instanceId}/revoke`).expect(200);
    await expect(connectors.requireGrant(await ConnectorInstance.findOne({ publicId: reg.instanceId }), 'product', 'restore.fields')).rejects.toMatchObject({ code: 'INSTANCE_REVOKED' });
  });
});

describe('dashboard and documentation', () => {
  it('lists instances with grants for any member, and only owners change policy', async () => {
    await register(api, await v2Key(owner, project.id), newInstanceKey(), manifestA()).expect(200);
    const res = await owner.get(`/projects/${project.id}/connectors`).expect(200);
    expect(res.body.data.policy).toMatchObject({ revision: 1, restore: { maxLevel: 'atomic_cas', autoRetry: false }, credentials: { allowMultiInstance: false } });
    expect(res.body.data.instances.length).toBeGreaterThan(0);
    for (const i of res.body.data.instances) expect(i).not.toHaveProperty('instanceKey');
    const member = await createAccount(api);
    await ProjectMember.create({ project: (await keyDoc(project.credential.id)).project, user: member.user._id, role: 'member' });
    expect((await member.get(`/projects/${project.id}/connectors`).expect(200)).body.data.instances.length).toBe(res.body.data.instances.length);
    expect((await member.patch(`/projects/${project.id}/connector-policy`, { restore: { autoRetry: true } })).status).toBe(403);
    expect((await member.post(`/projects/${project.id}/connectors/${res.body.data.instances[0].id}/revoke`)).status).toBe(403);
    expect((await member.post(`/projects/${project.id}/credentials`, { name: 'x', mode: 'single_instance' })).status).toBe(403);
  });

  it('publishes the v2 route with its schema and security scheme', async () => {
    const doc = (await api.http.get('/api/openapi.json').expect(200)).body;
    const op = doc.paths['/connectors/register'];
    expect(op.servers).toEqual([{ url: '/api/v2' }]);
    expect(op.post.security).toEqual([{ signedRequestV2: [] }]);
    expect(op.post.requestBody.content['application/json'].schema.properties.manifest).toEqual({ $ref: '#/components/schemas/ConnectorManifest' });
    expect(doc.components.securitySchemes.signedRequestV2).toBeTruthy();
    expect(JSON.stringify(doc.components.schemas.ConnectorManifest)).not.toContain('"#/$defs/');
  });
});
