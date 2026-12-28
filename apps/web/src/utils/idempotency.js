import { useRef } from 'react';

/** A random key for one request, made in the browser. */
export function newIdempotencyKey() {
  if (globalThis.crypto?.randomUUID) return `web_${globalThis.crypto.randomUUID()}`;
  const bytes = new Uint8Array(16);
  globalThis.crypto.getRandomValues(bytes);
  return `web_${Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('')}`;
}

/**
 * One key per request that may be sent again. `keyFor(what)` gives the same key for the same
 * `what` until `done()`: pressing the button again after an error, such as 503
 * WRITE_NOT_CONFIRMED, retries that request instead of making a second one. Asking for something
 * else, or a success, starts a new key.
 */
export function useIdempotencyKey() {
  const current = useRef(null);
  return {
    keyFor(what) {
      const signature = JSON.stringify(what ?? null);
      if (!current.current || current.current.signature !== signature) current.current = { signature, key: newIdempotencyKey() };
      return current.current.key;
    },
    done() { current.current = null; },
  };
}
