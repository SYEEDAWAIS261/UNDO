import crypto from 'node:crypto';

/*
 * Time-based one-time passwords (RFC 6238, on HOTP of RFC 4226), as authenticator apps expect them:
 * HMAC-SHA1, 6 digits, 30-second steps. Built on node:crypto only.
 */

export const DIGITS = 6;
export const PERIOD_SECONDS = 30;
/** Steps accepted on each side of the current one, for clocks that are slightly off. */
export const WINDOW = 1;
const SECRET_BYTES = 20;
const ALPHABET = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';

export function base32Encode(buffer) {
  let bits = 0;
  let value = 0;
  let out = '';
  for (const byte of buffer) {
    value = (value << 8) | byte;
    bits += 8;
    while (bits >= 5) {
      out += ALPHABET[(value >>> (bits - 5)) & 31];
      bits -= 5;
    }
  }
  if (bits > 0) out += ALPHABET[(value << (5 - bits)) & 31];
  return out;
}

/** Accepts lower case, spaces and padding, as people copy keys. */
export function base32Decode(text) {
  const clean = String(text).toUpperCase().replace(/[\s=-]/g, '');
  let bits = 0;
  let value = 0;
  const bytes = [];
  for (const char of clean) {
    const index = ALPHABET.indexOf(char);
    if (index === -1) throw new Error('The key contains a character that is not base32');
    value = (value << 5) | index;
    bits += 5;
    if (bits >= 8) {
      bytes.push((value >>> (bits - 8)) & 255);
      bits -= 8;
    }
  }
  return Buffer.from(bytes);
}

export const generateSecret = () => base32Encode(crypto.randomBytes(SECRET_BYTES));

export const stepAt = (ms = Date.now()) => Math.floor(ms / 1000 / PERIOD_SECONDS);

/** The code for one time step (RFC 4226, section 5.3). `algorithm` exists for the RFC test vectors. */
export function codeAt(secret, step, { digits = DIGITS, algorithm = 'sha1' } = {}) {
  const key = Buffer.isBuffer(secret) ? secret : base32Decode(secret);
  const counter = Buffer.alloc(8);
  counter.writeBigUInt64BE(BigInt(step));
  const mac = crypto.createHmac(algorithm, key).update(counter).digest();
  const offset = mac[mac.length - 1] & 0x0f;
  const binary = mac.readUInt32BE(offset) & 0x7fffffff;
  return String(binary % 10 ** digits).padStart(digits, '0');
}

/** Spaces are allowed, as apps show codes in groups. Anything else that is not six digits is refused. */
export const normalizeCode = (code) => {
  const digits = String(code ?? '').replace(/\s/g, '');
  return new RegExp(`^\\d{${DIGITS}}$`).test(digits) ? digits : null;
};

/**
 * The time step a code belongs to, or null. Only steps after `afterStep` count, so a code that was
 * used once (or an older one) is never accepted again. Every candidate is compared in constant time.
 */
export function matchStep(secret, code, { now = Date.now(), afterStep = -1 } = {}) {
  const given = normalizeCode(code);
  if (!given) return null;
  const current = stepAt(now);
  let found = null;
  for (let step = current - WINDOW; step <= current + WINDOW; step += 1) {
    const expected = codeAt(secret, step);
    if (crypto.timingSafeEqual(Buffer.from(expected), Buffer.from(given)) && step > afterStep && found === null) found = step;
  }
  return found;
}

/** What authenticator apps read from the QR code. */
export function otpauthUrl({ secret, account, issuer }) {
  const label = encodeURIComponent(`${issuer}:${account}`);
  const params = new URLSearchParams({ secret, issuer, algorithm: 'SHA1', digits: String(DIGITS), period: String(PERIOD_SECONDS) });
  return `otpauth://totp/${label}?${params}`;
}
