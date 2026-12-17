import { gunzipSync, gzipSync } from 'node:zlib';

const COMPRESS_ABOVE_BYTES = 1024;

/**
 * Customer data is stored as encoded JSON, not as native BSON. Field names such as "$set" or
 * "a.b" are then inert, and large snapshots are compressed.
 */
export function encodePayload(value) {
  const json = JSON.stringify(value);
  if (Buffer.byteLength(json) <= COMPRESS_ABOVE_BYTES) return { encoding: 'json', data: Buffer.from(json) };
  return { encoding: 'gzip', data: gzipSync(json) };
}

export function decodePayload(payload) {
  if (!payload?.data) return null;
  const buffer = Buffer.isBuffer(payload.data) ? payload.data : Buffer.from(payload.data.buffer ?? payload.data);
  return JSON.parse((payload.encoding === 'gzip' ? gunzipSync(buffer) : buffer).toString('utf8'));
}
