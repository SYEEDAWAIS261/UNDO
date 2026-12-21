import { ApiCredential, TwoFactor, WebhookEndpoint } from '../models/index.js';
import { SecretError, keyRing as defaultRing, randomId } from '../utils/crypto.js';
import { audit } from './audit.service.js';

/*
 * Re-encrypts stored secrets with the current encryption key, so that an older key can be removed.
 *
 * Safe to stop and to run again: each record is handled on its own, a record is only replaced if it
 * still holds the value that was read (a key rotated by a customer in the meantime is never
 * overwritten), and every new value is decrypted again before and after it is stored.
 *
 * Every check decrypts every stored secret. A run with --apply ends only after a verification scan,
 * started after its last write, found no readable secret under an older key, and a final count
 * inside the database found no value without the target key's prefix.
 *
 * Each --apply run writes two audit entries with the same run id: "encryption.rotation_started"
 * before anything is changed (if it cannot be stored, nothing is changed), and
 * "encryption.rotation_finished" with the outcome. A started entry without a finished one is a run
 * that was killed outright.
 *
 * Reports name records by their public id and give a reason code. They never contain a secret,
 * a ciphertext or a key.
 */

/**
 * Every place a secret is stored. Naming rule: a field holding an encrypted secret ends in
 * "Encrypted", and is bound to the record's publicId. tests/api/secret-stores.test.js fails when a
 * model has such a field that is not listed here.
 */
export const SECRET_STORES = [
  { name: 'apiCredentials', label: 'API keys', model: ApiCredential, field: 'secretEncrypted' },
  { name: 'webhookEndpoints', label: 'Webhook endpoints', model: WebhookEndpoint, field: 'secretEncrypted' },
  { name: 'twoFactor', label: 'Two-factor secrets', model: TwoFactor, field: 'secretEncrypted' },
];

/** --apply stops after this many rewrite passes if records under an older key keep appearing. */
export const MAX_PASSES = 10;

// verified: decrypted successfully and already under the target key.
// remaining: decrypted successfully but under an older key (or the newer format, with --to-legacy).
const emptyCounts = () => ({ total: 0, verified: 0, reencrypted: 0, remaining: 0, changedMeanwhile: 0, failed: 0 });

/** The prefix every value has once it is under the target key. */
const targetPrefix = (ring, target) => (target === 'legacy' ? /^v1\./ : new RegExp(`^v2\\.${ring.currentKeyId}\\.`));

/** Values without the target prefix: one count per store, done inside the database, no decryption. */
async function countWithoutPrefix(ring, target) {
  const prefix = targetPrefix(ring, target);
  const counts = await Promise.all(SECRET_STORES.map((s) => s.model.countDocuments({ [s.field]: { $not: prefix } })));
  return counts.reduce((a, b) => a + b, 0);
}

/**
 * Number of stored secrets not in the current key's format. Quick: nothing is read or decrypted, so a
 * damaged value that carries the current key id is not found. "npm run keys:rotate" checks fully.
 */
export const secretsNotUnderCurrentKey = ({ ring = defaultRing } = {}) => countWithoutPrefix(ring, 'current');

/**
 * The start-up warning of the API and the worker. Quick, by design: values are grouped by format and
 * key id inside the database, and nothing is decrypted. So it cannot find a damaged value, nor tell
 * which key an older-format (v1) value needs. "npm run keys:rotate" checks every secret fully.
 */
export async function warnAboutSecretKeys(log, processName, { ring = defaultRing } = {}) {
  try {
    if (!(await countWithoutPrefix(ring, 'current'))) return;
    const groups = await Promise.all(SECRET_STORES.map((s) => {
      const value = { $ifNull: [`$${s.field}`, ''] };
      return s.model.aggregate([
        { $project: { kind: { $cond: [
          { $regexMatch: { input: value, regex: /^v2\.[0-9a-f]{12}\./ } }, { $substrCP: [value, 3, 12] },
          { $cond: [{ $regexMatch: { input: value, regex: /^v1\./ } }, 'v1', 'unknown'] },
        ] } } },
        { $group: { _id: '$kind', n: { $sum: 1 } } },
      ]);
    }));
    let missing = 0;
    let older = 0;
    for (const { _id: kind, n } of groups.flat()) {
      if (kind === ring.currentKeyId) continue;
      if (kind === 'v1' || ring.keyIds.includes(kind)) older += n;
      else missing += n; // a key id that is not configured, or an unknown format
    }
    if (missing) log.error(`${processName}: ${missing} stored secret(s) need an encryption key that is not configured, or have an unknown format. Those API keys and webhooks fail until the missing key is added to ENCRYPTION_PREVIOUS_KEYS. Details: npm run keys:rotate`);
    if (older) log.warn(`${processName}: ${older} stored secret(s) still use a previous key or the older format. Run "npm run keys:rotate -- --apply" before removing a key. This is a quick check: npm run keys:rotate checks every secret`);
  } catch (err) {
    log.warn({ err }, `${processName}: could not check stored secrets`);
  }
}

