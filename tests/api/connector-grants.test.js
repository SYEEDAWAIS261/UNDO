// Manifest validation and grant computation (docs/protocol/v2/01 section 3, 04 section 1), checked
// against the approved M0 schema and examples. Pure functions: no database.
import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { assertGrantShape, validateManifest } from '../../apps/api/src/services/manifest.service.js';
import { DEFAULT_POLICY, computeGrants, effectivePolicy, grantResource, isGranted, isTrusted } from '../../apps/api/src/services/grant.service.js';
import { clone, downgradedExample, example, grantedExample, manifestA } from './protocol-v2.js';
import { shared } from './harness.js';

const errorOf = (fn) => { try { fn(); return null; } catch (e) { return e; } };
const refusal = (manifest) => { const e = errorOf(() => validateManifest(manifest)); return e && { status: e.status, code: e.code, details: e.details }; };

describe('the server validates against the approved schema file itself', () => {
  it('uses a byte-for-byte copy of docs/protocol/v2/schemas/manifest.schema.json', () => {
    const approved = readFileSync(new URL('../../docs/protocol/v2/schemas/manifest.schema.json', import.meta.url));
    const served = readFileSync(new URL('../../apps/api/src/protocol/manifest.schema.json', import.meta.url));
    expect(served.equals(approved)).toBe(true);
  });

  it('accepts every manifest and grant that the M0 examples mark valid', () => {
    let checked = 0;
    for (const name of ['negotiation-granted.json', 'negotiation-downgraded.json', 'verification-outcomes.json', 'unresolved-restore.json', 'write-fence-timelines.json']) {
      const ex = example(name);
      for (const v of ex.validates || []) {
        if (!v.schema.startsWith('manifest.schema.json')) continue;
        const value = v.pointer.split('/').slice(1).reduce((o, k) => o[k.replace(/~1/g, '/').replace(/~0/g, '~')], ex);
        if (v.schema.includes('#')) expect(() => assertGrantShape(value)).not.toThrow();
        else expect(() => validateManifest(value)).not.toThrow();
        checked += 1;
      }
    }
    expect(checked).toBeGreaterThanOrEqual(8);
  });

  it('refuses the M0 negotiation-refused manifests with the same pointer', () => {
    for (const c of example('negotiation-refused.json').cases.filter((x) => x.response.error.code === 'MANIFEST_INVALID')) {
      expect(refusal(c.request.manifest)).toEqual({ status: 422, code: 'MANIFEST_INVALID', details: c.response.error.details });
    }
  });
});

describe('rule-breaking manifests (M0 mutations)', () => {
  const cases = [
    ['value_cas as fields fence (R3)', (m) => { m.resources[0].restore.retryFence.fields = 'value_cas'; }],
    ['version_cas as recreate fence', (m) => { m.resources[0].restore.retryFence.recreate = 'version_cas'; }],
    ['version_cas fence on app_counter', (m) => { m.resources[0].versionKind = 'app_counter'; }],
    ['instruction_marker without markerStore (R5)', (m) => { delete m.resources[0].restore.markerStore; }],
    ['declaring legacy_unverified', (m) => { m.resources[0].restore.fields = 'legacy_unverified'; }],
    ['all-digit path segment', (m) => { m.resources[0].fields.excluded = ['items.0.cost']; }],
    ['bounded read without staleness', (m) => { m.resources[0].reads.byId = { consistency: 'bounded' }; }],
    ['staleness above 3600', (m) => { m.resources[0].reads.byId = { consistency: 'bounded', maxStalenessSeconds: 7200 }; }],
    ['unknown top-level key', (m) => { m.extra = true; }],
    ['connector id that is not reverse-DNS', (m) => { m.connector.id = 'Shop Cart'; }],
    ['no resources', (m) => { m.resources = []; }],
    ['prototype path segment', (m) => { m.resources[0].fields.excluded = ['__proto__.x']; }],
    ['platform_idempotency fence without its contract (R7)', (m) => { m.resources[1].restore.retryFence.fields = 'platform_idempotency'; }],
  ];
  it.each(cases)('%s', (_name, mutate) => {
    const m = manifestA();
    mutate(m);
    expect(refusal(m)).toMatchObject({ status: 422, code: 'MANIFEST_INVALID' });
    expect(refusal(m).details).toEqual({ pointer: expect.stringMatching(/^(\/[^/]*)*$/) });
  });

  it('refuses a repeated resource name, which the schema cannot express', () => {
    const m = manifestA();
    m.resources[1].name = m.resources[0].name;
    expect(refusal(m)).toEqual({ status: 422, code: 'MANIFEST_INVALID', details: { pointer: '/resources/1/name' } });
  });

  it('never puts a value from the manifest in the error', () => {
    const m = manifestA();
    m.resources[0].label = 'x'.repeat(101) + 'SECRET-LABEL';
    expect(JSON.stringify(refusal(m))).not.toContain('SECRET');
  });
});

