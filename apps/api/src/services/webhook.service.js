import http from 'node:http';
import https from 'node:https';
import dns from 'node:dns';
import net from 'node:net';
import shared from '@undo/shared';
import { Project, WebhookDelivery, WebhookEndpoint } from '../models/index.js';
import { env } from '../config/env.js';
import { SecretError, decryptSecret, encryptSecret, publicId, randomId } from '../utils/crypto.js';
import { logger } from '../config/logger.js';
import { badRequest, notFound } from '../utils/errors.js';
import { completeRequest, failRequest, leaseRequest, releaseLease, restoreInstruction } from './recovery.service.js';

const { HEADERS, isTimestampFresh, signWebhook, verifyWebhookResponse } = shared;
const TIMEOUT_MS = 10_000;
const MAX_RESPONSE_BYTES = 1024 * 1024;

// --------------------------------------------------------- SSRF protection

const privateRanges = new net.BlockList();
for (const [address, prefix] of [
  ['0.0.0.0', 8], ['10.0.0.0', 8], ['100.64.0.0', 10], ['127.0.0.0', 8], ['169.254.0.0', 16], ['172.16.0.0', 12],
  ['192.0.0.0', 24], ['192.168.0.0', 16], ['198.18.0.0', 15], ['224.0.0.0', 4], ['240.0.0.0', 4],
]) privateRanges.addSubnet(address, prefix, 'ipv4');
for (const [address, prefix] of [
  // The last four carry an IPv4 address inside (compatible, NAT64, 6to4, Teredo).
  ['fc00::', 7], ['fe80::', 10], ['fec0::', 10], ['ff00::', 8], ['::', 96], ['64:ff9b::', 32], ['2002::', 16], ['2001::', 32],
]) {
  privateRanges.addSubnet(address, prefix, 'ipv6');
}

export function isPrivateAddress(address) {
  const mapped = /^::ffff:(\d+\.\d+\.\d+\.\d+)$/i.exec(address)?.[1];
  const ip = mapped || address;
  const family = net.isIP(ip);
  if (!family) return true;
  // Any other IPv4-mapped spelling (for example ::ffff:7f00:1) is refused outright.
  if (!mapped && /^::ffff:/i.test(ip)) return true;
  return privateRanges.check(ip, family === 6 ? 'ipv6' : 'ipv4');
}

/**
 * DNS lookup that refuses private addresses. It runs when the socket is opened, so a host name
 * cannot pass a check and then resolve to something else.
 */
const guardedLookup = (hostname, options, callback) => {
  dns.lookup(hostname, { ...options, all: true }, (error, addresses) => {
    if (error) { callback(error); return; }
    if (!env.ALLOW_PRIVATE_WEBHOOKS && addresses.some((a) => isPrivateAddress(a.address))) {
      callback(new Error('The webhook host resolves to a private address'));
      return;
    }
    if (options.all) callback(null, addresses);
    else callback(null, addresses[0].address, addresses[0].family);
  });
};

export function assertWebhookUrl(value) {
  let url;
  try { url = new URL(value); } catch { throw badRequest('INVALID_WEBHOOK_URL', 'Enter a full URL, for example https://shop.example.com/undo/webhook'); }
  if (url.username || url.password) throw badRequest('INVALID_WEBHOOK_URL', 'The URL must not contain a user name or password');
  if (url.protocol !== 'https:' && !(env.ALLOW_PRIVATE_WEBHOOKS && url.protocol === 'http:')) throw badRequest('INVALID_WEBHOOK_URL', 'The URL must use https');
  const host = url.hostname.replace(/^\[|\]$/g, '');
  if (!env.ALLOW_PRIVATE_WEBHOOKS && (host === 'localhost' || (net.isIP(host) && isPrivateAddress(host)))) {
    throw badRequest('INVALID_WEBHOOK_URL', 'The URL must be reachable from the internet, not a private address');
  }
  return url.toString();
}

// ---------------------------------------------------------------- endpoint

