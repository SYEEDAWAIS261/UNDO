// Disaster-recovery drill on a TEST installation: back up, restore into a new scratch database on
// the same server, prove the copy is complete and usable, report the times, then remove the copy.
//
//   TEST_INSTALLATION=true MONGODB_URI=... BACKUP_ENCRYPTION_KEY=... ENCRYPTION_KEY=... JWT_SECRET=... \
//     npm run drill -- --out ./drill-results [--mode docker --compose a.yml,b.yml]
//
// Steps: 1 backup (repeated up to 3 times until no write happened during it, so the check is exact)
//        2 restore into <db>_drill_<time> and compare every collection with the manifest
//        3 every stored secret decrypts with this environment's keys (npm run keys:rotate, check only)
//        4 an API process starts on the copy and answers /health/ready; with --smoke-email and
//          UNDO_PASSWORD, scripts/smoke-test.js runs against it
//        5 the scratch database and the drill's backup files are removed (keep them with --keep)
// The source database is only read. A real production drill needs --production, which is refused
// unless TEST_INSTALLATION is unset: it is a separate decision (infrastructure/deployment/BACKUP-AND-RECOVERY.md).
//
// Writes drill-report.json and drill-report.md to --out. Exit codes: 0 passed, 1 failed or refused.
import { spawn } from 'node:child_process';
import { mkdir, rm, writeFile } from 'node:fs/promises';
import net from 'node:net';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { backup } from './backup.js';
import { restore } from './restore.js';
import { OpsError, connect, maskUri, ms, now, parseArgs } from './lib.js';

const ROOT = fileURLToPath(new URL('../..', import.meta.url));

export function assertDrillAllowed(env, { production }) {
  const test = env.TEST_INSTALLATION === 'true';
  if (production && test) throw new OpsError('USAGE', '--production is for a real installation; this one says TEST_INSTALLATION=true');
  if (!production && !test) throw new OpsError('NOT_A_TEST_INSTALLATION', 'Refused: set TEST_INSTALLATION=true for a test installation. A drill on production data is a separate, approved step (--production)');
}

/**
 * The database must say the same: its API and worker record TEST_INSTALLATION when they start
 * (collection installationmarks). A missing record counts as production.
 */
export async function assertDatabaseAllowed(connection, db, { production }) {
  const mark = await connection.useDb(db, { useCache: false }).db.collection('installationmarks').findOne({ _id: 'installation' });
  const test = mark?.testInstallation === true;
  if (!production && !test) throw new OpsError('NOT_A_TEST_INSTALLATION', `Refused: the database ${db} does not belong to a test installation (its API and worker have not started with TEST_INSTALLATION=true). A drill on production data needs --production`);
  if (production && test) throw new OpsError('USAGE', `--production is for a real installation; the database ${db} belongs to a test installation`);
}

const freePort = () => new Promise((resolve, reject) => {
  const server = net.createServer();
  server.listen(0, '127.0.0.1', () => { const { port } = server.address(); server.close(() => resolve(port)); });
  server.on('error', reject);
});

/** Runs a Node script with the given environment; resolves with its exit code. Output is not kept. */
function runNode(script, args, env, { timeoutMs = 300_000 } = {}) {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, [path.join(ROOT, script), ...args], { env, stdio: ['ignore', 'ignore', 'ignore'] });
    const timer = setTimeout(() => child.kill('SIGKILL'), timeoutMs);
    child.on('close', (code) => { clearTimeout(timer); resolve(code ?? 1); });
  });
}

/**
 * The environment of the API on the copy. No job worker, no email (EMAIL_DISABLED, which production
 * requires when there is no SMTP_URL) and no archive folder: the copy
 * holds the source's queued jobs (emails, webhook restores to customers' applications), and none of
 * them may run from it.
 */
export const copyApiEnv = (env, uri, port) => ({
  ...env, MONGODB_URI: uri, PORT: String(port), NODE_ENV: 'production', APP_URL: `http://localhost:${port}`,
  WORKER_INLINE: 'false', SMTP_URL: '', EMAIL_DISABLED: 'true', ARCHIVE_DIR: '', LOG_LEVEL: 'error',
  // Production refuses per-process counters, whatever the operator's environment has.
  RATE_LIMIT_STORE: 'mongo',
});

