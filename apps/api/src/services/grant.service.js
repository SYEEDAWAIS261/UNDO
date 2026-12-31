import shared from '@undo/shared';

/*
 * Capability negotiation (docs/protocol/v2/01 section 3, 04 section 1).
 *
 * granted = declared ∩ policy. The server never grants what was not declared, every narrowing
 * carries a fixed reason, and every granted item carries an assurance. Until M6 conformance exists,
 * every assurance is "declared": nothing a connector says about itself is treated as tested (D13,
 * D29, D32). Pure functions: no database access.
 */

const DECLARED = 'declared';
const TESTED = 'conformance_tested';
const LEVEL_RANK = { unsupported: 0, checked_write: 2, atomic_cas: 3 };
export const RESTORE_LEVELS = Object.freeze(['unsupported', 'checked_write', 'atomic_cas']);
export const CAPTURE_MODES = Object.freeze(['full', 'after_only', 'id_only']);

/** Policy defaults keep everything a connector may declare, except what v1 also keeps off. */
export const DEFAULT_POLICY = Object.freeze({
  restore: Object.freeze({ maxLevel: 'atomic_cas', allowCheckedWrite: true, allowRecreate: true, autoRetry: false }),
  capture: Object.freeze({ allowedModes: CAPTURE_MODES }),
  credentials: Object.freeze({ allowMultiInstance: false }),
  groups: Object.freeze({ allowCrossInstance: false }),
  heartbeatSeconds: 60,
});

/** The project's policy with every default filled in, as plain data. */
export function effectivePolicy(project) {
  const p = project?.connectorPolicy || {};
  const pick = (value, fallback) => (value === undefined || value === null ? fallback : value);
  return {
    restore: {
      maxLevel: pick(p.restore?.maxLevel, DEFAULT_POLICY.restore.maxLevel),
      allowCheckedWrite: pick(p.restore?.allowCheckedWrite, DEFAULT_POLICY.restore.allowCheckedWrite),
      allowRecreate: pick(p.restore?.allowRecreate, DEFAULT_POLICY.restore.allowRecreate),
      autoRetry: pick(p.restore?.autoRetry, DEFAULT_POLICY.restore.autoRetry),
    },
    capture: { allowedModes: [...pick(p.capture?.allowedModes?.length ? p.capture.allowedModes : null, DEFAULT_POLICY.capture.allowedModes)] },
    credentials: { allowMultiInstance: pick(p.credentials?.allowMultiInstance, DEFAULT_POLICY.credentials.allowMultiInstance) },
    groups: { allowCrossInstance: pick(p.groups?.allowCrossInstance, DEFAULT_POLICY.groups.allowCrossInstance) },
    heartbeatSeconds: pick(p.heartbeatSeconds, DEFAULT_POLICY.heartbeatSeconds),
  };
}

export const policyRevisionOf = (project) => project?.policyRevision ?? 1;

/**
 * Recreate is granted only with identity evidence that verification can use (04 section 1):
 * original_id with uniqueEnforced and a linearizable byId read, or recreate_key with keyAtomic and a
 * byRecreateKey read. Never a retry fence (R6).
 */
function recreateIdentityVerifiable(resource) {
  const r = resource.restore;
  if (r.recreateIdentity === 'original_id') return r.uniqueEnforced === true && resource.reads.byId?.consistency === 'linearizable';
  if (r.recreateIdentity === 'recreate_key') return r.keyAtomic === true && Boolean(resource.reads.byRecreateKey);
  return false;
}

