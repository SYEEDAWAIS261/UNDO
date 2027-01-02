// Helpers for protocol v2 tests: v2-signed requests, approved M0 example manifests, v2 keys.
import crypto from 'node:crypto';
import { readFileSync } from 'node:fs';
import { codeAt, stepAt } from '../../apps/api/src/utils/totp.js';
import { Session } from '../../apps/api/src/models/index.js';
import { PASSWORD, shared } from './harness.js';

const EXAMPLES = new URL('../../docs/protocol/v2/examples/', import.meta.url);
export const example = (name) => JSON.parse(readFileSync(new URL(name, EXAMPLES), 'utf8'));
export const clone = (x) => structuredClone(x);

/** The approved manifests of the M0 negotiation examples. */
export const grantedExample = () => example('negotiation-granted.json');
export const downgradedExample = () => example('negotiation-downgraded.json');
export const manifestA = () => clone(grantedExample().request.manifest);
/** A second, independent connector with the same resource names as manifestA. */
export function manifestB() {
  const m = manifestA();
  m.connector = { id: 'org.example.warehouse', version: '1.2.0', displayName: 'Example warehouse', runtime: { language: 'node', name: 'undo-node', version: '2.0.0' } };
  return m;
}

export const newInstanceKey = () => crypto.randomBytes(18).toString('base64url'); // 24 characters
export const nonce = () => crypto.randomBytes(16).toString('hex');

/**
 * Sends a v2-signed request. `body` is an object (sent as JSON), a string or a Buffer (sent as is).
 * Overrides let a test break one part: headers, the signed instance line, timestamp, nonce, secret.
 */
export function v2(api, key, { method = 'POST', path = '/api/v2/connectors/register', instance, body, protocol = '2.0', signProtocol, signInstance, timestamp, useNonce, secret, headers = {}, contentType = 'application/json' } = {}) {
  const raw = body === undefined ? '' : (Buffer.isBuffer(body) || typeof body === 'string' ? body : JSON.stringify(body));
  const ts = String(timestamp ?? Math.floor(Date.now() / 1000));
  const n = useNonce ?? nonce();
  const signature = shared.signRequestV2({
    secret: secret ?? key.secretKey, method, path, timestamp: ts, nonce: n,
    protocol: signProtocol ?? protocol, instance: signInstance ?? instance, body: raw,
  });
  let r = api.http[method.toLowerCase()](path)
    .set('x-undo-key', key.publicKey).set('x-undo-timestamp', ts).set('x-undo-nonce', n).set('x-undo-signature', signature);
  if (protocol !== null) r = r.set('x-undo-protocol', protocol);
  if (instance !== null && instance !== undefined) r = r.set('x-undo-instance', instance);
  for (const [k, v] of Object.entries(headers)) r = r.set(k, v);
  if (raw !== '' || method !== 'GET') r = r.set('Content-Type', contentType);
  if (raw === '') return r;
  // superagent would otherwise serialize a Buffer sent as application/json into {"type":"Buffer",...}.
  return r.serialize((x) => x).send(raw);
}

/** A registration body and request for `manifest` under `instanceKey`. */
export const registration = (instanceKey, manifest, supported = ['2.0']) => ({ protocol: { supported }, instanceKey, manifest });
export const register = (api, key, instanceKey, manifest, options = {}) => v2(api, key, {
  instance: `register:${instanceKey}`, body: registration(instanceKey, manifest, options.supported), ...options,
});
export const self = (api, key, instanceId, options = {}) => v2(api, key, { method: 'GET', path: '/api/v2/connectors/self', instance: instanceId, ...options });

/** Signs a v1 request, as the v1 SDK does. */
export function v1(api, key, { method = 'GET', path = '/api/v1/integrations/ping', body, timestamp, useNonce } = {}) {
  const raw = body === undefined ? '' : JSON.stringify(body);
  const ts = String(timestamp ?? Math.floor(Date.now() / 1000));
  const n = useNonce ?? nonce();
  const signature = shared.signRequest({ secret: key.secretKey, method, path, timestamp: ts, nonce: n, body: raw });
  let r = api.http[method.toLowerCase()](path).set('x-undo-key', key.publicKey).set('x-undo-timestamp', ts).set('x-undo-nonce', n).set('x-undo-signature', signature);
  if (raw) r = r.set('Content-Type', 'application/json').send(raw);
  return r;
}

/** Creates a key through the dashboard API. */
export async function createKey(account, projectId, body) {
  const res = await account.post(`/projects/${projectId}/credentials`, { name: 'Connector', ...body });
  if (res.status !== 201) throw new Error(JSON.stringify(res.body));
  return res.body.data;
}
export const v2Key = (account, projectId, extra = {}) => createKey(account, projectId, { mode: 'single_instance', ...extra });

/**
 * Turns on two-factor for the account and marks its sessions as freshly stepped up, which is the
 * state requireFreshStepUp reads. (Codes work once, so a second real code would need the next step.)
 */
export async function steppedUp(account) {
  const { secret } = (await account.post('/me/two-factor/setup', { password: PASSWORD }).expect(200)).body.data;
  await account.post('/me/two-factor/confirm', { code: codeAt(secret, stepAt()) }).expect(200);
  await Session.updateMany({ user: account.user._id }, { $set: { stepUpAt: new Date() } });
  return account;
}