/**
 * One pass over every store, page by page in _id order. Each record is decrypted first. With
 * `write`, a readable record not under the target key is re-encrypted, while `budget` allows.
 * A record created during the pass behind its position is not seen: the caller handles that.
 */
async function scan({ ring, target, write, budget, totals, batchSize, hooks, shouldStop, pass, phase }) {
  const stores = {};
  const failures = [];
  const prefix = targetPrefix(ring, target);
  let unreadableWithoutPrefix = 0;

  for (const store of SECRET_STORES) {
    const counts = emptyCounts();
    stores[store.name] = counts;
    let lastId = null;
    for (;;) {
      const batch = await store.model.find(lastId ? { _id: { $gt: lastId } } : {})
        .sort({ _id: 1 }).limit(batchSize).select(`+${store.field} publicId`).lean();
      if (!batch.length) break;
      lastId = batch.at(-1)._id;

      for (const doc of batch) {
        if (shouldStop()) throw new Stopped(); // between records: the record in hand is always finished
        await visit(store, doc, counts);
        await hooks.afterRecord?.({ pass, phase, store: store.name, doc });
      }
    }
  }
  return { stores, failures, unreadableWithoutPrefix };

  async function visit(store, doc, counts) {
    counts.total += 1;
    const context = doc.publicId;
    const value = doc[store.field];
    // Every value is decrypted first, also one that names the current key: only a successful
    // decryption proves that the secret can be used.
    let plain;
    try {
      plain = ring.decrypt(value, context);
    } catch (error) {
      counts.failed += 1;
      if (!prefix.test(String(value))) unreadableWithoutPrefix += 1;
      failures.push({ store: store.name, id: doc.publicId, code: error instanceof SecretError ? error.code : 'ERROR', reason: error instanceof SecretError ? error.message : 'Unexpected error while decrypting' });
      return;
    }
    const state = ring.inspect(value, context);
    const done = target === 'legacy' ? state.format === 'v1' && state.keyId === ring.currentKeyId : state.current;
    if (done) { counts.verified += 1; return; }
    if (!write || budget.used >= budget.limit) { counts.remaining += 1; return; }

    const next = target === 'legacy' ? ring.encryptLegacy(plain, context) : ring.encrypt(plain, context);
    if (ring.decrypt(next, context) !== plain) {
      counts.failed += 1;
      failures.push({ store: store.name, id: doc.publicId, code: 'VERIFY_FAILED', reason: 'The new value did not decrypt to the same secret. Nothing was stored' });
      return;
    }
    // Run totals are counted record by record, so a stopped or interrupted run reports what it did.
    const run = totals[store.name];
    const { modifiedCount } = await store.model.updateOne({ _id: doc._id, [store.field]: value }, { $set: { [store.field]: next } });
    if (!modifiedCount) { counts.changedMeanwhile += 1; run.changedMeanwhile += 1; return; }

    const stored = (await store.model.findById(doc._id).select(`+${store.field}`).lean())?.[store.field];
    if (stored !== next) { counts.changedMeanwhile += 1; run.changedMeanwhile += 1; return; } // replaced right after our write: the verification decides
    if (ring.decrypt(stored, context) === plain) {
      counts.reencrypted += 1;
      run.reencrypted += 1;
      budget.used += 1;
    } else {
      counts.failed += 1;
      failures.push({ store: store.name, id: doc.publicId, code: 'VERIFY_FAILED', reason: 'The stored value could not be read back. Run again' });
    }
  }
}

class Stopped extends Error {}

/** For an interruption, only the error's name and code are kept: a message can hold a database address. */
const describeError = (error) => ({ name: String(error?.name || 'Error'), code: error?.code ?? null });
const hidePasswords = (text) => String(text).replace(/(mongodb(\+srv)?:\/\/)[^@/\s]*@/gi, '$1***@');

/**
 * Checks every stored secret without changing anything. Returns the same report as rotateSecrets().
 */
export const secretKeyStatus = ({ ring = defaultRing } = {}) => rotateSecrets({ ring, apply: false });

/**
 * @param {object} options
 * @param {boolean} options.apply false checks only and writes nothing
 * @param {'current'|'legacy'} options.target 'legacy' writes the format of versions before key
 *   rotation, with the current key, for going back to such a version
 * @param {number} options.limit re-encrypt at most this many records, in one pass (a first, small run)
 * @param {(pass: object) => void} options.onProgress receives counts after each pass
 * @param {() => boolean} options.shouldStop checked between records; true ends the run as 'stopped'
 * @param {object} options.hooks for tests: afterRecord({ pass, phase, store, doc })
 * @returns {Promise<object>} { mode, target, currentKeyId, runId, outcome, complete, passes, stores,
 *   verified, reencrypted, changedMeanwhile, remaining, failed, failures, finalCount, auditStored, error }
 *   outcome: 'completed' | 'incomplete' (some still need re-encrypting) | 'failed' (some cannot be
 *   decrypted) | with apply also 'stopped', 'interrupted' (an error, such as a lost database) and
 *   'not_started' (the started audit entry could not be stored: nothing was changed).
 *   It does not throw for database errors during an apply run: they end it as 'interrupted'.
 */