describe('rule-breaking grants (M0 mutations): the server never emits one', () => {
  const product = () => clone(grantedExample().response.data.granted.product);
  const invoice = () => clone(example('verification-outcomes.json').invoiceGrantForInstructions);
  const order = () => clone(example('verification-outcomes.json').orderGrantForInstructions);
  const cases = [
    ['version_cas fence tested while its atomic level is declared', product, (g) => { g.assurance.fence.fields = 'conformance_tested'; }],
    ['version_cas fence at checked_write', product, (g) => { g.restore.fields = 'checked_write'; }],
    ['no read assurance', product, (g) => { delete g.assurance.reads; }],
    ['instruction_marker without marker read assurance', product, (g) => { delete g.assurance.reads.marker; }],
    ['unsupported fields restore keeping a fence', product, (g) => { g.restore.fields = 'unsupported'; g.restore.conditionalWrite = 'none'; }],
    ['unknown assurance value', product, (g) => { g.assurance.reads.byId = 'tested'; }],
    ['value_cas fence', product, (g) => { g.restore.retryFence.fields = 'value_cas'; }],
    ['point_in_time without snapshot assurance', product, (g) => { delete g.assurance.snapshots.point_in_time; }],
    ['no snapshot assurance', product, (g) => { delete g.assurance.snapshots; }],
    ['no capture assurance', product, (g) => { delete g.assurance.capture; }],
    ['granted after_only without capture assurance', product, (g) => { delete g.assurance.capture.after_only; }],
    ['unknown capture assurance value', product, (g) => { g.assurance.capture.full = 'signed'; }],
    ['id_only granted without capture assurance', order, (g) => { delete g.assurance.capture.id_only; }],
    ['acknowledgement is not an assurance value', order, (g) => { g.assurance.capture.full = 'acknowledged'; }],
    ['platform_idempotency without an absolute not-after', invoice, (g) => { delete g.restore.platformIdempotency.notAfter; }],
    ['not-after not enforced by the platform', invoice, (g) => { g.restore.platformIdempotency.notAfter.enforced = false; }],
    ['request-age expiry in place of not-after', invoice, (g) => { delete g.restore.platformIdempotency.notAfter; g.restore.platformIdempotency.requestExpirySeconds = 900; }],
    ['no in-flight behaviour', invoice, (g) => { delete g.restore.platformIdempotency.concurrentRequests; }],
    ['in-flight duplicates may run', invoice, (g) => { g.restore.platformIdempotency.concurrentRequests = 'run_both'; }],
    ['mismatched payload executed', invoice, (g) => { g.restore.platformIdempotency.mismatchBehavior = 'execute'; }],
  ];
  it.each(cases)('%s', (_name, base, mutate) => {
    const g = base();
    expect(() => assertGrantShape(g)).not.toThrow();
    mutate(g);
    expect(() => assertGrantShape(g)).toThrow(/does not match the schema/);
  });
});

