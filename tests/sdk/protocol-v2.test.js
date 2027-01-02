// Protocol v2 foundation in @undo/shared, checked against the approved M0 golden vectors
// (tests/conformance/vectors/*.v2.proposed.json). v1 signing and serialization must be unchanged.
import { createRequire } from 'node:module';
import { readFileSync, readdirSync } from 'node:fs';
import { describe, expect, it } from 'vitest';

const s = createRequire(import.meta.url)('@undo/shared');
const vectors = (name) => JSON.parse(readFileSync(new URL(`../conformance/vectors/${name}.json`, import.meta.url), 'utf8'));
const bytesOf = (input) => (input.hex !== undefined ? Buffer.from(input.hex, 'hex') : input.base64 !== undefined ? Buffer.from(input.base64, 'base64') : Buffer.from(input.text, 'utf8'));
const errorOf = (fn) => { try { fn(); return null; } catch (e) { return e; } };

describe('v2 signing vectors', () => {
  const suite = vectors('signing.v2.proposed');
  it.each(suite.cases.map((c) => [c.id, c]))('%s', (_id, c) => {
    const { secretRef, ...input } = c.input;
    const fn = s[c.fn];
    expect(typeof fn).toBe('function');
    expect(fn({ ...input, secret: suite.secrets[secretRef] })).toBe(c.expect);
    if (c.bodySha256) expect(s.sha256Hex(c.input.body)).toBe(c.bodySha256);
    const verify = s[c.fn.replace(/^sign/, 'verify').replace('RequestV2', 'RequestSignatureV2').replace(/^verifyWebhookV2$/, 'verifyWebhookSignatureV2')];
    expect(verify({ ...input, secret: suite.secrets[secretRef], signature: c.expect })).toBe(true);
    expect(verify({ ...input, secret: suite.secrets[secretRef], signature: c.expect.replace(/.$/, (ch) => (ch === '0' ? '1' : '0')) })).toBe(false);
  });

  it('a v1 signature is not a v2 signature, and v1 signing is unchanged', () => {
    const v1 = vectors('signing.v1');
    for (const c of v1.cases.filter((x) => x.fn === 'signRequest')) {
      const { secretRef, ...input } = c.input;
      expect(s.signRequest({ ...input, secret: v1.secrets[secretRef] })).toBe(c.expect);
      expect(s.verifyRequestSignatureV2({ ...input, protocol: '2.0', instance: 'cin_test00000000000000000001', secret: v1.secrets[secretRef], signature: c.expect })).toBe(false);
    }
  });
});

describe('canonical JSON and digest vectors (RFC 8785, 07 section 5)', () => {
  it.each(vectors('canonical-json.v2.proposed').cases.map((c) => [c.id, c]))('%s', (_id, c) => {
    const parse = () => (c.input !== undefined ? c.input : s.parseStrictJson(Buffer.from(c.inputJson, 'utf8'), { topLevel: 'any' }));
    if (c.expectError) { expect(errorOf(() => s.jcs(parse()))?.code).toBe(c.expectError); return; }
    const digest = /^digest\((\w+)\)/.exec(c.fn);
    expect(digest ? s.digests[digest[1]](parse()) : s.jcs(parse())).toBe(c.expect);
  });

  it('is not v1 canonicalJson, which v1 keeps for its own hashes', () => {
    const value = { b: 1, 10: 'x', 2: 'y', a: [3, { z: 1, y: 2 }] };
    expect(s.jcs(value)).toBe('{"10":"x","2":"y","a":[3,{"y":2,"z":1}],"b":1}');
    expect(s.canonicalJson(value)).not.toBe(s.jcs(value));
  });

  it('refuses what is not JSON data instead of dropping it', () => {
    for (const bad of [{ a: undefined }, { a: NaN }, { a: Infinity }, { a: 2 ** 53 }, { a: () => 1 }, new Date(0), { a: '\ud800' }]) {
      expect(errorOf(() => s.jcs(bad))).toBeInstanceOf(s.ProtocolInputError);
    }
  });

  it('separates digest types and rejects unknown ones', () => {
    const v = { a: 1 };
    expect(s.typedDigest('manifest', v)).not.toBe(s.typedDigest('grant', v));
    expect(() => s.typedDigest('other', v)).toThrow(TypeError);
  });
});

