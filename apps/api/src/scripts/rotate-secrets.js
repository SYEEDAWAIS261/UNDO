// Re-encrypts stored API secrets and webhook signing secrets with the current ENCRYPTION_KEY.
//
//   npm run keys:rotate                  Check only: what would change. Changes nothing.
//   npm run keys:rotate -- --apply       Re-encrypt. Safe to stop and to run again.
//   npm run keys:rotate -- --apply --limit 10       Re-encrypt at most 10 records, as a first test.
//   npm run keys:rotate -- --apply --to-legacy      Write the older format, before going back to
//                                                   a version of UNDO without key rotation.
//
// Every check decrypts every stored secret. --apply ends with a verification of all of them.
// Ctrl+C stops after the record in hand (press it twice to end at once).
//
// Exit codes: 0 completed: every secret decrypts and uses the current key (or the older format)
//             2 incomplete: some still use an older key. Run with --apply (again)
//             1 failed (some cannot be decrypted), stopped, interrupted, not started, or a wrong option
//
// It prints counts, record ids and reason codes. It never prints a key or a secret.
import { connectDatabase, disconnectDatabase } from '../config/database.js';
import { SECRET_STORES, rotateSecrets } from '../services/secret-rotation.service.js';
import { keyRing } from '../utils/crypto.js';
import { USAGE, parseRotateArgs } from './rotate-secrets-args.js';

// Checked before anything connects to the database.
const options = parseRotateArgs(process.argv.slice(2));
if (options.error) {
  console.error(`${options.error}\n${USAGE}`);
  process.exit(1);
}
if (options.help) {
  console.log(USAGE);
  process.exit(0);
}
const { apply, limit, json } = options;
const target = options.legacy ? 'legacy' : 'current';
const say = (line = '') => { if (!json) console.log(line); };

let stopRequested = false;
const onSignal = (signal) => {
  if (stopRequested) process.exit(1); // the second Ctrl+C ends at once
  stopRequested = true;
  console.error(`${signal} received: stopping after the record in hand. Press Ctrl+C again to end at once.`);
};
process.on('SIGINT', onSignal);
process.on('SIGTERM', onSignal);
const EXIT = { completed: 0, incomplete: 2, failed: 1, stopped: 1, interrupted: 1, not_started: 1 };

try {
  await connectDatabase();
  say(`Current key: ${keyRing.currentKeyId}. Previous keys: ${keyRing.keyIds.slice(1).join(', ') || 'none'}.`);
  say(apply ? `Re-encrypting${target === 'legacy' ? ' in the older format' : ''}${Number.isFinite(limit) ? `, at most ${limit} records` : ''}.` : 'Checking only. Nothing is changed. Add --apply to re-encrypt.');
  const report = await rotateSecrets({
    apply, target, limit, shouldStop: () => stopRequested,
    onProgress: (p) => say(`  Pass ${p.pass}: ${p.reencrypted} re-encrypted so far. Verification: ${p.remaining} still to do, ${p.failed} cannot be read`),
  });
  if (json) console.log(JSON.stringify(report, null, 2));
  if (report.outcome === 'not_started') {
    say('Nothing was changed: the audit log could not be written. Check the database, then run again.');
    process.exitCode = 1;
    // No process.exit() here: the finally block below must still close the database connection.
  } else {
    if (report.runId) say(`Run ${report.runId}: ${report.passes} pass(es).`);
    for (const store of SECRET_STORES) {
      const c = report.stores[store.name];
      say(`  ${store.label}: ${c.total} stored, ${c.verified} verified under the ${target === 'legacy' ? 'older format' : 'current key'}, ${c.reencrypted} re-encrypted, ${c.remaining} still to do, ${c.failed} cannot be read`);
    }
    for (const f of report.failures) say(`  Cannot be read: ${f.store} ${f.id}: ${f.code}. ${f.reason}`);
    say();
    if (report.outcome === 'stopped') {
      say('Stopped. Everything done so far is complete and readable. Run the same command again to continue.');
    } else if (report.outcome === 'interrupted') {
      say(`Interrupted by an error: ${report.error?.message || report.error?.name}. Everything done so far is complete and readable. Run the same command again to continue.`);
    } else if (report.failed) {
      say(`${report.failed} secret(s) cannot be decrypted with the configured keys. Add the key that encrypted them to ENCRYPTION_PREVIOUS_KEYS, or ask the owners to rotate those keys. Do not remove any key yet.`);
      process.exitCode = 1;
    } else if (report.remaining) {
      say(`${report.remaining} secret(s) still use an older key. Run "npm run keys:rotate -- --apply"${apply ? ' again' : ''}. Keep ENCRYPTION_PREVIOUS_KEYS until this reports none.`);
      if (report.passes > 1) say('New secrets under an older key kept appearing. Is an API or worker process still running with the old settings?');
    } else {
      say(target === 'legacy'
        ? 'Every secret is stored in the older format with the current key.'
        : 'Every secret uses the current key. Previous keys can now be removed from ENCRYPTION_PREVIOUS_KEYS.');
    }
    if (report.auditStored === false) say(`Warning: the audit entry for run ${report.runId} could not be stored. The rotation itself ended as "${report.outcome}".`);
    process.exitCode = EXIT[report.outcome];
  }
} catch (error) {
  // A database address can contain a password. It is never printed.
  console.error(`The command failed: ${String(error.message).replace(/(mongodb(\+srv)?:\/\/)[^@/\s]*@/gi, '$1***@')}`);
  process.exitCode = 1;
} finally {
  await disconnectDatabase().catch(() => {});
}
