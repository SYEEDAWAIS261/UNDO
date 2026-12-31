'use strict';

/*
 * RFC 8785 canonical JSON and the typed digests of protocol v2
 * (docs/protocol/v2/07-auth-signatures-canonical-json-errors.md section 5).
 *
 * This is not v1 canonicalJson (serialize.js), which lists integer-like keys first. v1 keeps its own
 * function for its own hashes. Connectors never compute these digests: the server does.
 */

const crypto = require('node:crypto');
const { ProtocolInputError, checkNumberToken, hasLoneSurrogate } = require('./strict-json');

/**
 * RFC 8785 serialization of plain JSON data whose numbers follow UNDO-NUM-1. Keys are sorted by
 * UTF-16 code units (the default string order), numbers use the ECMAScript form (JSON.stringify),
 * strings are escaped only for '"', '\' and U+0000–U+001F, with lower-case \u00xx. Anything that is
 * not JSON data (undefined, functions, NaN, a lone surrogate) is refused rather than dropped.
 */
function jcs(value) {
  if (value === null) return 'null';
  if (value === true || value === false) return String(value);
  if (typeof value === 'string') {
    if (hasLoneSurrogate(value)) throw new ProtocolInputError('LONE_SURROGATE');
    return JSON.stringify(value);
  }
  if (typeof value === 'number') {
    if (!Number.isFinite(value)) throw new ProtocolInputError('NUMBER_OUT_OF_RANGE');
    const text = JSON.stringify(value);
    checkNumberToken(text);
    return text;
  }
  if (Array.isArray(value)) return `[${value.map(jcs).join(',')}]`;
  if (typeof value === 'object' && (Object.getPrototypeOf(value) === Object.prototype || Object.getPrototypeOf(value) === null)) {
    return `{${Object.keys(value).sort().map((key) => {
      if (hasLoneSurrogate(key)) throw new ProtocolInputError('LONE_SURROGATE');
      return `${JSON.stringify(key)}:${jcs(value[key])}`;
    }).join(',')}}`;
  }
  throw new ProtocolInputError('UNSUPPORTED_VALUE');
}

const DIGEST_TYPES = new Set(['event', 'instruction', 'group', 'manifest', 'grant', 'snapshot-page', 'snapshot-chain']);

/** "sha256:" + hex SHA-256 of UTF-8("undo-digest-v2\n" + type + "\n" + JCS(value)). */
function typedDigest(type, value) {
  if (!DIGEST_TYPES.has(type)) throw new TypeError(`Unknown digest type ${type}`);
  return `sha256:${crypto.createHash('sha256').update(`undo-digest-v2\n${type}\n${jcs(value)}`, 'utf8').digest('hex')}`;
}

const without = (object, keys) => Object.fromEntries(Object.entries(object).filter(([k]) => !keys.includes(k)));
const withoutExtensions = (value) => {
  if (Array.isArray(value)) return value.map(withoutExtensions);
  if (value && typeof value === 'object') return Object.fromEntries(Object.entries(value).filter(([k]) => !k.startsWith('x-')).map(([k, v]) => [k, withoutExtensions(v)]));
  return value;
};

/** The digest inputs exactly as 07 section 5.2 defines them. */
const digests = Object.freeze({
  event: (event) => {
    const value = without(event, ['sourceEventId', 'idempotencyKey', 'metadata']);
    if (value.status === undefined) value.status = 'PENDING';
    return typedDigest('event', value);
  },
  instruction: (instruction) => typedDigest('instruction', without(instruction, ['digest', 'lease', 'deadline', 'requestedBy', 'approvedBy'])),
  group: (group) => typedDigest('group', {
    groupId: group.groupId,
    failurePolicy: group.failurePolicy,
    steps: [...group.steps].sort((a, b) => a.step - b.step).map((s) => ({
      step: s.step, instanceId: s.instanceId, dependsOn: [...s.dependsOn].sort((a, b) => a - b), instructionDigest: s.instructionDigest,
    })),
  }),
  /** The validated manifest, x-* keys included. */
  manifest: (manifest) => typedDigest('manifest', manifest),
  /** One resource's granted capability set and its assurance; labels and x-* keys excluded. */
  grant: (grant) => typedDigest('grant', withoutExtensions(without(grant, ['label']))),
  snapshotPage: (page) => typedDigest('snapshot-page', page),
  snapshotChain: (prev, page) => typedDigest('snapshot-chain', { prev, page }),
});

module.exports = { jcs, typedDigest, digests, DIGEST_TYPES };
