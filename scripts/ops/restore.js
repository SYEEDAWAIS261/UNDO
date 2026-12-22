// Restores an encrypted backup of UNDO's database, by default into a NEW database.
//
//   MONGODB_URI=... BACKUP_ENCRYPTION_KEY=... npm run restore -- --backup ./backups/<id>.undo-backup --target-db undo_restored
//
// Before anything is written: the manifest's signature and the archive's checksum are checked, and
// the archive decrypts and passes its authentication tag. Then mongorestore writes it under the
// target database name, and the result is compared with the manifest: per collection the count,
// checksum and indexes. Finally, the ids of the keys the stored secrets need are compared with
// ENCRYPTION_KEY and ENCRYPTION_PREVIOUS_KEYS in this environment.
//
// Refused: a target database that already holds collections, and the backup's own database on the
// same server. Both only with --replace-live --confirm <target database name>, which replaces it.
//
// Exit codes: 0 restored and verified; 1 refused or failed before writing; 2 restored but the copy
// differs from the manifest; 4 restored and verified, but keys its secrets need are not configured.
import { readFile } from 'node:fs/promises';
import { createReadStream } from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import {
  OpsError, assertSameServer, backupKey, checkManifest, compareDescriptions, connect, decryptToTemp, describeDatabase, maskUri, missingKeyIds, ms, parseArgs, runTool, sha256File,
} from './lib.js';

export async function readBackup(file, manifestFile, key) {
  const manifest = JSON.parse(await readFile(manifestFile || file.replace(/\.undo-backup$/, '.manifest.json'), 'utf8'));
  checkManifest(manifest, key);
  if (path.basename(file) !== manifest.archive.file) throw new OpsError('MANIFEST_MISMATCH', 'This manifest belongs to another backup file');
  if (await sha256File(file) !== manifest.archive.sha256) throw new OpsError('ARCHIVE_DAMAGED', 'The backup file does not match its manifest: it was changed or damaged');
  return manifest;
}

/** Refuses a restore that would overwrite data, unless it is explicitly confirmed. */
export async function assertTargetSafe({ connection, uri, manifest, targetDb, replaceLive, confirm }) {
  if (!targetDb || !/^[\w-]{1,60}$/.test(targetDb)) throw new OpsError('USAGE', '--target-db is required: letters, digits, _ and - only');
  const sameServer = maskUri(uri, targetDb).split('/')[0] === manifest.source.server;
  const isSource = sameServer && targetDb === manifest.source.db;
  const existing = (await connection.useDb(targetDb, { useCache: false }).db.listCollections({}, { nameOnly: true }).toArray()).filter((c) => !c.name.startsWith('system.'));
  if (!isSource && !existing.length) return { replace: false };
  const why = isSource ? `"${targetDb}" is the database this backup was taken from` : `"${targetDb}" already holds ${existing.length} collections`;
  if (!replaceLive) throw new OpsError('TARGET_NOT_EMPTY', `Refused: ${why}. Restore into a new database, or replace it with --replace-live --confirm ${targetDb} after taking a fresh backup`);
  if (confirm !== targetDb) throw new OpsError('CONFIRMATION_MISMATCH', `--replace-live needs --confirm ${targetDb}`);
  return { replace: true };
}

/** Restores and verifies. Returns a report; throws OpsError when refused or failed before writing. */
export async function restore({ uri, file, manifestFile, targetDb, replaceLive = false, confirm, mode = 'local', compose = [], service = 'mongo', env = process.env }) {
  if (!uri) throw new OpsError('USAGE', 'Set MONGODB_URI to the database server to restore into');
  if (!file) throw new OpsError('USAGE', '--backup is required');
  const key = backupKey(env);
  const manifest = await readBackup(file, manifestFile, key);
  const connection = await connect(uri);
  const report = { backup: manifest.id, target: maskUri(uri, targetDb), consistentBackup: manifest.consistent };
  try {
    if (mode === 'docker') await assertSameServer(connection, { compose, service });
    const { replace } = await assertTargetSafe({ connection, uri, manifest, targetDb, replaceLive, confirm });
    let start = performance.now();
    const plain = await decryptToTemp(file, key, manifest.id);
    report.decryptMs = ms(start);
    try {
      start = performance.now();
      const args = ['--gzip', `--nsFrom=${manifest.source.db}.*`, `--nsTo=${targetDb}.*`, '--quiet', ...(replace ? ['--drop'] : [])];
      if (mode === 'docker') await runTool('mongorestore', ['--archive', ...args], { mode, compose, service, toolsDir: env.MONGO_TOOLS_DIR, stdin: createReadStream(plain.file) });
      else await runTool('mongorestore', [`--archive=${plain.file}`, ...args], { mode, uri, toolsDir: env.MONGO_TOOLS_DIR });
      report.restoreMs = ms(start);
    } finally {
      await plain.cleanup();
    }
    start = performance.now();
    const actual = await describeDatabase(connection, targetDb);
    const problems = compareDescriptions(manifest, actual);
    // A backup taken while writes went on is compared by collection only: no checksum or exact count.
    report.problems = manifest.consistent ? problems : problems.filter((p) => p.endsWith('missing') || p.includes('not in the backup') || p.includes('indexes missing'));
    report.verifyMs = ms(start);
    report.documents = actual.collections.reduce((n, c) => n + c.count, 0);
    report.missingKeyIds = missingKeyIds(manifest, env);
    report.outcome = report.problems.length ? 'MISMATCH' : report.missingKeyIds.length ? 'KEYS_MISSING' : 'VERIFIED';
    return report;
  } finally {
    await connection.close();
  }
}

export const EXIT = { VERIFIED: 0, MISMATCH: 2, KEYS_MISSING: 4 };

async function main() {
  const args = parseArgs(process.argv.slice(2), { flags: ['replace-live'], values: ['backup', 'manifest', 'target-db', 'confirm', 'mode', 'compose', 'service'] });
  const report = await restore({
    uri: process.env.MONGODB_URI, file: args.backup, manifestFile: args.manifest, targetDb: args['target-db'],
    replaceLive: Boolean(args['replace-live']), confirm: args.confirm, mode: args.mode || 'local', compose: args.compose ? args.compose.split(',') : [], service: args.service,
  });
  console.log(`Restored ${report.backup} into ${report.target}: ${report.documents} documents, ${report.restoreMs} ms`);
  if (report.problems.length) console.log(`The copy differs from the backup:\n  ${report.problems.join('\n  ')}`);
  else console.log(report.consistentBackup ? 'Every collection matches the backup: counts, checksums and indexes.' : 'Every collection and index is there. The backup was taken during writes, so counts were not compared exactly.');
  if (report.missingKeyIds.length) console.log(`Not configured: the keys ${report.missingKeyIds.join(', ')} that stored secrets need. Add them to ENCRYPTION_PREVIOUS_KEYS before the API uses this copy.`);
  process.exitCode = EXIT[report.outcome];
}

if (import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch((error) => { console.error(`Restore failed: ${error instanceof OpsError ? error.message : `${error.name}: ${error.message}`}`); process.exitCode = 1; });
}
