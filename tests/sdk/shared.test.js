import { createRequire } from 'node:module';
import { describe, expect, it } from 'vitest';

const s = createRequire(import.meta.url)('@undo/shared');

describe('serialize', () => {
  it('converts dates, ids, bigints, maps and sets to JSON data', () => {
    const id = { toHexString: () => 'abc123' };
    expect(s.serialize({ d: new Date(0), id, n: 10n, m: new Map([['a', 1]]), set: new Set([1]), u: undefined, f() {} }))
      .toEqual({ d: '1970-01-01T00:00:00.000Z', id: 'abc123', n: '10', m: { a: 1 }, set: [1] });
  });

  it('refuses values that JSON would corrupt', () => {
    const loop = {}; loop.self = loop;
    for (const bad of [{ a: NaN }, { a: Infinity }, { a: Buffer.from('x') }, loop, JSON.parse('{"__proto__": {"x": 1}}'), { a: new Date('nope') }]) {
      expect(() => s.serialize(bad)).toThrow(s.SerializationError);
    }
  });

  it('allows the same object twice when it is not circular', () => {
    const shared = { x: 1 };
    expect(s.serialize({ a: shared, b: shared })).toEqual({ a: { x: 1 }, b: { x: 1 } });
  });
});

describe('diff', () => {
  it('finds nested changes and treats arrays as one value', () => {
    expect(s.diff({ a: { b: 1, c: 2 }, l: [1, 2] }, { a: { b: 1, c: 3 }, l: [2, 1] })).toEqual([
      { field: 'a.c', before: 2, after: 3 }, { field: 'l', before: [1, 2], after: [2, 1] },
    ]);
  });

  it('ignores key order', () => expect(s.diff({ a: { x: 1, y: 2 } }, { a: { y: 2, x: 1 } })).toEqual([]));

  it('applies and reverts to exactly the original state', () => {
    const before = { a: 1, n: { x: 1, y: { z: [1] } }, gone: null };
    const after = { a: 2, n: { x: 1, y: { z: [2], q: 1 } }, added: { deep: true } };
    const changes = JSON.parse(JSON.stringify(s.diff(before, after)));
    expect(s.applyChanges(before, changes)).toEqual(after);
    expect(s.revertChanges(after, changes)).toEqual(before);
  });

  it('cannot be used to reach a prototype', () => {
    expect(() => s.setPath({}, '__proto__.polluted', true)).toThrow();
    expect(() => s.setPath({}, 'constructor.prototype.x', true)).toThrow();
    expect({}.polluted).toBeUndefined();
  });
});

describe('redact', () => {
  it('removes secrets at any depth and reports where', () => {
    const { value, redacted } = s.redact({ passwordHash: 'x', api_key: 'x', user: { refreshToken: 'x', name: 'n' }, cards: [{ cardNumber: '4', last4: '1' }], tokenCount: 3, secretary: 'Ada' });
    expect(value).toEqual({ user: { name: 'n' }, cards: [{ last4: '1' }], tokenCount: 3, secretary: 'Ada' });
    expect(redacted).toEqual(['passwordHash', 'api_key', 'user.refreshToken', 'cards[0].cardNumber']);
    expect(s.isFieldIncomplete('cards', redacted)).toBe(true);
    expect(s.isFieldIncomplete('card', redacted)).toBe(false);
  });

  it('applies plain names everywhere and dotted names to one path', () => {
    expect(s.redact({ email: 1, a: { email: 1, phone: 2 }, phone: 3 }, ['email', 'a.phone']).value).toEqual({ a: {}, phone: 3 });
  });
});

describe('signing', () => {
  const base = { secret: 'k', method: 'POST', path: '/api/v1/events?x=1', timestamp: 100, nonce: 'n'.repeat(16), body: '{}' };
  it('changes with every signed part', () => {
    const signature = s.signRequest(base);
    expect(s.verifyRequestSignature({ ...base, signature })).toBe(true);
    for (const over of [{ secret: 'z' }, { method: 'GET' }, { path: '/other' }, { timestamp: 101 }, { nonce: 'm'.repeat(16) }, { body: '{ }' }]) {
      expect(s.verifyRequestSignature({ ...base, ...over, signature })).toBe(false);
    }
    expect(s.verifyRequestSignature({ ...base, signature: undefined })).toBe(false);
  });

  it('does not accept a webhook signature as a response signature', () => {
    const w = { secret: 'k', deliveryId: 'd', timestamp: '1', body: 'x' };
    expect(s.verifyWebhookResponse({ ...w, signature: s.signWebhook(w) })).toBe(false);
  });

  it('checks timestamps', () => {
    expect(s.isTimestampFresh(1000, 1200)).toBe(true);
    expect(s.isTimestampFresh(1000, 1301)).toBe(false);
    expect(s.isTimestampFresh('abc')).toBe(false);
  });
});