describe('grant computation reproduces the approved negotiation examples', () => {
  it('granted: every grant and digest identical in canonical form, no downgrades', () => {
    const ex = grantedExample();
    const result = computeGrants(ex.request.manifest, effectivePolicy({}));
    expect(shared.jcs(result.granted)).toBe(shared.jcs(ex.response.data.granted));
    expect(result.grantDigests).toEqual(ex.response.data.grantDigests);
    expect(result.downgrades).toEqual([]);
    expect(shared.digests.manifest(ex.request.manifest)).toBe(ex.response.data.manifestDigest);
  });

  it('downgraded: the policy caps, with fixed reasons in a fixed order, identical in canonical form', () => {
    const ex = downgradedExample();
    const policy = effectivePolicy({ connectorPolicy: { restore: { maxLevel: 'checked_write' }, capture: { allowedModes: ['full', 'after_only'] } } });
    const result = computeGrants(ex.request.manifest, policy);
    expect(shared.jcs(result.granted)).toBe(shared.jcs(ex.response.data.granted));
    expect(shared.jcs(result.grantDigests)).toBe(shared.jcs(ex.response.data.grantDigests));
    expect(shared.jcs(result.downgrades)).toBe(shared.jcs(ex.response.data.downgrades));
    for (const g of Object.values(result.granted)) expect(() => assertGrantShape(g)).not.toThrow();
  });
});