describe('number profile UNDO-NUM-1', () => {
  it.each(vectors('numbers.v2.proposed').cases.map((c) => [c.id, c]))('%s', (_id, c) => {
    if (c.expectError) { expect(errorOf(() => s.checkNumberToken(c.token))?.code).toBe(c.expectError); return; }
    expect(s.jcs(s.checkNumberToken(c.token))).toBe(c.expect);
  });
});

describe('JSON input rules J1–J6', () => {
  it.each(vectors('json-input.v2.proposed').cases.map((c) => [c.id, c]))('%s', (_id, c) => {
    const run = () => {
      const value = s.parseStrictJson(bytesOf(c.input));
      if (c.rule === 'J6 record rule') for (const e of value.events || []) for (const k of ['before', 'after']) if (k in e) s.checkRecordDepth(e[k], `/events/0/${k}`);
      return value;
    };
    if (c.expectError) { expect(errorOf(run)?.code).toBe(c.expectError); return; }
    const value = run();
    if (c.expect !== 'accepted') expect(s.jcs(value)).toBe(c.expect);
  });

  it('names the JSON pointer of a failure, never the value', () => {
    const e = errorOf(() => s.parseStrictJson(Buffer.from('{"a":{"b/c":[1,{"x":1,"x":2}]}}')));
    expect(e).toMatchObject({ code: 'DUPLICATE_KEY', pointer: '/a/b~1c/1/x' });
    expect(errorOf(() => s.parseStrictJson(Buffer.from('{"secret":1e400}')))).toMatchObject({ code: 'NUMBER_OUT_OF_RANGE', pointer: '/secret' });
    expect(errorOf(() => s.parseStrictJson(Buffer.from('{"k":{"constructor":1}}')))).toMatchObject({ code: 'FORBIDDEN_KEY', pointer: '/k/constructor' });
    expect(String(errorOf(() => s.parseStrictJson(Buffer.from('{"token":"\\ud800"}'))).message)).toBe('LONE_SURROGATE');
  });

  it('never runs setters or reaches the prototype', () => {
    const value = s.parseStrictJson(Buffer.from('{"a":{"toString":1,"hasOwnProperty":2}}'));
    expect(Object.getPrototypeOf(value.a)).toBe(Object.prototype);
    expect(Object.keys(value.a)).toEqual(['toString', 'hasOwnProperty']);
    expect({}.polluted).toBeUndefined();
  });

  it('refuses a byte-order mark, invalid UTF-8, non-objects and trailing data', () => {
    for (const bad of [Buffer.from([0xef, 0xbb, 0xbf, 0x7b, 0x7d]), Buffer.from([0x7b, 0x22, 0xff, 0x22, 0x3a, 0x31, 0x7d]), Buffer.from('[1]'), Buffer.from('{} {}'), Buffer.from('{"a":1,}'), Buffer.from(''), Buffer.from('{"a":01}')]) {
      expect(['INVALID_JSON', 'INVALID_NUMBER']).toContain(errorOf(() => s.parseStrictJson(bad))?.code);
    }
    expect(() => s.parseStrictJson('{"a":1}')).toThrow(TypeError);
  });

  it('counts body depth with the body itself at 1', () => {
    const nest = (n) => `${'{"a":'.repeat(n - 1)}{}${'}'.repeat(n - 1)}`;
    expect(errorOf(() => s.parseStrictJson(Buffer.from(nest(40))))).toBeNull();
    expect(errorOf(() => s.parseStrictJson(Buffer.from(nest(41))))?.code).toBe('TOO_DEEP');
    expect(s.containerDepth({ a: [{ b: 1 }] })).toBe(3);
  });
});