/** Starts the API on the restored copy and waits for /health/ready. Returns { readyMs, stop }. */
async function startApi(env, uri) {
  const port = await freePort();
  const start = performance.now();
  const child = spawn(process.execPath, [path.join(ROOT, 'apps/api/src/server.js')], {
    env: copyApiEnv(env, uri, port),
    stdio: ['ignore', 'ignore', 'ignore'],
  });
  let exited = false;
  child.on('close', () => { exited = true; });
  const stop = () => new Promise((resolve) => { if (exited) resolve(); else { child.once('close', resolve); child.kill('SIGTERM'); setTimeout(() => child.kill('SIGKILL'), 10_000).unref(); } });
  for (let i = 0; i < 120 && !exited; i += 1) {
    try { if ((await fetch(`http://127.0.0.1:${port}/health/ready`)).ok) return { port, readyMs: ms(start), stop }; } catch { /* starting */ }
    await new Promise((r) => { setTimeout(r, 500); });
  }
  await stop();
  throw new OpsError('API_NOT_READY', 'The API did not become ready on the restored copy');
}

const withDb = (uri, db) => { const u = new URL(uri); u.pathname = `/${db}`; return u.toString(); };

export async function drill({ uri, db, out, mode = 'local', compose = [], service = 'mongo', keep = false, production = false, smokeEmail, env = process.env, log = () => {} }) {
  assertDrillAllowed(env, { production });
  if (!uri) throw new OpsError('USAGE', 'Set MONGODB_URI to the test installation\'s database server');
  if (!out) throw new OpsError('USAGE', '--out is required: the folder for the report');
  const sourceDb = db || new URL(uri).pathname.replace(/^\//, '') || 'undo';
  const guard = await connect(uri);
  try { await assertDatabaseAllowed(guard, sourceDb, { production }); } finally { await guard.close(); }
  const scratch = `${sourceDb}_drill_${Date.now().toString(36)}`;
  const files = path.join(out, 'backup');
  await mkdir(files, { recursive: true });
  const report = { startedAt: now(), source: maskUri(uri, sourceDb), scratchDatabase: scratch, steps: [], result: 'FAILED' };
  const step = async (name, work) => {
    const start = performance.now();
    try {
      const detail = await work();
      report.steps.push({ name, ok: true, ms: ms(start), ...detail });
      log(`ok   ${name} (${ms(start)} ms)`);
    } catch (error) {
      report.steps.push({ name, ok: false, ms: ms(start), error: error instanceof OpsError ? error.message : `${error.name}: ${error.message}` });
      log(`FAIL ${name}: ${report.steps.at(-1).error}`);
      throw error;
    }
  };
  let api;
  let made;
  try {
    await step('backup', async () => {
      for (let attempt = 1; attempt <= 3; attempt += 1) {
        made = await backup({ uri, db: sourceDb, out: files, mode, compose, service, env });
        if (made.manifest.consistent) break;
      }
      const m = made.manifest;
      return { id: m.id, consistent: m.consistent, collections: m.collections.length, documents: m.collections.reduce((n, c) => n + c.count, 0), bytes: m.archive.bytes, secretKeyIds: m.secretKeyIds };
    });
    let restored;
    await step('restore and compare', async () => {
      restored = await restore({ uri, file: made.archive, manifestFile: made.manifestFile, targetDb: scratch, mode, compose, service, env });
      if (restored.problems.length) throw new OpsError('MISMATCH', `The copy differs from the backup: ${restored.problems.slice(0, 5).join('; ')}`);
      if (!made.manifest.consistent) throw new OpsError('NOT_EXACT', 'Writes went on during all three backups, so the copy could not be checked exactly. Pause writes and run again');
      return { documents: restored.documents, restoreMs: restored.restoreMs, decryptMs: restored.decryptMs };
    });
    await step('encryption keys', async () => {
      if (restored.missingKeyIds.length) throw new OpsError('KEYS_MISSING', `Keys not configured here: ${restored.missingKeyIds.join(', ')}`);
      // The same check the operator runs: every stored secret decrypts. 0: all with the current key,
      // 2: some with a configured older key (still readable). 1: something cannot be decrypted.
      const code = await runNode('apps/api/src/scripts/rotate-secrets.js', [], { ...env, MONGODB_URI: withDb(uri, scratch), NODE_ENV: 'production', APP_URL: 'http://localhost', SMTP_URL: '', EMAIL_DISABLED: 'true', RATE_LIMIT_STORE: 'mongo' });
      if (![0, 2].includes(code)) throw new OpsError('SECRETS_UNREADABLE', 'Some stored secrets of the copy do not decrypt with this environment\'s keys');
      return { allCurrentKey: code === 0 };
    });
    await step('API on the copy', async () => {
      api = await startApi(env, withDb(uri, scratch));
      if (smokeEmail) {
        if (!env.UNDO_PASSWORD) throw new OpsError('USAGE', '--smoke-email needs UNDO_PASSWORD in the environment');
        const code = await runNode('scripts/smoke-test.js', [`http://127.0.0.1:${api.port}`, smokeEmail, '--api-only'], env);
        if (code !== 0) throw new OpsError('SMOKE_FAILED', 'The smoke test failed against the API on the restored copy');
      }
      return { readyMs: api.readyMs, smokeTest: Boolean(smokeEmail) };
    });
    report.result = 'PASSED';
    // Time from the start of the restore to an API answering on the copy.
    const byName = Object.fromEntries(report.steps.map((s) => [s.name, s]));
    report.restoreToReadyMs = byName['restore and compare'].ms + byName['encryption keys'].ms + byName['API on the copy'].readyMs;
  } catch {
    // Recorded in the step that failed.
  } finally {
    await api?.stop();
    if (!keep) {
      const connection = await connect(uri).catch(() => null);
      // Only the scratch database this run named, never anything else.
      if (connection && scratch.startsWith(`${sourceDb}_drill_`)) await connection.useDb(scratch, { useCache: false }).dropDatabase().catch(() => {});
      await connection?.close();
      await rm(files, { recursive: true, force: true });
    }
    report.finishedAt = now();
    await writeFile(path.join(out, 'drill-report.json'), `${JSON.stringify(report, null, 2)}\n`);
    await writeFile(path.join(out, 'drill-report.md'), markdown(report));
  }
  return report;
}

function markdown(r) {
  const rows = r.steps.map((s) => `| ${s.name} | ${s.ok ? 'passed' : 'FAILED'} | ${s.ms} ms | ${s.ok ? Object.entries(s).filter(([k]) => !['name', 'ok', 'ms'].includes(k)).map(([k, v]) => `${k}: ${Array.isArray(v) ? v.join(' ') : v}`).join(', ') : s.error} |`);
  return `# Disaster-recovery drill: ${r.result}\n\nSource ${r.source}, started ${r.startedAt}, finished ${r.finishedAt}.\n${r.restoreToReadyMs ? `\nRestore to a ready API: ${r.restoreToReadyMs} ms.\n` : ''}\n| Step | Result | Time | Detail |\n| --- | --- | --- | --- |\n${rows.join('\n')}\n`;
}

async function main() {
  const args = parseArgs(process.argv.slice(2), { flags: ['keep', 'production'], values: ['out', 'db', 'mode', 'compose', 'service', 'smoke-email'] });
  const report = await drill({
    uri: process.env.MONGODB_URI, db: args.db, out: args.out, mode: args.mode || 'local', compose: args.compose ? args.compose.split(',') : [],
    service: args.service, keep: Boolean(args.keep), production: Boolean(args.production), smokeEmail: args['smoke-email'], log: (m) => console.log(m),
  });
  console.log(`Drill ${report.result}${report.restoreToReadyMs ? `: restore to a ready API in ${report.restoreToReadyMs} ms` : ''}. Report: ${path.join(args.out, 'drill-report.md')}`);
  if (report.result !== 'PASSED') process.exitCode = 1;
}

if (import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch((error) => { console.error(`Drill refused or failed: ${error instanceof OpsError ? error.message : `${error.name}: ${error.message}`}`); process.exitCode = 1; });
}