export async function rotateSecrets({ ring = defaultRing, apply = false, target = 'current', limit = Infinity, batchSize = 100, onProgress = () => {}, shouldStop = () => false, hooks = {} } = {}) {
  const common = { ring, target, batchSize, hooks, shouldStop };
  const totals = Object.fromEntries(SECRET_STORES.map((s) => [s.name, { reencrypted: 0, changedMeanwhile: 0 }]));
  const budget = { limit, used: 0 };
  let passes = 0;
  let verification;
  let finalCount;

  if (!apply) {
    verification = await scan({ ...common, write: false, pass: 0, phase: 'verify' });
    finalCount = await countWithoutPrefix(ring, target);
    const summary = summarize(verification, finalCount, totals);
    const outcome = summary.failed ? 'failed' : summary.remaining ? 'incomplete' : 'completed';
    return { mode: 'check', target, currentKeyId: ring.currentKeyId, outcome, complete: outcome === 'completed', passes, ...summary };
  }

  const runId = `rot_${randomId(16)}`;
  const actor = { label: 'rotate-secrets command' };
  const head = { mode: 'apply', target, currentKeyId: ring.currentKeyId, runId };
  const started = await audit({
    category: 'security', action: 'encryption.rotation_started', actor, target: runId,
    details: { runId, target, currentKeyId: ring.currentKeyId, limit: Number.isFinite(limit) ? limit : null },
  });
  if (!started) {
    // Every run that changes secrets has a stored started entry: without one, nothing is changed.
    return { ...head, outcome: 'not_started', complete: false, passes: 0, ...summarize(emptyScan(), 0, totals), remaining: null, auditStored: false, reason: 'The audit log could not be written' };
  }

  let outcome;
  let error = null;
  try {
    while (passes < MAX_PASSES) {
      passes += 1;
      await scan({ ...common, write: true, budget, totals, pass: passes, phase: 'rewrite' });
      // A separate scan, started after the last write, decides whether anything is left.
      verification = await scan({ ...common, write: false, pass: passes, phase: 'verify' });
      finalCount = await countWithoutPrefix(ring, target);
      onProgress({ pass: passes, ...summarize(verification, finalCount, totals) });
      if (!lateOrRemaining(verification, finalCount)) break;
      if (Number.isFinite(limit)) break; // --limit: exactly one rewrite pass
    }
  } catch (caught) {
    if (caught instanceof Stopped) outcome = 'stopped';
    else { outcome = 'interrupted'; error = { ...describeError(caught), message: hidePasswords(caught?.message).slice(0, 300) }; }
  }

  // The outcome is decided from the rotation alone, before the finished entry is written.
  const finished = Boolean(outcome);
  const summary = summarize(verification || emptyScan(), finalCount ?? 0, totals);
  if (!finished) outcome = summary.failed ? 'failed' : summary.remaining ? 'incomplete' : 'completed';
  else summary.remaining = null; // stopped or interrupted: not verified after the last write
  const report = { ...head, outcome, complete: outcome === 'completed', passes, ...summary, error };

  // Written in every case that reaches this point. Its failure never changes the outcome.
  report.auditStored = await audit({
    category: 'security', action: 'encryption.rotation_finished', actor, target: runId,
    details: {
      runId, target, currentKeyId: ring.currentKeyId, outcome, passes, reencrypted: report.reencrypted, changedMeanwhile: report.changedMeanwhile,
      remaining: report.remaining, failed: report.failed, failedIds: report.failures.slice(0, 50).map((f) => f.id), ...(error ? { error: describeError(error) } : {}),
    },
  });
  return report;
}

function emptyScan() {
  return { stores: Object.fromEntries(SECRET_STORES.map((s) => [s.name, emptyCounts()])), failures: [], unreadableWithoutPrefix: 0 };
}

/**
 * Readable records under an older key, plus values the final count found without the target prefix
 * that the verification scan did not account for (created or replaced behind its position).
 */
function lateOrRemaining(verification, finalCount) {
  const remaining = Object.values(verification.stores).reduce((n, c) => n + c.remaining, 0);
  const late = Math.max(0, finalCount - remaining - verification.unreadableWithoutPrefix);
  return remaining + late;
}

function summarize(verification, finalCount, totals) {
  const stores = Object.fromEntries(Object.entries(verification.stores).map(([name, c]) => [name, {
    ...c, ...totals[name],
    current: c.verified, // the name used before 19 December 2026, kept for --json readers
  }]));
  const sum = (key) => Object.values(stores).reduce((n, c) => n + c[key], 0);
  return {
    stores,
    verified: sum('verified'),
    reencrypted: sum('reencrypted'),
    changedMeanwhile: sum('changedMeanwhile'),
    remaining: lateOrRemaining(verification, finalCount),
    failed: verification.failures.length,
    failures: verification.failures,
    finalCount,
  };
}
