// Re-encrypts stored API secrets and webhook signing secrets with the current ENCRYPTION_KEY.
//
//   npm run keys:rotate                  Check only: what would change. Changes nothing.
//   npm run keys:rotate -- --apply       Re-encrypt. Safe to stop and to run again.
//   npm run keys:rotate -- --apply --limit 10       Re-encrypt at most 10 records, as a first test.
//   npm run keys:rotate -- --apply --to-legacy      Write the older format, before going back to
//                                                   a version of UNDO without key rotation.
//
// Exit codes: 0 all secrets use the current key (or the older format, with --to-legacy)
//             2 some still use an older key: run with --apply (again)
//             1 some cannot be decrypted with any configured key, or the command failed
//
// It prints counts, record ids and reason codes. It never prints a key or a secret.
import { connectDatabase, disconnectDatabase } from '../config/database.js';
import { rotateSecrets } from '../services/secret-rotation.service.js';
import { keyRing } from '../utils/crypto.js';

const args = process.argv.slice(2);
const known = new Set(['--apply', '--to-legacy', '--limit', '--json']);
const unknown = args.filter((a, i) => a.startsWith('--') && !known.has(a) && args[i - 1] !== '--limit');
const limitAt = args.indexOf('--limit');
const limit = limitAt === -1 ? Infinity : Number(args[limitAt + 1]);
if (unknown.length || !(limit > 0)) {
  console.error('Usage: npm run keys:rotate -- [--apply] [--limit N] [--to-legacy] [--json]');
  process.exit(1);
}
const apply = args.includes('--apply');
const target = args.includes('--to-legacy') ? 'legacy' : 'current';
const json = args.includes('--json');
const say = (line = '') => { if (!json) console.log(line); };

try {
  await connectDatabase();
  say(`Current key: ${keyRing.currentKeyId}. Previous keys: ${keyRing.keyIds.slice(1).join(', ') || 'none'}.`);
  say(apply ? `Re-encrypting${target === 'legacy' ? ' in the older format' : ''}${Number.isFinite(limit) ? `, at most ${limit} records` : ''}.` : 'Checking only. Nothing is changed. Add --apply to re-encrypt.');
  const report = await rotateSecrets({
    apply, target, limit,
    onProgress: (c) => say(`  ${c.store}: ${c.total} stored, ${c.current} already done, ${c.reencrypted} re-encrypted, ${c.remaining + c.changedMeanwhile} still to do, ${c.failed} cannot be read`),
  });
  if (json) console.log(JSON.stringify(report, null, 2));
  for (const f of report.failures) say(`  Cannot be read: ${f.store} ${f.id}: ${f.code}. ${f.reason}`);
  say();
  if (report.failed) {
    say(`${report.failed} secret(s) cannot be decrypted with the configured keys. Add the key that encrypted them to ENCRYPTION_PREVIOUS_KEYS, or ask the owners to rotate those keys. Do not remove any key yet.`);
    process.exitCode = 1;
  } else if (report.remaining) {
    say(`${report.remaining} secret(s) still use an older key. Run "npm run keys:rotate -- --apply"${apply ? ' again' : ''}. Keep ENCRYPTION_PREVIOUS_KEYS until this reports none.`);
    process.exitCode = 2;
  } else {
    say(target === 'legacy'
      ? 'Every secret is stored in the older format with the current key.'
      : 'Every secret uses the current key. Previous keys can now be removed from ENCRYPTION_PREVIOUS_KEYS.');
  }
} catch (error) {
  // A database address can contain a password. It is never printed.
  console.error(`The command failed: ${String(error.message).replace(/(mongodb(\+srv)?:\/\/)[^@/\s]*@/gi, '$1***@')}`);
  process.exitCode = 1;
} finally {
  await disconnectDatabase().catch(() => {});
}