/** One resource's grant and its downgrades, in a fixed order. */
export function grantResource(resource, policy) {
  // D36: the manifest schema refuses a fence on a level the connector itself declares unsupported, so
  // this can only be reached by skipping validation. Refuse rather than narrow it silently.
  for (const [level, fence] of [['fields', 'fields'], ['recreate', 'recreate']]) {
    if (resource.restore[level] === 'unsupported' && resource.restore.retryFence[fence] !== 'none') {
      throw new TypeError(`grantResource needs a validated manifest: ${resource.name} declares a ${fence} fence without a ${level} level`);
    }
  }
  const downgrades = [];
  const down = (capability, declared, granted, reason) => downgrades.push({ resource: resource.name, capability, declared, granted, reason });
  const declared = resource.restore;

  // restore.fields: capped by the policy maximum, then by allowCheckedWrite (04 section 1).
  let fields = declared.fields;
  if (LEVEL_RANK[fields] > LEVEL_RANK[policy.restore.maxLevel]) {
    const capped = policy.restore.maxLevel;
    down('restore.fields', fields, capped, 'POLICY_MAX_RESTORE_LEVEL');
    fields = capped;
  }
  if (fields === 'checked_write' && policy.restore.allowCheckedWrite === false) {
    down('restore.fields', fields, 'unsupported', 'POLICY_CHECKED_WRITE_DISALLOWED');
    fields = 'unsupported';
  }
  const fieldsReason = downgrades.at(-1)?.reason;

  // retryFence.fields: version_cas only together with atomic_cas (R4); no fence without a level.
  let fenceFields = declared.retryFence.fields;
  if (fenceFields === 'version_cas' && fields !== 'atomic_cas') {
    down('restore.retryFence.fields', fenceFields, 'none', 'FENCE_REQUIRES_ATOMIC_LEVEL');
    fenceFields = 'none';
  } else if (fenceFields !== 'none' && fields === 'unsupported') {
    // Policy took the level away: the fence goes with it, for the same reason.
    down('restore.retryFence.fields', fenceFields, 'none', fieldsReason);
    fenceFields = 'none';
  }

  // capture: declared modes the policy allows, in the declared order.
  const capture = resource.capture.filter((m) => policy.capture.allowedModes.includes(m));
  if (capture.length !== resource.capture.length) down('capture', [...resource.capture], [...capture], 'POLICY_CAPTURE_MODE');

  // recreate: policy first, then identity evidence.
  let recreate = declared.recreate;
  if (recreate === 'recreate_supported' && policy.restore.allowRecreate === false) {
    down('restore.recreate', recreate, 'unsupported', 'POLICY_RECREATE_DISALLOWED');
    recreate = 'unsupported';
  } else if (recreate === 'recreate_supported' && !recreateIdentityVerifiable(resource)) {
    down('restore.recreate', recreate, 'unsupported', 'RECREATE_IDENTITY_UNVERIFIABLE');
    recreate = 'unsupported';
  }
  let fenceRecreate = declared.retryFence.recreate;
  if (fenceRecreate !== 'none' && recreate === 'unsupported') {
    // Only a downgrade of recreate gets here (D36 refuses the declaration itself): same reason.
    down('restore.retryFence.recreate', fenceRecreate, 'none', downgrades.find((d) => d.capability === 'restore.recreate').reason);
    fenceRecreate = 'none';
  }

  const snapshots = resource.snapshots?.supported === true ? [...(resource.snapshots.consistency || [])] : [];
  const usesIdempotency = fenceFields === 'platform_idempotency' || fenceRecreate === 'platform_idempotency';
  const restore = {
    fields, recreate, conditionalWrite: declared.conditionalWrite,
    retryFence: { fields: fenceFields, recreate: fenceRecreate },
    recreateIdentity: declared.recreateIdentity || 'none',
    ...(usesIdempotency ? { platformIdempotency: structuredClone(declared.platformIdempotency) } : {}),
  };
  const reads = structuredClone(resource.reads);
  const keyLookup = usesIdempotency && declared.platformIdempotency?.keyStatusLookup?.available === true;
  const grant = {
    capture, ordering: { ...resource.ordering }, versionKind: resource.versionKind, read: resource.read === true, snapshots, reads, restore,
    // Nothing is conformance-tested before M6. Assurance is never raised by a declaration.
    assurance: {
      level: { fields: DECLARED, recreate: DECLARED },
      fence: { fields: DECLARED, recreate: DECLARED },
      version: DECLARED,
      reads: { ...Object.fromEntries(Object.keys(reads).map((k) => [k, DECLARED])), ...(keyLookup ? { keyStatusLookup: DECLARED } : {}) },
      capture: Object.fromEntries(capture.map((m) => [m, DECLARED])),
      snapshots: Object.fromEntries(snapshots.map((k) => [k, DECLARED])),
    },
  };
  return { grant, grantDigest: shared.digests.grant(grant), downgrades };
}