describe('downgrade rules', () => {
  const product = () => manifestA().resources[0];
  const policy = (p) => effectivePolicy({ connectorPolicy: p });
  const reasons = (r) => r.downgrades.map((d) => `${d.capability}:${d.reason}`);

  it('never grants what was not declared, whatever the policy allows', () => {
    const order = manifestA().resources[1];
    const { grant } = grantResource(order, policy({}));
    expect(grant.restore.fields).toBe('checked_write');
    expect(grant.restore.recreate).toBe('unsupported');
    expect(grant.capture).toEqual(order.capture);
  });

  it('POLICY_CHECKED_WRITE_DISALLOWED takes the level and its fence away', () => {
    const r = grantResource(product(), policy({ restore: { maxLevel: 'checked_write', allowCheckedWrite: false } }));
    expect(r.grant.restore.fields).toBe('unsupported');
    expect(r.grant.restore.retryFence.fields).toBe('none');
    expect(reasons(r)).toEqual(['restore.fields:POLICY_MAX_RESTORE_LEVEL', 'restore.fields:POLICY_CHECKED_WRITE_DISALLOWED', 'restore.retryFence.fields:FENCE_REQUIRES_ATOMIC_LEVEL']);
    expect(() => assertGrantShape(r.grant)).not.toThrow();
  });

  it('POLICY_MAX_RESTORE_LEVEL unsupported removes an instruction_marker fence too', () => {
    const res = product();
    res.restore.retryFence.fields = 'instruction_marker';
    const r = grantResource(res, policy({ restore: { maxLevel: 'unsupported' } }));
    expect(r.grant.restore.retryFence.fields).toBe('none');
    expect(reasons(r)).toEqual(['restore.fields:POLICY_MAX_RESTORE_LEVEL', 'restore.retryFence.fields:POLICY_MAX_RESTORE_LEVEL']);
    expect(() => assertGrantShape(r.grant)).not.toThrow();
  });

  it('POLICY_RECREATE_DISALLOWED takes recreate and its fence away', () => {
    const r = grantResource(product(), policy({ restore: { allowRecreate: false } }));
    expect(r.grant.restore.recreate).toBe('unsupported');
    expect(r.grant.restore.retryFence.recreate).toBe('none');
    expect(reasons(r)).toEqual(['restore.recreate:POLICY_RECREATE_DISALLOWED', 'restore.retryFence.recreate:POLICY_RECREATE_DISALLOWED']);
  });

  it('RECREATE_IDENTITY_UNVERIFIABLE without a unique original id and a linearizable read', () => {
    for (const change of [(r) => { r.restore.uniqueEnforced = false; }, (r) => { r.reads.byId = { consistency: 'eventual' }; }, (r) => { r.restore.recreateIdentity = 'none'; }]) {
      const res = product();
      change(res);
      const r = grantResource(res, policy({}));
      expect(r.grant.restore.recreate).toBe('unsupported');
      expect(reasons(r)).toContain('restore.recreate:RECREATE_IDENTITY_UNVERIFIABLE');
    }
    const keyed = product();
    Object.assign(keyed.restore, { recreateIdentity: 'recreate_key', keyAtomic: true });
    keyed.reads.byRecreateKey = { consistency: 'eventual' };
    delete keyed.restore.uniqueEnforced;
    expect(grantResource(keyed, policy({})).grant.restore.recreate).toBe('recreate_supported');
  });

  it('D36: a fence declared on a level declared unsupported is refused, never narrowed', () => {
    const fields = manifestA();
    Object.assign(fields.resources[0].restore, { fields: 'unsupported', conditionalWrite: 'none', retryFence: { fields: 'instruction_marker', recreate: 'instruction_marker' } });
    expect(refusal(fields)).toEqual({ status: 422, code: 'MANIFEST_INVALID', details: { pointer: '/resources/0/restore/retryFence/fields' } });
    const recreate = manifestA();
    recreate.resources[0].restore.recreate = 'unsupported';
    expect(refusal(recreate)).toEqual({ status: 422, code: 'MANIFEST_INVALID', details: { pointer: '/resources/0/restore/retryFence/recreate' } });
    // Only an unvalidated declaration can reach the grant code, and it is refused there too.
    expect(() => grantResource(recreate.resources[0], policy({}))).toThrow(TypeError);
    expect(() => grantResource(fields.resources[0], policy({}))).toThrow(TypeError);
  });

  it('a fence that loses its level takes the reason 01 section 3 names for it', () => {
    const fenceReason = (r, capability) => r.downgrades.find((d) => d.capability === capability)?.reason;
    // version_cas: FENCE_REQUIRES_ATOMIC_LEVEL, whatever lowered the level.
    expect(fenceReason(grantResource(product(), policy({ restore: { maxLevel: 'checked_write' } })), 'restore.retryFence.fields')).toBe('FENCE_REQUIRES_ATOMIC_LEVEL');
    // Any other fields fence: the reason of the downgrade that made the level unsupported.
    const marker = product();
    Object.assign(marker.restore, { fields: 'checked_write', conditionalWrite: 'none' });
    marker.restore.retryFence.fields = 'instruction_marker';
    expect(fenceReason(grantResource(marker, policy({ restore: { allowCheckedWrite: false } })), 'restore.retryFence.fields')).toBe('POLICY_CHECKED_WRITE_DISALLOWED');
    expect(fenceReason(grantResource(marker, policy({ restore: { maxLevel: 'unsupported' } })), 'restore.retryFence.fields')).toBe('POLICY_MAX_RESTORE_LEVEL');
    // A recreate fence: the reason of the recreate downgrade.
    expect(fenceReason(grantResource(product(), policy({ restore: { allowRecreate: false } })), 'restore.retryFence.recreate')).toBe('POLICY_RECREATE_DISALLOWED');
    const unverifiable = product();
    unverifiable.restore.uniqueEnforced = false;
    const r = grantResource(unverifiable, policy({}));
    expect(fenceReason(r, 'restore.retryFence.recreate')).toBe('RECREATE_IDENTITY_UNVERIFIABLE');
    expect(r.grant.restore.retryFence.recreate).toBe('none');
    for (const g of [r.grant]) expect(() => assertGrantShape(g)).not.toThrow();
  });

  it('POLICY_CAPTURE_MODE keeps the declared order', () => {
    const res = product();
    res.capture = ['after_only', 'full', 'id_only'];
    const r = grantResource(res, policy({ capture: { allowedModes: ['id_only', 'full'] } }));
    expect(r.grant.capture).toEqual(['full', 'id_only']);
    expect(Object.keys(r.grant.assurance.capture)).toEqual(['full', 'id_only']);
  });

  it('grant digests ignore labels and x- keys but follow capability changes', () => {
    const a = manifestA();
    const b = clone(a);
    b.resources[0].label = 'Renamed';
    b.resources[0]['x-note'] = 'cosmetic';
    b.connector.displayName = 'Another name';
    const ga = computeGrants(a, DEFAULT_POLICY);
    const gb = computeGrants(b, effectivePolicy({}));
    expect(gb.grantDigests).toEqual(ga.grantDigests);
    expect(shared.digests.manifest(b)).not.toBe(shared.digests.manifest(a));
    b.resources[0].capture = ['full'];
    expect(computeGrants(b, DEFAULT_POLICY).grantDigests.product).not.toBe(ga.grantDigests.product);
  });
});