/** Creates or updates the project's endpoint. The signing secret is returned only when new. */
export async function saveEndpoint(project, { url, enabled, rotateSecret }) {
  const existing = await WebhookEndpoint.findOne({ project: project._id });
  if (!existing && !url) throw badRequest('WEBHOOK_URL_REQUIRED', 'Enter the webhook URL first');
  const endpoint = existing || new WebhookEndpoint({ project: project._id });
  const nextUrl = url && assertWebhookUrl(url);
  if (nextUrl && nextUrl !== endpoint.url) { endpoint.url = nextUrl; endpoint.verifiedAt = undefined; }
  if (enabled !== undefined) endpoint.enabled = enabled;
  let secret = null;
  if (!existing || rotateSecret) {
    secret = `undo_whsec_${randomId(40)}`;
    endpoint.secretEncrypted = encryptSecret(secret, endpoint.publicId);
    endpoint.secretLast4 = secret.slice(-4);
    endpoint.verifiedAt = undefined;
  }
  await endpoint.save();
  return { endpoint, secret };
}

export const serializeEndpoint = (e) => e && ({
  id: e.publicId, url: e.url, enabled: e.enabled, secretLast4: e.secretLast4, verifiedAt: e.verifiedAt || null,
  lastDeliveryAt: e.lastDeliveryAt || null, lastDeliveryOk: e.lastDeliveryOk ?? null,
});

// ---------------------------------------------------------------- delivery

function post(target, body, headers) {
  return new Promise((resolve, reject) => {
    const url = new URL(target);
    const client = url.protocol === 'https:' ? https : http;
    // A literal IP address skips DNS, so it is checked here.
    const host = url.hostname.replace(/^\[|\]$/g, '');
    if (net.isIP(host) && !env.ALLOW_PRIVATE_WEBHOOKS && isPrivateAddress(host)) { reject(new Error('The webhook host is a private address')); return; }
    const request = client.request(url, {
      method: 'POST', lookup: guardedLookup, agent: false,
      headers: { 'content-type': 'application/json', 'content-length': Buffer.byteLength(body), 'user-agent': 'UNDO-Webhooks/1.0', ...headers },
    }, (response) => {
      const chunks = [];
      let size = 0;
      response.on('data', (chunk) => {
        size += chunk.length;
        if (size > MAX_RESPONSE_BYTES) request.destroy(new Error('The response is larger than 1 MB'));
        else chunks.push(chunk);
      });
      response.on('end', () => resolve({ status: response.statusCode, headers: response.headers, body: Buffer.concat(chunks).toString('utf8') }));
      response.on('error', reject);
    });
    // A total deadline. The socket timeout option only measures inactivity.
    const deadline = setTimeout(() => request.destroy(new Error(`No complete answer within ${TIMEOUT_MS / 1000} seconds`)), TIMEOUT_MS);
    request.on('close', () => clearTimeout(deadline));
    request.on('error', reject);
    request.end(body);
  });
}

/**
 * Sends one signed webhook and verifies the signed answer. Redirects are not followed.
 * Returns { ok, result, error, retryable, nothingSent }. nothingSent: the signing secret could not be
 * decrypted, so no request was made.
 */
