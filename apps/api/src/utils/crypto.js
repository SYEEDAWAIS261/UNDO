import crypto from 'node:crypto';
import { env } from '../config/env.js';

const ALPHABET = '0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz';

/** Unbiased random base62 string. 32 characters carry about 190 bits. */
export function randomId(length = 20) {
  let out = '';
  while (out.length < length) {
    for (const byte of crypto.randomBytes(length)) {
      if (byte < 248 && out.length < length) out += ALPHABET[byte % 62];
    }
  }
  return out;
}

export const publicId = (prefix) => `${prefix}_${randomId(20)}`;
export const newToken = () => crypto.randomBytes(32).toString('base64url');
export const hashToken = (token) => crypto.createHash('sha256').update(token).digest('hex');

/*
 * Secrets that UNDO must be able to read again (API secret keys, webhook signing secrets) are
 * encrypted with AES-256-GCM. HMAC verification needs the original secret, so a hash is not possible.
 *
 * Stored formats:
 *   v2.<keyId>.<iv>.<tag>.<data>   written by this version; keyId names the key that encrypted it
 *   v1.<iv>.<tag>.<data>           written before key rotation existed; still read
 *
 * keyId is derived from the key with a one-way hash, so it identifies a key without revealing it.
 * `context` (the record's public id) is authenticated with the data: a ciphertext copied onto another
 * record does not decrypt.
 */

/** Errors carry a code and identifiers only, never a key, a secret or a ciphertext. */
export class SecretError extends Error {
  constructor(code, message) {
    super(message);
    this.name = 'SecretError';
    this.code = code;
  }
}

export const keyIdOf = (keyHex) => crypto.createHash('sha256').update(`undo-encryption-key-id\n${keyHex.toLowerCase()}`).digest('hex').slice(0, 12);

function gcm(mode, key, iv, context) {
  const make = mode === 'encrypt' ? crypto.createCipheriv : crypto.createDecipheriv;
  return make('aes-256-gcm', key, iv).setAAD(Buffer.from(context));
}

function seal(key, plain, context) {
  const iv = crypto.randomBytes(12);
  const cipher = gcm('encrypt', key, iv, context);
  const data = Buffer.concat([cipher.update(plain, 'utf8'), cipher.final()]);
  return [iv.toString('base64'), cipher.getAuthTag().toString('base64'), data.toString('base64')];
}

function open(key, [iv, tag, data], context) {
  const decipher = gcm('decrypt', key, Buffer.from(iv, 'base64'), context).setAuthTag(Buffer.from(tag, 'base64'));
  return Buffer.concat([decipher.update(Buffer.from(data, 'base64')), decipher.final()]).toString('utf8');
}

function parse(stored) {
  const parts = typeof stored === 'string' ? stored.split('.') : [];
  if (parts[0] === 'v2' && parts.length === 5 && /^[0-9a-f]{12}$/.test(parts[1])) return { format: 'v2', keyId: parts[1], body: parts.slice(2) };
  if (parts[0] === 'v1' && parts.length === 4) return { format: 'v1', keyId: null, body: parts.slice(1) };
  return { format: 'unknown', keyId: null, body: null };
}

/**
 * A set of keys: one current key that encrypts, and previous keys that are only read.
 * @param {{ current: string, previous?: string[] }} keys hex strings of 32 bytes
 */
export function createKeyRing({ current, previous = [] }) {
  const entries = [current, ...previous].map((hex) => ({ id: keyIdOf(hex), key: Buffer.from(hex, 'hex') }));
  if (entries.some((k) => k.key.length !== 32)) throw new SecretError('INVALID_KEY', 'Every encryption key must be 32 bytes');
  if (new Set(entries.map((k) => k.id)).size !== entries.length) throw new SecretError('INVALID_KEY', 'The same encryption key is listed twice');
  const [active] = entries;
  const byId = new Map(entries.map((k) => [k.id, k]));

  /** Which key a stored value needs. For v1 values the key is found by trying each one. */
  function inspect(stored, context) {
    const parsed = parse(stored);
    if (parsed.format === 'v2') return { format: 'v2', keyId: parsed.keyId, known: byId.has(parsed.keyId), current: parsed.keyId === active.id };
    if (parsed.format === 'v1') {
      const match = context === undefined ? null : entries.find((k) => { try { open(k.key, parsed.body, context); return true; } catch { return false; } });
      return { format: 'v1', keyId: match?.id || null, known: Boolean(match), current: false };
    }
    return { format: 'unknown', keyId: null, known: false, current: false };
  }

  function decrypt(stored, context) {
    const parsed = parse(stored);
    if (parsed.format === 'v2') {
      const entry = byId.get(parsed.keyId);
      if (!entry) throw new SecretError('KEY_NOT_CONFIGURED', `The key ${parsed.keyId} that encrypted this secret is not configured`);
      try { return open(entry.key, parsed.body, context); } catch { throw new SecretError('DECRYPT_FAILED', `The secret does not decrypt with key ${parsed.keyId}`); }
    }
    if (parsed.format === 'v1') {
      for (const entry of entries) {
        try { return open(entry.key, parsed.body, context); } catch { /* try the next key */ }
      }
      throw new SecretError('DECRYPT_FAILED', 'The secret does not decrypt with any configured key');
    }
    throw new SecretError('UNKNOWN_FORMAT', 'The stored secret has an unknown format');
  }

  return {
    currentKeyId: active.id,
    keyIds: entries.map((k) => k.id),
    encrypt: (plain, context) => ['v2', active.id, ...seal(active.key, plain, context)].join('.'),
    /** The format older UNDO versions read. Only for going back to such a version. */
    encryptLegacy: (plain, context) => ['v1', ...seal(active.key, plain, context)].join('.'),
    decrypt,
    inspect,
  };
}

export const keyRing = createKeyRing(env.encryptionKeys);
export const encryptSecret = (plain, context) => keyRing.encrypt(plain, context);
export const decryptSecret = (stored, context) => keyRing.decrypt(stored, context);