describe('enforcement boundary: declared is never tested', () => {
  it('grants what was granted, and trusts nothing before M6', () => {
    const { granted } = computeGrants(manifestA(), DEFAULT_POLICY);
    const g = granted.product;
    expect(isGranted(g, 'restore.fields')).toBe(true);
    expect(isGranted(g, 'capture.id_only')).toBe(false);
    for (const item of ['capture.full', 'restore.fields', 'restore.recreate', 'fence.fields', 'fence.recreate', 'reads.byId', 'reads.marker', 'version', 'snapshots.point_in_time']) {
      expect(isTrusted(g, item)).toBe(false);
    }
    expect(isGranted(null, 'read')).toBe(false);
    expect(() => isGranted(g, 'restore.everything')).toThrow(TypeError);
  });

  it('a tested grant is trusted only for what it grants', () => {
    const tested = clone(example('unresolved-restore.json').testedGrant.grant);
    expect(isTrusted(tested, 'fence.fields')).toBe(true);
    expect(isTrusted(tested, 'capture.full')).toBe(true);
    expect(isTrusted(tested, 'capture.id_only')).toBe(false);
  });

  it('the approved invoice grant and the computed one agree, except that nothing is tested yet', () => {
    const tested = clone(example('verification-outcomes.json').invoiceGrantForInstructions);
    expect(tested.assurance.reads.keyStatusLookup).toBe('conformance_tested');
    expect(isGranted(tested, 'reads.keyStatusLookup')).toBe(true);
    expect(isTrusted(tested, 'reads.keyStatusLookup')).toBe(true);
    const resource = {
      name: 'invoice', operations: ['UPDATE'], capture: tested.capture, ordering: tested.ordering, versionKind: tested.versionKind, reads: tested.reads, read: tested.read,
      restore: { fields: tested.restore.fields, recreate: tested.restore.recreate, conditionalWrite: tested.restore.conditionalWrite, retryFence: tested.restore.retryFence, platformIdempotency: tested.restore.platformIdempotency },
    };
    const { grant } = grantResource(resource, DEFAULT_POLICY);
    const asDeclared = JSON.parse(JSON.stringify(tested).replaceAll('"conformance_tested"', '"declared"'));
    expect(shared.jcs(grant)).toBe(shared.jcs(asDeclared));
    expect(isGranted(grant, 'reads.keyStatusLookup')).toBe(true);
    expect(isTrusted(grant, 'reads.keyStatusLookup')).toBe(false);
    // Without the fence there is no lookup to trust.
    expect(isTrusted(computeGrants(manifestA(), DEFAULT_POLICY).granted.product, 'reads.keyStatusLookup')).toBe(false);
  });

  it('adds key-lookup assurance only for a granted platform_idempotency fence', () => {
    const invoice = clone(example('verification-outcomes.json').invoiceGrantForInstructions);
    const resource = {
      name: 'invoice', operations: ['UPDATE'], capture: invoice.capture, ordering: invoice.ordering, versionKind: invoice.versionKind, reads: invoice.reads, read: true,
      restore: { fields: 'checked_write', recreate: 'unsupported', conditionalWrite: 'none', retryFence: { fields: 'platform_idempotency', recreate: 'none' }, platformIdempotency: invoice.restore.platformIdempotency },
    };
    const m = manifestA();
    m.resources.push(resource);
    expect(() => validateManifest(m)).not.toThrow();
    const { grant } = grantResource(resource, DEFAULT_POLICY);
    expect(grant.restore.platformIdempotency).toEqual(invoice.restore.platformIdempotency);
    expect(grant.assurance.reads.keyStatusLookup).toBe('declared');
    expect(() => assertGrantShape(grant)).not.toThrow();
  });
});