describe('schema checker', () => {
  it('fails closed on keywords outside the supported subset', () => {
    expect(() => s.compileSchema({ type: 'object', unevaluatedProperties: false })).toThrow(/not supported/);
    expect(() => s.compileSchema({ $ref: 'other.json#/x' })).toThrow(/same schema/);
    expect(() => s.compileSchema({ items: [{ type: 'string' }] })).toThrow(/Tuple/);
  });

  it('reports the pointer and keyword of the first failure', () => {
    const check = s.compileSchema({
      type: 'object', required: ['a'], additionalProperties: false,
      properties: { a: { type: 'array', items: { enum: ['x', 'y'] }, uniqueItems: true }, b: { type: 'integer', minimum: 1 } },
    });
    expect(check({ a: ['x'] })).toBeNull();
    expect(check({})).toEqual({ pointer: '', keyword: 'required' });
    expect(check({ a: ['x', 'z'] })).toEqual({ pointer: '/a/1', keyword: 'enum' });
    expect(check({ a: ['x', 'x'] })).toEqual({ pointer: '/a/1', keyword: 'uniqueItems' });
    expect(check({ a: [], c: 1 })).toEqual({ pointer: '/c', keyword: 'additionalProperties' });
    expect(check({ a: [], b: 1.5 })).toEqual({ pointer: '/b', keyword: 'type' });
  });

  it('asserts date-time as RFC 3339 and refuses formats it does not know', () => {
    expect(() => s.compileSchema({ type: 'string', format: 'email' })).toThrow(/Format "email"/);
    const check = s.compileSchema({ type: 'string', format: 'date-time' });
    for (const ok of ['2027-01-02T10:00:00Z', '2027-01-02t10:00:00z', '2027-01-02T10:00:00.123+05:00', '2024-02-29T00:00:00-12:00', '2016-12-31T23:59:60Z']) {
      expect(check(ok), ok).toBeNull();
    }
    for (const bad of ['2027-01-02', '2027-01-02T10:00Z', '2027-01-02T10:00:00', '2027-02-29T00:00:00Z', '2027-13-01T00:00:00Z', '2027-01-32T00:00:00Z',
      '2027-01-02T24:00:00Z', '2027-01-02T10:60:00Z', '2027-01-02T10:00:60Z', '2027-01-02T10:00:00+24:00', '2027-01-02 10:00:00Z', ' 2027-01-02T10:00:00Z']) {
      expect(check(bad), bad).toEqual({ pointer: '', keyword: 'format' });
    }
    // Only strings are checked, as the specification says; other types are left to `type`.
    expect(s.compileSchema({ format: 'date-time' })(5)).toBeNull();
  });

  it('compiles every approved protocol v2 schema', () => {
    const dir = new URL('../../docs/protocol/v2/schemas/', import.meta.url);
    const names = readdirSync(dir).filter((n) => n.endsWith('.json'));
    expect(names).toHaveLength(12);
    for (const name of names) expect(() => s.compileSchema(JSON.parse(readFileSync(new URL(name, dir), 'utf8'))), name).not.toThrow();
  });

  it('counts string length in code points', () => {
    const check = s.compileSchema({ type: 'string', maxLength: 2 });
    expect(check('😀😀')).toBeNull();
    expect(check('😀😀😀')).toEqual({ pointer: '', keyword: 'maxLength' });
  });
});

describe('v2 scopes', () => {
  it('keeps SCOPES as the v1 list and the v2 scopes apart', () => {
    expect(s.SCOPES).toEqual(['events:write', 'restores:handle', 'history:read', 'restores:request', 'restores:approve', 'incidents:write']);
    expect(s.V1_SCOPES).toBe(s.SCOPES);
    expect(s.V2_ONLY_SCOPES).toEqual(['connector:register', 'snapshots:write']);
    expect(s.V2_SCOPES).toEqual([...s.SCOPES, ...s.V2_ONLY_SCOPES]);
    for (const preset of Object.values(s.SCOPE_PRESETS)) expect(preset.some((x) => s.V2_ONLY_SCOPES.includes(x))).toBe(false);
  });
});
