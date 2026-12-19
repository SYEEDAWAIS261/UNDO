import { ApiCredential, AuditLog, WebhookEndpoint } from '../models/index.js';
import { SecretError, keyRing as defaultRing } from '../utils/crypto.js';

/*
 * Re-encrypts stored secrets with the current encryption key, so that an older key can be removed.
 *
 * Safe to stop and to run again: each record is handled on its own, a record already under the
 * current key is skipped, and a record is only replaced if it still holds the value that was read
 * (a key rotated by a customer in the meantime is never overwritten). Every new value is decrypted
 * again before and after it is stored.
 *
 * Reports name records by their public id and give a reason code. They never contain a secret,
 * a ciphertext or a key.
 */

/** Every place a secret is stored. The context is the value the secret is bound to. */
export const SECRET_STORES = [
  { name: 'apiCredentials', label: 'API keys', model: ApiCredential },
  { name: 'webhookEndpoints', label: 'Webhook endpoints', model: WebhookEndpoint },
];

const emptyCounts = () => ({ total: 0, current: 0, reencrypted: 0, remaining: 0, changedMeanwhile: 0, failed: 0 });

/**
 * Counts what each store holds, without changing anything.
 * @returns {{ stores: object, unreadable: object[], remaining: number }}
 */
export const secretKeyStatus = ({ ring = defaultRing } = {}) => rotateSecrets({ ring, apply: false });

/**
 * Number of stored secrets not in the current key's format: one count per store, done inside the
 * database, so it costs no data transfer and no decryption however many secrets exist.
 */
export async function secretsNotUnderCurrentKey({ ring = defaultRing } = {}) {
  const prefix = new RegExp(`^v2\\.${ring.currentKeyId}\\.`);
  const counts = await Promise.all(SECRET_STORES.map((s) => s.model.countDocuments({ secretEncrypted: { $not: prefix } })));
  return counts.reduce((a, b) => a + b, 0);
}

/**
 * @param {object} options
 * @param {boolean} options.apply false reports only
 * @param {'current'|'legacy'} options.target 'legacy' writes the format of versions before key
 *   rotation, with the current key, for going back to such a version
 * @param {number} options.limit stop after this many records are rewritten (a first, small run)
 * @param {(line: object) => void} options.onProgress receives counts after each store
 */
export async function rotateSecrets({ ring = defaultRing, apply = false, target = 'current', limit = Infinity, batchSize = 100, onProgress = () => {} } = {}) {
  const stores = {};
  const failures = [];
  let written = 0;

  for (const store of SECRET_STORES) {
    const counts = emptyCounts();
    stores[store.name] = counts;
    let lastId = null;
    for (;;) {
      const batch = await store.model.find(lastId ? { _id: { $gt: lastId } } : {})
        .sort({ _id: 1 }).limit(batchSize).select('+secretEncrypted publicId').lean();
      if (!batch.length) break;
      lastId = batch.at(-1)._id;

      for (const doc of batch) {
        counts.total += 1;
        const context = doc.publicId;
        const state = ring.inspect(doc.secretEncrypted, context);
        const done = target === 'legacy' ? state.format === 'v1' && state.keyId === ring.currentKeyId : state.current;
        if (done) { counts.current += 1; continue; }

        let plain;
        try {
          plain = ring.decrypt(doc.secretEncrypted, context);
        } catch (error) {
          counts.failed += 1;
          failures.push({ store: store.name, id: doc.publicId, code: error instanceof SecretError ? error.code : 'ERROR', reason: error instanceof SecretError ? error.message : 'Unexpected error while decrypting' });
          continue;
        }
        if (!apply || written >= limit) { counts.remaining += 1; continue; }

        const next = target === 'legacy' ? ring.encryptLegacy(plain, context) : ring.encrypt(plain, context);
        if (ring.decrypt(next, context) !== plain) {
          counts.failed += 1;
          failures.push({ store: store.name, id: doc.publicId, code: 'VERIFY_FAILED', reason: 'The new value did not decrypt to the same secret. Nothing was stored' });
          continue;
        }
        const { modifiedCount } = await store.model.updateOne({ _id: doc._id, secretEncrypted: doc.secretEncrypted }, { $set: { secretEncrypted: next } });
        if (!modifiedCount) { counts.changedMeanwhile += 1; continue; }

        const stored = await store.model.findById(doc._id).select('+secretEncrypted').lean();
        if (stored?.secretEncrypted !== next) { counts.changedMeanwhile += 1; continue; } // replaced right after our write: a later run checks it
        if (ring.decrypt(stored.secretEncrypted, context) === plain) {
          counts.reencrypted += 1;
          written += 1;
        } else {
          counts.failed += 1;
          failures.push({ store: store.name, id: doc.publicId, code: 'VERIFY_FAILED', reason: 'The stored value could not be read back. Run again' });
        }
      }
    }
    onProgress({ store: store.label, ...counts });
  }

  const sum = (key) => Object.values(stores).reduce((n, c) => n + c[key], 0);
  const report = {
    mode: apply ? 'apply' : 'check',
    target,
    currentKeyId: ring.currentKeyId,
    stores,
    reencrypted: sum('reencrypted'),
    // Still under another key: run again. Includes records changed while this ran.
    remaining: sum('remaining') + sum('changedMeanwhile'),
    failed: failures.length,
    failures,
  };
  report.complete = report.remaining === 0 && report.failed === 0;

  if (apply) {
    await AuditLog.create({
      category: 'security', action: 'encryption.secrets_reencrypted', actor: { label: 'rotate-secrets command' },
      details: { target, currentKeyId: ring.currentKeyId, reencrypted: report.reencrypted, remaining: report.remaining, failed: report.failed, failedIds: failures.slice(0, 50).map((f) => f.id) },
    });
  }
  return report;
}
