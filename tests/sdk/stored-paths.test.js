// Paths of skipped, private and redacted parts of records, and the obligations of a restore.
// The SDK and the server use exactly these functions, so their meaning is pinned here.
import { createRequire } from 'node:module';
import { describe, expect, it } from 'vitest';

const require = createRequire(import.meta.url);
const shared = require('@undo/shared');
const { removePaths, removeBelow, normalizePath, isSafeSkipPath, isWithin, plain, overlaps, buildObligations, isRedacted, redact, redactedPaths, serialize } = shared;

describe('removePaths', () => {
  it('P1 removes a key from every item of a list and says so', () => {
    const out = removePaths({ images: [{ id: 1, url: 'a' }, { id: 2, url: 'b' }] }, ['images[].id']);
    expect(out).toEqual({ value: { images: [{ url: 'a' }, { url: 'b' }] }, matched: ['images[].id'] });
  });

  it('P2 needs "[]" to enter a list, and does not use it on an object', () => {
    expect(removePaths({ images: [{ id: 1 }] }, ['images.id'])).toEqual({ value: { images: [{ id: 1 }] }, matched: [] });
    expect(removePaths({ images: { id: 1 } }, ['images[].id'])).toEqual({ value: { images: { id: 1 } }, matched: [] });
    expect(removePaths({ images: { id: 1 } }, ['images[]'])).toEqual({ value: { images: { id: 1 } }, matched: [] });
  });

  it('P3 handles nested lists and nested objects, and never changes its input', () => {
    const input = { a: [{ b: [{ c: 1, d: 2 }, { c: 3 }] }], profile: { internalId: 'x', name: 'n' } };
    const copy = structuredClone(input);
    expect(removePaths(input, ['a[].b[].c', 'profile.internalId']).value).toEqual({ a: [{ b: [{ d: 2 }, {}] }], profile: { name: 'n' } });
    expect(input).toEqual(copy);
  });

  it('removes below a field, given the field\'s own value', () => {
    expect(removeBelow([{ id: 1, url: 'a' }], 'images', ['images[].id', 'price'])).toEqual({ value: [{ url: 'a' }], matched: ['images[].id'] });
    expect(removeBelow({ internalId: 1, n: 2 }, 'profile', ['profile.internalId']).value).toEqual({ n: 2 });
    expect(removeBelow({ ram: '8' }, 'specs', ['specs']).matched).toEqual([]); // the field itself is not "below"
  });

  it('throws on an unsafe path rather than ignoring it', () => {
    expect(() => removePaths({}, ['__proto__.x'])).toThrow(/Unsafe/);
  });
});

describe('path grammar', () => {
  it('P4 refuses unsafe and malformed paths', () => {
    for (const bad of ['$x', 'a.$b', '__proto__', 'constructor.x', 'a..b', '.a', 'a.', 'images[0]', 'a[]b', 'a[', 'a]', '', 'x'.repeat(513)]) {
      expect(isSafeSkipPath(bad), bad).toBe(false);
    }
    for (const good of ['price', 'images[].id', 'a[].b[].c', 'profile.internalId', 'specs.ram']) expect(isSafeSkipPath(good), good).toBe(true);
  });

  it('turns the index forms that redact() reports into "[]"', () => {
    expect(normalizePath('images[3].secret')).toBe('images[].secret');
    expect(normalizePath('images.3.secret')).toBe('images[].secret');
    expect(normalizePath('a[0].b[12].c')).toBe('a[].b[].c');
    expect(normalizePath('$bad')).toBeNull();
    const red = redact({ images: [{ secret: 1, u: 2 }, { secret: 3 }] }, ['secret']);
    expect(redactedPaths(red.redacted)).toEqual(['images[].secret']);
  });

  it('P5 matches parents at segment boundaries only', () => {
    expect(isWithin('images[].id', 'images')).toBe(true);
    expect(isWithin('imagesX.id', 'images')).toBe(false);
    expect(isWithin('profile.internalId', 'profile')).toBe(true);
    expect(isWithin('profile.ab', 'profile.a')).toBe(false);
    expect(isWithin('price', 'price')).toBe(true);
    expect(plain('a[].b[].c')).toBe('a.b.c');
    expect(overlaps('images', 'images[].secret')).toBe(true);
    expect(overlaps('price', 'images')).toBe(false);
  });
});

describe('obligations', () => {
  it('lists what a fields restore must prove, with the location of each piece of evidence', () => {
    const changes = [{ field: 'price' }, { field: 'images' }, { field: 'finalPrice' }];
    expect(buildObligations({ mode: 'fields', changes, skipped: ['finalPrice', 'images[].id'] })).toEqual([
      { check: 'equals_requested', field: 'price', location: 'price' },
      { check: 'equals_requested', field: 'images', location: 'images' },
      { check: 'absent', field: 'images[].id', location: 'images' },
      { check: 'unchanged', field: 'finalPrice', location: 'finalPrice' },
    ]);
  });

  it('lists what a recreate must prove: every stored key, and each skipped path absent', () => {
    const record = { name: 'A', finalPrice: 9, images: [{ id: 'x', url: 'u' }], secret: 's' };
    expect(buildObligations({ mode: 'recreate', record, skipped: ['finalPrice', 'images[].id'], privatePaths: ['secret'] })).toEqual([
      { check: 'equals_requested', field: 'name', location: 'name' },
      { check: 'equals_requested', field: 'images', location: 'images' },
      { check: 'absent', field: 'finalPrice', location: 'finalPrice' },
      { check: 'absent', field: 'images[].id', location: 'images' },
    ]);
  });

  it('marks an obligation as redacted when anything at or inside or around its location was removed', () => {
    const o = { check: 'equals_requested', field: 'images', location: 'images' };
    expect(isRedacted(o, ['images[].secret'])).toBe(true);
    expect(isRedacted(o, ['images'])).toBe(true);
    expect(isRedacted(o, ['imagesX'])).toBe(false);
    expect(isRedacted(o, [])).toBe(false);
  });
});

describe('serialize', () => {
  it('reads a Mongoose-like document without virtuals, getters or transform', () => {
    const seen = [];
    const doc = { toObject: (options) => { seen.push(options); return { price: 1 }; } };
    expect(serialize(doc)).toEqual({ price: 1 });
    expect(seen[0]).toMatchObject({ virtuals: false, getters: false, transform: false, depopulate: true, flattenMaps: true });
  });
});
