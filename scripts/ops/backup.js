// Encrypted backup of UNDO's own database.
//
//   MONGODB_URI=... BACKUP_ENCRYPTION_KEY=... npm run backup -- --out ./backups [--db undo]
//   npm run backup -- --out ./backups --mode docker --compose infrastructure/docker/docker-compose.prod.yml
//
// The connection string is read from MONGODB_URI, never from the command line. --mode docker runs
// mongodump inside the compose service "mongo" (the official image includes it); --mode local runs
// mongodump from PATH or MONGO_TOOLS_DIR.
//
// Writes <id>.undo-backup (mongodump archive, gzip, then AES-256-GCM with BACKUP_ENCRYPTION_KEY) and
// <id>.manifest.json (per collection: count, checksum, indexes; the ids of the keys the stored
// secrets need; signed). Records the database before and after the dump: if they differ, writes
// happened meanwhile and the manifest says "consistent": false.
//
// Exit codes: 0 done, 1 refused or failed (nothing usable written), 3 done but not consistent.
import { readFileSync } from 'node:fs';
import { mkdir, writeFile } from 'node:fs/promises';
import { execFileSync } from 'node:child_process';
import crypto from 'node:crypto';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import {
  OpsError, assertSameServer, backupKey, compareDescriptions, connect, describeDatabase, encryptTo, maskUri, ms, now, parseArgs, runTool, signManifest,
} from './lib.js';

const ROOT = fileURLToPath(new URL('../..', import.meta.url));

function appVersion() {
  const version = JSON.parse(readFileSync(path.join(ROOT, 'package.json'), 'utf8')).version;
  let commit = null;
  try { commit = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: ROOT, stdio: ['ignore', 'pipe', 'ignore'] }).toString().trim(); } catch { /* not a git checkout */ }
  // Inside the ops container there is no checkout: the commit is given at build time.
  if (!commit && process.env.UNDO_COMMIT) commit = process.env.UNDO_COMMIT;
  return { version, commit };
}

const dbFromUri = (uri) => { try { return new URL(uri).pathname.replace(/^\//, '') || null; } catch { return null; } };

/** Makes one backup. Returns { manifest, archive, manifestFile }. */
export async function backup({ uri, db = dbFromUri(uri) || 'undo', out, mode = 'local', compose = [], service = 'mongo', env = process.env, log = () => {} }) {
  if (!uri) throw new OpsError('USAGE', 'Set MONGODB_URI to the database server to back up');
  if (!out) throw new OpsError('USAGE', '--out is required: the folder for the backup files');
  const key = backupKey(env);
  await mkdir(out, { recursive: true });
  const startedAt = now();
  const id = `undo-${db}-${startedAt.replace(/[:.]/g, '-')}-${crypto.randomBytes(3).toString('hex')}`;
  const archive = path.join(out, `${id}.undo-backup`);
  const connection = await connect(uri);
  try {
    if (mode === 'docker') await assertSameServer(connection, { compose, service });
    const before = await describeDatabase(connection, db);
    log(`Backing up ${maskUri(uri, db)}: ${before.collections.length} collections`);
    const start = performance.now();
    let file;
    await runTool('mongodump', [`--db=${db}`, '--archive', '--gzip', '--quiet'], {
      mode, uri, compose, service, toolsDir: env.MONGO_TOOLS_DIR, stdout: async (stream) => { file = await encryptTo(stream, archive, key, id); },
    });
    const dumpMs = ms(start);
    const after = await describeDatabase(connection, db);
    const changed = compareDescriptions(before, after);
    const manifest = signManifest({
      format: 1, id, startedAt, finishedAt: now(), dumpMs,
      source: { server: maskUri(uri, db).split('/')[0], db },
      app: appVersion(), tool: mode,
      consistent: changed.length === 0,
      collections: before.collections,
      secretKeyIds: [...new Set([...before.secretKeyIds, ...after.secretKeyIds])].sort(),
      legacySecrets: before.legacySecrets,
      archive: { file: path.basename(archive), bytes: file.bytes, sha256: file.sha256 },
    }, key);
    const manifestFile = path.join(out, `${id}.manifest.json`);
    await writeFile(manifestFile, `${JSON.stringify(manifest, null, 2)}\n`, { mode: 0o600 });
    return { manifest, archive, manifestFile, changedDuringBackup: changed };
  } finally {
    await connection.close();
  }
}

async function main() {
  const args = parseArgs(process.argv.slice(2), { values: ['out', 'db', 'mode', 'compose', 'service'] });
  const result = await backup({
    uri: process.env.MONGODB_URI, db: args.db, out: args.out, mode: args.mode || 'local',
    compose: args.compose ? args.compose.split(',') : [], service: args.service, log: (m) => console.log(m),
  });
  const { manifest } = result;
  console.log(`Backup ${manifest.id}`);
  console.log(`  ${manifest.collections.length} collections, ${manifest.collections.reduce((n, c) => n + c.count, 0)} documents, ${manifest.archive.bytes} bytes encrypted, ${manifest.dumpMs} ms`);
  console.log(`  Keys its secrets need: ${manifest.secretKeyIds.join(', ') || 'none'}${manifest.legacySecrets ? `, plus ${manifest.legacySecrets} in the older format` : ''}`);
  console.log(`  Files: ${result.archive}\n         ${result.manifestFile}`);
  if (!manifest.consistent) {
    console.log(`  Not consistent: the database changed during the backup (${result.changedDuringBackup.slice(0, 5).join('; ')}). A restore is then checked by collection, not exactly. Run it when writes are paused for an exact check.`);
    process.exitCode = 3;
  }
}

if (import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch((error) => { console.error(`Backup failed: ${error instanceof OpsError ? error.message : `${error.name}: ${error.message}`}`); process.exitCode = 1; });
}
