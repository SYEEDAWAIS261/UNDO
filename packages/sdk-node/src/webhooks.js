'use strict';

const { HEADERS, isTimestampFresh, signWebhookResponse, verifyWebhookSignature } = require('@undo/shared');
const { UndoValidationError } = require('./errors');

const header = (headers, name) => (typeof headers.get === 'function' ? headers.get(name) : headers[name] ?? headers[name.toLowerCase()]);

/**
 * Checks that a webhook came from UNDO, is recent and was not modified.
 *
 * @param {object} input
 * @param {string|Buffer} input.rawBody the body exactly as received, before JSON parsing
 * @param {object} input.headers
 * @param {string} input.secret the endpoint's signing secret (undo_whsec_...)
 * @returns the parsed payload
 * @throws {UndoValidationError} when any check fails
 */
function verifyWebhook({ rawBody, headers, secret, toleranceSeconds }) {
  if (!secret) throw new UndoValidationError('A webhook signing secret is required');
  if (typeof rawBody !== 'string' && !Buffer.isBuffer(rawBody)) {
    throw new UndoValidationError('rawBody must be the unparsed request body. Use express.raw() on this route');
  }
  const deliveryId = header(headers, HEADERS.delivery);
  const timestamp = header(headers, HEADERS.timestamp);
  const signature = header(headers, HEADERS.signature);
  if (!deliveryId || !timestamp || !signature) throw new UndoValidationError('Missing UNDO signature headers');
  if (!isTimestampFresh(timestamp, undefined, toleranceSeconds)) throw new UndoValidationError('The webhook timestamp is outside the allowed window');
  if (!verifyWebhookSignature({ secret, deliveryId, timestamp, body: rawBody, signature })) {
    throw new UndoValidationError('The webhook signature is not valid');
  }
  const payload = JSON.parse(rawBody.toString());
  if (payload.deliveryId !== deliveryId) throw new UndoValidationError('The delivery id does not match the payload');
  return payload;
}

function signedResponse(secret, deliveryId, result) {
  const body = JSON.stringify(result);
  const timestamp = String(Math.floor(Date.now() / 1000));
  return {
    body,
    headers: {
      'content-type': 'application/json',
      [HEADERS.delivery]: deliveryId,
      [HEADERS.timestamp]: timestamp,
      [HEADERS.signature]: signWebhookResponse({ secret, deliveryId, timestamp, body }),
    },
  };
}

module.exports = { verifyWebhook, signedResponse };