async function deliver({ project, endpoint, type, data, attempt, recovery }) {
  const deliveryId = publicId('dlv');
  const started = Date.now();
  const outcome = { ok: false, retryable: true };
  let httpStatus;
  let secret;
  try {
    secret = decryptSecret(endpoint.secretEncrypted, endpoint.publicId);
  } catch (error) {
    if (!(error instanceof SecretError)) throw error;
    // A fault on UNDO's side, such as an encryption key removed too early. Nothing is sent, and the
    // attempt is recorded like any failed delivery, so a restore is never left waiting for an answer.
    logger.error({ project: project.publicId, endpoint: endpoint.publicId, code: error.code }, `Webhook signing secret cannot be read: ${error.message}. Add the missing key to ENCRYPTION_PREVIOUS_KEYS`);
    outcome.nothingSent = true;
    outcome.error = `UNDO could not read this webhook's signing secret (${error.code}). Nothing was sent`;
  }
  const timestamp = String(Math.floor(Date.now() / 1000));
  const body = JSON.stringify({ type, deliveryId, projectId: project.publicId, createdAt: new Date().toISOString(), ...data });
  if (!outcome.nothingSent) try {
    const response = await post(endpoint.url, body, {
      [HEADERS.delivery]: deliveryId, [HEADERS.timestamp]: timestamp,
      [HEADERS.signature]: signWebhook({ secret, deliveryId, timestamp, body }),
    });
    httpStatus = response.status;
    if (response.status !== 200) {
      outcome.error = `Your endpoint answered with HTTP ${response.status}`;
      outcome.retryable = response.status >= 500 || response.status === 429 || response.status === 408;
    } else if (!isTimestampFresh(response.headers[HEADERS.timestamp]) || !verifyWebhookResponse({
      secret, deliveryId, timestamp: response.headers[HEADERS.timestamp], body: response.body, signature: response.headers[HEADERS.signature],
    })) {
      outcome.error = 'The response was not signed correctly. Check the webhook signing secret';
      outcome.retryable = false;
    } else {
      const result = JSON.parse(response.body);
      if (typeof result?.status === 'string') {
        outcome.result = result;
        outcome.ok = true;
      } else {
        outcome.error = 'The signed answer does not contain a result with a "status"';
        outcome.retryable = false;
      }
    }
  } catch (error) {
    outcome.error = String(error.message).slice(0, 300);
  }
  await Promise.all([
    WebhookDelivery.create({
      publicId: deliveryId, project: project._id, endpoint: endpoint._id, recovery: recovery?._id, type, attempt,
      ok: outcome.ok, httpStatus, durationMs: Date.now() - started, error: outcome.error,
    }),
    WebhookEndpoint.updateOne({ _id: endpoint._id }, { $set: { lastDeliveryAt: new Date(), lastDeliveryOk: outcome.ok, ...(outcome.ok ? { verifiedAt: new Date() } : {}) } }),
  ]);
  return outcome;
}

export async function sendTestWebhook(project) {
  const endpoint = await WebhookEndpoint.findOne({ project: project._id }).select('+secretEncrypted');
  if (!endpoint) throw notFound('Webhook');
  const { ok, error, result } = await deliver({ project, endpoint, type: 'ping', data: {}, attempt: 1 });
  return { ok, error: error || null, resources: ok ? result.resources || [] : [] };
}

/** Job handler: delivers an approved restore. Throwing asks the queue to try again later. */
export async function deliverRestore({ recovery }, { attempt, isLastAttempt }) {
  const request = await leaseRequest({ _id: recovery }, { takeOver: true });
  if (!request) return; // cancelled or already finished
  const project = await Project.findOne({ _id: request.project, deletedAt: null });
  if (!project) { await failRequest(request, { _id: request.project, name: 'Deleted project' }, 'PROJECT_DELETED', 'The project was deleted'); return; }
  if (project.status === 'suspended') { await failRequest(request, project, 'PROJECT_SUSPENDED', 'The project was suspended before the restore was delivered. Nothing was sent'); return; }
  const endpoint = await WebhookEndpoint.findOne({ project: project._id, enabled: true }).select('+secretEncrypted');
  if (!endpoint) { await failRequest(request, project, 'NO_WEBHOOK', 'The webhook was removed or turned off'); return; }

  const outcome = await deliver({
    project, endpoint, type: 'restore.requested', data: { restore: restoreInstruction(request, project) }, attempt, recovery: request,
  });
  if (outcome.ok) { await completeRequest(request, project, outcome.result); return; }
  if (!outcome.retryable || isLastAttempt) {
    if (outcome.nothingSent) {
      await failRequest(request, project, 'WEBHOOK_SECRET_UNAVAILABLE', 'UNDO could not read the signing secret of this webhook, so nothing was sent and nothing was written. An administrator has to restore the missing encryption key. Then request the restore again');
    } else {
      await failRequest(request, project, 'DELIVERY_FAILED', `${outcome.error}. UNDO could not confirm whether anything was written, so check the live record`);
    }
    return;
  }
  await releaseLease(request, `${outcome.error}. Trying again`);
  throw new Error(outcome.error);
}
