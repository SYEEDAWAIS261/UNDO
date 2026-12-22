'use strict';

const crypto = require('node:crypto');
const { HEADERS, signRequest } = require('@undo/shared');
const { USER_AGENT } = require('./version');
const { UndoApiError, UndoNetworkError } = require('./errors');

const wait = (ms) => new Promise((resolve) => { setTimeout(resolve, ms); });

/** Signed HTTP transport with timeouts and retries. */
class HttpTransport {
  constructor({ baseUrl, publicKey, secretKey, timeoutMs, maxRetries, retryBaseMs, fetchImpl, logger }) {
    Object.assign(this, { publicKey, secretKey, timeoutMs, maxRetries, retryBaseMs, fetchImpl, logger });
    this.base = new URL(baseUrl);
    this.prefix = this.base.pathname.replace(/\/$/, '');
  }

  /**
   * `idempotent` must be true for a request to be retried. Every write the SDK sends either
   * carries an idempotency key or sets a final state, so repeating it has no second effect.
   */
  async request(method, path, { query, body, idempotent = method === 'GET' } = {}) {
    const search = new URLSearchParams(
      Object.entries(query || {}).filter(([, v]) => v !== undefined && v !== null).map(([k, v]) => [k, String(v)]),
    ).toString();
    const fullPath = `${this.prefix}${path}${search ? `?${search}` : ''}`;
    const payload = body === undefined ? '' : JSON.stringify(body);

    for (let attempt = 0; ; attempt += 1) {
      try {
        return await this.send(method, fullPath, payload);
      } catch (error) {
        if (!idempotent || !error.retryable || attempt >= this.maxRetries) throw error;
        const backoff = this.retryBaseMs * 2 ** attempt;
        const delay = error.retryAfterMs ?? backoff / 2 + Math.random() * (backoff / 2);
        this.logger.debug?.(`[undo] ${method} ${path} failed (${error.code}), retry ${attempt + 1} in ${Math.round(delay)}ms`);
        await wait(delay);
      }
    }
  }

  async send(method, fullPath, payload) {
    // A new timestamp and nonce per attempt: the server rejects a reused nonce as a replay.
    const timestamp = Math.floor(Date.now() / 1000);
    const nonce = crypto.randomBytes(16).toString('hex');
    let response;
    let text;
    try {
      response = await this.fetchImpl(new URL(fullPath, this.base.origin), {
        method,
        headers: {
          accept: 'application/json',
          ...(payload ? { 'content-type': 'application/json' } : {}),
          'user-agent': USER_AGENT,
          [HEADERS.key]: this.publicKey,
          [HEADERS.timestamp]: String(timestamp),
          [HEADERS.nonce]: nonce,
          [HEADERS.signature]: signRequest({ secret: this.secretKey, method, path: fullPath, timestamp, nonce, body: payload }),
        },
        ...(payload ? { body: payload } : {}),
        redirect: 'error',
        signal: AbortSignal.timeout(this.timeoutMs),
      });
      text = await response.text();
    } catch (error) {
      const timedOut = error.name === 'TimeoutError' || error.name === 'AbortError';
      throw new UndoNetworkError(timedOut ? `UNDO did not answer within ${this.timeoutMs}ms` : `Could not reach UNDO at ${this.base.origin}`, error);
    }

    let json;
    try { json = text ? JSON.parse(text) : {}; } catch { json = {}; }
    if (response.ok) return json;
    const retryAfter = Number(response.headers.get('retry-after'));
    throw new UndoApiError(json.error?.message || `UNDO answered with HTTP ${response.status}`, {
      code: json.error?.code || 'HTTP_ERROR',
      status: response.status,
      details: json.error?.details,
      requestId: json.error?.requestId,
      retryAfterMs: retryAfter > 0 ? Math.min(retryAfter, 30) * 1000 : undefined,
    });
  }
}

module.exports = { HttpTransport };
