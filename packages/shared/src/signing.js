'use strict';

const crypto = require('node:crypto');

/*
 * Every server-to-server message carries an HMAC-SHA256 signature over:
 *   a context string   so a signature made for one purpose cannot be reused for another
 *   the destination    method and path, or the delivery id
 *   a timestamp        limits how long a captured message stays usable
 *   a nonce or id      lets the receiver reject a replay inside that time window
 *   the body hash      detects any modification
 */

const HEADERS = Object.freeze({
  key: 'x-undo-key',
  timestamp: 'x-undo-timestamp',
  nonce: 'x-undo-nonce',
  signature: 'x-undo-signature',
  delivery: 'x-undo-delivery',
  /** Protocol v2 only, and signed: stops a header-stripping downgrade and cross-instance replay. */
  protocol: 'x-undo-protocol',
  instance: 'x-undo-instance',
});

const MAX_CLOCK_SKEW_SECONDS = 300;

const sha256Hex = (data) => crypto.createHash('sha256').update(data ?? '').digest('hex');

function hmac(secret, parts) {
  return `v1=${crypto.createHmac('sha256', secret).update(parts.join('\n')).digest('hex')}`;
}

function safeEqual(a, b) {
  const bufA = Buffer.from(String(a ?? ''));
  const bufB = Buffer.from(String(b ?? ''));
  return bufA.length === bufB.length && crypto.timingSafeEqual(bufA, bufB);
}

function isTimestampFresh(timestamp, nowSeconds = Math.floor(Date.now() / 1000), tolerance = MAX_CLOCK_SKEW_SECONDS) {
  if (!/^\d{1,12}$/.test(String(timestamp ?? ''))) return false;
  return Math.abs(nowSeconds - Number(timestamp)) <= tolerance;
}

/** Customer to UNDO. `path` includes the query string, exactly as sent. */
function signRequest({ secret, method, path, timestamp, nonce, body }) {
  return hmac(secret, ['undo-request-v1', method.toUpperCase(), path, String(timestamp), nonce, sha256Hex(body)]);
}
const verifyRequestSignature = ({ signature, ...rest }) => safeEqual(signature, signRequest(rest));

/** UNDO to customer. */
function signWebhook({ secret, deliveryId, timestamp, body }) {
  return hmac(secret, ['undo-webhook-v1', deliveryId, String(timestamp), sha256Hex(body)]);
}
const verifyWebhookSignature = ({ signature, ...rest }) => safeEqual(signature, signWebhook(rest));

/** The customer's answer to a webhook. Bound to the delivery it answers. */
function signWebhookResponse({ secret, deliveryId, timestamp, body }) {
  return hmac(secret, ['undo-webhook-response-v1', deliveryId, String(timestamp), sha256Hex(body)]);
}
const verifyWebhookResponse = ({ signature, ...rest }) => safeEqual(signature, signWebhookResponse(rest));

/*
 * Protocol v2 (docs/protocol/v2/07 section 2). The same construction with prefix v2= and two more
 * signed lines: the protocol version and the instance line, which is `cin_<id>` or, on the
 * registration route only, `register:<instanceKey>`. The v1 functions above are unchanged.
 */
function hmacV2(secret, parts) {
  return `v2=${crypto.createHmac('sha256', secret).update(parts.join('\n')).digest('hex')}`;
}

function signRequestV2({ secret, method, path, timestamp, nonce, protocol, instance, body }) {
  return hmacV2(secret, ['undo-request-v2', method.toUpperCase(), path, String(timestamp), nonce, protocol, instance, sha256Hex(body)]);
}
const verifyRequestSignatureV2 = ({ signature, ...rest }) => safeEqual(signature, signRequestV2(rest));

function signWebhookV2({ secret, deliveryId, timestamp, protocol, projectId, instanceId, body }) {
  return hmacV2(secret, ['undo-webhook-v2', deliveryId, String(timestamp), protocol, projectId, instanceId, sha256Hex(body)]);
}
const verifyWebhookSignatureV2 = ({ signature, ...rest }) => safeEqual(signature, signWebhookV2(rest));

function signWebhookResponseV2({ secret, deliveryId, timestamp, protocol, instanceId, body }) {
  return hmacV2(secret, ['undo-webhook-response-v2', deliveryId, String(timestamp), protocol, instanceId, sha256Hex(body)]);
}
const verifyWebhookResponseV2 = ({ signature, ...rest }) => safeEqual(signature, signWebhookResponseV2(rest));

module.exports = {
  HEADERS, MAX_CLOCK_SKEW_SECONDS, sha256Hex, isTimestampFresh,
  signRequest, verifyRequestSignature, signWebhook, verifyWebhookSignature, signWebhookResponse, verifyWebhookResponse,
  signRequestV2, verifyRequestSignatureV2, signWebhookV2, verifyWebhookSignatureV2, signWebhookResponseV2, verifyWebhookResponseV2,
};