/** Every resource of a validated manifest. */
export function computeGrants(manifest, policy) {
  const granted = {};
  const grantDigests = {};
  const downgrades = [];
  for (const resource of manifest.resources) {
    const result = grantResource(resource, policy);
    granted[resource.name] = result.grant;
    grantDigests[resource.name] = result.grantDigest;
    downgrades.push(...result.downgrades);
  }
  return { granted, grantDigests, downgrades };
}

/*
 * Server-side enforcement boundary. Every v2 route that acts on a resource asks this before doing
 * anything, with the grant stored for the calling instance. `trusted` is what D29/D32 allow: an item
 * supports a trusted conclusion only when its assurance is conformance_tested, which nothing is
 * before M6.
 */
const CAPABILITIES = {
  'capture.full': (g) => g.capture.includes('full'),
  'capture.after_only': (g) => g.capture.includes('after_only'),
  'capture.id_only': (g) => g.capture.includes('id_only'),
  'restore.fields': (g) => g.restore.fields !== 'unsupported',
  'restore.recreate': (g) => g.restore.recreate === 'recreate_supported',
  'snapshots.point_in_time': (g) => g.snapshots.includes('point_in_time'),
  'snapshots.enumeration': (g) => g.snapshots.includes('enumeration'),
  read: (g) => g.read === true,
  // The platform's key-status lookup, part of a granted platform_idempotency fence (04 section 6).
  'reads.keyStatusLookup': (g) => [g.restore.retryFence.fields, g.restore.retryFence.recreate].includes('platform_idempotency')
    && g.restore.platformIdempotency?.keyStatusLookup?.available === true,
};
const ASSURANCE_OF = {
  'capture.full': (g) => g.assurance.capture.full,
  'capture.after_only': (g) => g.assurance.capture.after_only,
  'capture.id_only': (g) => g.assurance.capture.id_only,
  'restore.fields': (g) => g.assurance.level.fields,
  'restore.recreate': (g) => g.assurance.level.recreate,
  'snapshots.point_in_time': (g) => g.assurance.snapshots.point_in_time,
  'snapshots.enumeration': (g) => g.assurance.snapshots.enumeration,
  'fence.fields': (g) => (g.restore.retryFence.fields === 'none' ? undefined : g.assurance.fence.fields),
  'fence.recreate': (g) => (g.restore.retryFence.recreate === 'none' ? undefined : g.assurance.fence.recreate),
  'reads.byId': (g) => g.assurance.reads.byId,
  'reads.byRecreateKey': (g) => g.assurance.reads.byRecreateKey,
  'reads.marker': (g) => g.assurance.reads.marker,
  'reads.keyStatusLookup': (g) => g.assurance.reads.keyStatusLookup,
  version: (g) => g.assurance.version,
};
export const KNOWN_CAPABILITIES = Object.freeze(Object.keys(CAPABILITIES));

/** True when the grant includes the capability. Unknown names are refused, not assumed. */
export function isGranted(grant, capability) {
  if (!CAPABILITIES[capability]) throw new TypeError(`Unknown capability ${capability}`);
  return Boolean(grant) && CAPABILITIES[capability](grant);
}

/**
 * True only when the item is granted and conformance-tested, so that it may support trusted
 * record state, a read-derived conclusion, a retry or an "atomic" label.
 */
export function isTrusted(grant, item) {
  if (!ASSURANCE_OF[item]) throw new TypeError(`Unknown assurance item ${item}`);
  if (!grant) return false;
  if (CAPABILITIES[item] && !CAPABILITIES[item](grant)) return false;
  return ASSURANCE_OF[item](grant) === TESTED;
}
