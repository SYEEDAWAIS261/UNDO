// The in-house schema checker (packages/shared/src/schema-check.js) against a reference JSON Schema
// validator, on the manifest schema the server enforces. The reference verdicts were recorded once
// (fixtures/manifest-schema-verdicts.json); this replays the same deterministic inputs.
import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { shared } from './harness.js';
import { equivalenceCases, inputsHash, sha256, unpackVerdicts } from './schema-equivalence.js';

const fixture = JSON.parse(readFileSync(new URL('./fixtures/manifest-schema-verdicts.json', import.meta.url), 'utf8'));
const schemaText = readFileSync(new URL('../../apps/api/src/protocol/manifest.schema.json', import.meta.url), 'utf8');

describe('manifest schema checker equivalence', () => {
  const cases = equivalenceCases();

  it('replays exactly the recorded inputs against the schema they were recorded for', () => {
    // If either fails, the schema or the generator changed: record the verdicts again.
    expect(sha256(schemaText)).toBe(fixture.schemaSha256);
    expect(inputsHash(cases)).toBe(fixture.inputsSha256);
    expect(cases).toHaveLength(fixture.count);
  });

  it('agrees with the reference validator on every input, valid and invalid', () => {
    const check = shared.compileSchema(JSON.parse(schemaText));
    const expected = unpackVerdicts(fixture.verdicts, fixture.count);
    const mismatches = cases.map((c, i) => [i, check(c.value, c.entry) === null, expected[i]]).filter(([, got, want]) => got !== want);
    expect(mismatches).toEqual([]);
    // Both directions are exercised, not only easy refusals.
    expect(fixture.valid).toBeGreaterThan(1000);
    expect(fixture.invalid).toBeGreaterThan(1000);
  });
});
