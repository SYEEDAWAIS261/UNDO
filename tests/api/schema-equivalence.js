// Deterministic inputs for the manifest schema-checker equivalence test. The same generator is used
// to record the reference validator's verdicts (fixtures/manifest-schema-verdicts.json) and to
// replay them, so the repository test needs no JSON Schema library at run time.
import crypto from 'node:crypto';
import { readFileSync } from 'node:fs';

const EXAMPLES = new URL('../../docs/protocol/v2/examples/', import.meta.url);
const example = (name) => JSON.parse(readFileSync(new URL(name, EXAMPLES), 'utf8'));

const VALUES = [null, true, false, 0, 1, -1, 3601, 0.5, '', 'x', 'none', 'version_cas', 'value_cas', 'instruction_marker', 'platform_idempotency',
  'atomic_cas', 'checked_write', 'unsupported', 'recreate_supported', 'linearizable', 'bounded', 'eventual', 'full', 'id_only', 'store_counter',
  'timestamp', [], {}, ['full'], { consistency: 'bounded' }, 'a.b', '0', '__proto__'];
const KEYS = ['extra', 'x-note', 'markerStore', 'platformIdempotency', 'recreateIdentity', 'uniqueEnforced', 'keyAtomic'];

/** Every case: { entry: '#' | '#/$defs/grant', value }. Same order and content on every run. */
export function equivalenceCases({ manifests = 6000, grants = 3000 } = {}) {
  const cases = [];
  for (const name of ['negotiation-granted.json', 'negotiation-downgraded.json', 'negotiation-refused.json', 'verification-outcomes.json', 'unresolved-restore.json', 'write-fence-timelines.json']) {
    const ex = example(name);
    for (const v of ex.validates || []) {
      if (!v.schema.startsWith('manifest.schema.json')) continue;
      const value = v.pointer.split('/').slice(1).reduce((o, k) => o[k.replace(/~1/g, '/').replace(/~0/g, '~')], ex);
      cases.push({ entry: v.schema.includes('#') ? '#/$defs/grant' : '#', value });
    }
  }
  let seed = 12345;
  const rnd = (k) => { seed = (seed * 1103515245 + 12345) % 2147483648; return seed % k; };
  const mutate = (base) => {
    const x = structuredClone(base);
    const all = [];
    const walk = (o, p) => { all.push(p); if (o && typeof o === 'object') for (const k of Object.keys(o)) walk(o[k], [...p, k]); };
    walk(x, []);
    const p = all[1 + rnd(all.length - 1)];
    const parent = p.slice(0, -1).reduce((o, k) => o[k], x);
    const key = p[p.length - 1];
    const op = rnd(3);
    if (op === 0) { if (Array.isArray(parent)) parent.splice(Number(key), 1); else delete parent[key]; } else if (op === 1) parent[key] = VALUES[rnd(VALUES.length)];
    else if (parent && typeof parent === 'object' && !Array.isArray(parent)) parent[KEYS[rnd(KEYS.length)]] = VALUES[rnd(VALUES.length)];
    return x;
  };
  const seeds = [example('negotiation-granted.json').request.manifest, example('negotiation-downgraded.json').request.manifest];
  const grantSeeds = Object.values(example('negotiation-downgraded.json').response.data.granted);
  for (let i = 0; i < manifests; i += 1) { let x = mutate(seeds[rnd(2)]); if (rnd(2)) x = mutate(x); cases.push({ entry: '#', value: x }); }
  for (let i = 0; i < grants; i += 1) cases.push({ entry: '#/$defs/grant', value: mutate(grantSeeds[rnd(grantSeeds.length)]) });
  return cases;
}

export const sha256 = (text) => crypto.createHash('sha256').update(text).digest('hex');
/** One hash over every input, so a changed generator cannot silently replay old verdicts. */
export const inputsHash = (cases) => sha256(cases.map((c) => `${c.entry}\n${JSON.stringify(c.value)}`).join('\n'));
export const packVerdicts = (bits) => Buffer.from(Uint8Array.from({ length: Math.ceil(bits.length / 8) }, (_, i) => bits.slice(i * 8, i * 8 + 8).reduce((b, v, j) => b | (v ? 1 << j : 0), 0))).toString('base64');
export const unpackVerdicts = (base64, count) => { const bytes = Buffer.from(base64, 'base64'); return Array.from({ length: count }, (_, i) => Boolean(bytes[i >> 3] & (1 << (i & 7)))); };
