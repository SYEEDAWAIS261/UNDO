// Backup, restore and drill tools (Phase 1, E1): encryption, manifests, refusals and reports.
// MongoDB's own mongodump and mongorestore are replaced by small stand-ins here, so these tests run
// without them; a full round trip with the real tools runs when they are installed (last block).
import crypto from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { Readable } from 'node:stream';
import os from 'node:os';
import path from 'node:path';
import mongoose from 'mongoose';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';

// The stand-ins are Node.js scripts. Windows starts only real programs without a shell, and the ops
// tools start their tools without one, as they should. So only the start of a stand-in is turned
// into "node <script> <same arguments>"; the real tools, docker and the API start unchanged, and
// every start of a stand-in is recorded with the exact command and arguments the tools used.
const standIns = vi.hoisted(() => ({ scripts: new Map(), started: [] }));
vi.mock('node:child_process', async (importOriginal) => {
  const real = await importOriginal();
  const spawn = (command, args = [], options = {}) => {
    const script = standIns.scripts.get(command);
    if (!script) return real.spawn(command, args, options);
    standIns.started.push({ command, args });
    return real.spawn(process.execPath, [script, ...args], options);
  };
  return { ...real, spawn, default: { ...real, spawn } };
});
import {
  OpsError, assertSameServer, backupKey, checkManifest, compareDescriptions, configuredKeyIds, decryptToTemp, describeDatabase, encryptTo, keyIdOf, maskUri, parseArgs, redactTool, signManifest,
} from '../../scripts/ops/lib.js';
import { backup } from '../../scripts/ops/backup.js';
import { assertTargetSafe, readBackup, restore } from '../../scripts/ops/restore.js';
import { assertDatabaseAllowed, assertDrillAllowed, copyApiEnv, drill } from '../../scripts/ops/drill.js';
import { keyIdOf as apiKeyIdOf } from '../../apps/api/src/utils/crypto.js';

const hex = () => crypto.randomBytes(32).toString('hex');
const KEYS = { ENCRYPTION_KEY: hex(), BACKUP_ENCRYPTION_KEY: hex() };
const env = { ...process.env, ...KEYS, ENCRYPTION_PREVIOUS_KEYS: '' };
const base = new URL(process.env.TEST_MONGODB_URI);
const uriFor = (db) => { const u = new URL(base); u.pathname = `/${db}`; return u.toString(); };
const dbName = () => `undo_ops_${crypto.randomBytes(4).toString('hex')}`;

let connection;
let dir;
const created = [];
beforeAll(async () => { connection = await mongoose.createConnection(base.toString()).asPromise(); });
afterAll(async () => {
  for (const db of created) await connection.useDb(db, { useCache: false }).dropDatabase().catch(() => {});
  await connection.close();
});
afterEach(async () => { if (dir) await rm(dir, { recursive: true, force: true }); dir = null; });

/** A small UNDO-like database: records, and secrets encrypted under two key ids. */
async function sample(db, { current = KEYS.ENCRYPTION_KEY, older = hex(), testInstallation = null } = {}) {
  created.push(db);
  const d = connection.useDb(db, { useCache: false }).db;
  // What the installation's own API and worker record at start-up (InstallationMark).
  if (testInstallation !== null) await d.collection('installationmarks').insertOne({ _id: 'installation', testInstallation, markedAt: new Date() });
  await d.collection('events').insertMany(Array.from({ length: 25 }, (_, i) => ({ resource: 'product', resourceId: `p${i}`, n: i })));
  await d.collection('events').createIndex({ resourceId: 1 }, { name: 'by_record' });
  await d.collection('apicredentials').insertMany([{ secretEncrypted: `v2.${keyIdOf(current)}.a.b.c` }, { secretEncrypted: `v2.${keyIdOf(older)}.a.b.c` }]);
  await d.collection('twofactors').insertOne({ secretEncrypted: 'v1.a.b.c' });
  return { older };
}

/** Stand-ins: mongodump writes fixed bytes; mongorestore reads the archive and records its digest. */
async function stubTools() {
  dir = await mkdtemp(path.join(os.tmpdir(), 'undo-ops-test-'));
  const tools = path.join(dir, 'tools');
  await (await import('node:fs/promises')).mkdir(tools);
  const script = (name) => path.join(tools, `${name}.cjs`);
  await writeFile(script('mongodump'), "process.stdout.write(Buffer.from('fake-archive-'.repeat(5000)));\n");
  await writeFile(script('mongorestore'), `const fs = require('node:fs'); const crypto = require('node:crypto');\nconst a = process.argv.find((x) => x.startsWith('--archive=')).slice(10);\nconst c = process.argv.find((x) => x.startsWith('--config=')).slice(9);\nif (!fs.readFileSync(c, 'utf8').startsWith('uri: ')) process.exit(9);\nfs.writeFileSync(${JSON.stringify(path.join(dir, 'restored.sha256'))}, crypto.createHash('sha256').update(fs.readFileSync(a)).digest('hex'));\n`);
  // The tools start <MONGO_TOOLS_DIR>/<tool>, exactly as they would start the real one.
  for (const name of ['mongodump', 'mongorestore']) standIns.scripts.set(path.join(tools, name), script(name));
  return tools;
}

describe('keys and secrets', () => {
  it('name keys exactly as the API does', () => {
    const key = hex();
    expect(keyIdOf(key)).toBe(apiKeyIdOf(key));
    expect(keyIdOf(key.toUpperCase())).toBe(apiKeyIdOf(key));
  });

  it('need a separate backup key: missing, malformed or one of the secret keys is refused', () => {
    expect(() => backupKey({})).toThrow(/BACKUP_ENCRYPTION_KEY/);
    expect(() => backupKey({ BACKUP_ENCRYPTION_KEY: 'short' })).toThrow(OpsError);
    expect(() => backupKey({ BACKUP_ENCRYPTION_KEY: KEYS.ENCRYPTION_KEY, ENCRYPTION_KEY: KEYS.ENCRYPTION_KEY })).toThrow(/must not be ENCRYPTION_KEY/);
    const old = hex();
    expect(() => backupKey({ BACKUP_ENCRYPTION_KEY: old.toUpperCase(), ENCRYPTION_KEY: hex(), ENCRYPTION_PREVIOUS_KEYS: ` ${old} ` })).toThrow(/ENCRYPTION_PREVIOUS_KEYS/);
    expect(backupKey(env)).toHaveLength(32);
    expect(configuredKeyIds({ ENCRYPTION_KEY: KEYS.ENCRYPTION_KEY, ENCRYPTION_PREVIOUS_KEYS: 'nonsense' })).toEqual([keyIdOf(KEYS.ENCRYPTION_KEY)]);
  });

  it('never show credentials of a connection string', () => {
    const uri = 'mongodb://admin:S3cret-pass@db.example.com:27017/undo?replicaSet=rs0';
    expect(maskUri(uri)).toBe('db.example.com:27017/undo');
    expect(redactTool(`error connecting to ${uri}: refused`, uri)).not.toContain('S3cret');
    expect(redactTool('failed for mongodb+srv://u:pw@cluster.example.net/x', undefined)).not.toContain('pw@');
  });
});

describe('the encrypted archive', () => {
  it('round-trips, and refuses a changed byte, another key or another backup id', async () => {
    dir = await mkdtemp(path.join(os.tmpdir(), 'undo-ops-test-'));
    const key = backupKey(env);
    const data = crypto.randomBytes(300_000);
    const file = path.join(dir, 'a.undo-backup');
    const written = await encryptTo(Readable.from([data.subarray(0, 100_000), data.subarray(100_000)]), file, key, 'backup-1');
    expect(written.bytes).toBe(data.length + 8 + 12 + 16);
    const raw = await readFile(file);
    expect(raw.includes(data.subarray(0, 64))).toBe(false);
    const plain = await decryptToTemp(file, key, 'backup-1');
    expect((await readFile(plain.file)).equals(data)).toBe(true);
    await plain.cleanup();

    await expect(decryptToTemp(file, crypto.randomBytes(32), 'backup-1')).rejects.toMatchObject({ code: 'ARCHIVE_DAMAGED' });
    await expect(decryptToTemp(file, key, 'backup-2')).rejects.toMatchObject({ code: 'ARCHIVE_DAMAGED' });
    raw[raw.length - 100] ^= 1;
    await writeFile(file, raw);
    await expect(decryptToTemp(file, key, 'backup-1')).rejects.toMatchObject({ code: 'ARCHIVE_DAMAGED' });
    // A failed decryption leaves no plaintext behind.
    expect((await readdir(os.tmpdir())).filter((n) => n.startsWith('undo-restore-'))).toHaveLength(0);
  });

  it('has a signed manifest: any change, or another backup key, is refused', () => {
    const key = backupKey(env);
    const manifest = signManifest({ format: 1, id: 'x', collections: [{ name: 'events', count: 3 }], secretKeyIds: [] }, key);
    expect(() => checkManifest(manifest, key)).not.toThrow();
    expect(() => checkManifest({ ...manifest, collections: [{ name: 'events', count: 4 }] }, key)).toThrow(/changed/);
    expect(() => checkManifest(manifest, crypto.randomBytes(32))).toThrow(OpsError);
    expect(() => checkManifest({ ...manifest, mac: undefined }, key)).toThrow(OpsError);
  });
});

describe('describing and comparing a database', () => {
  it('lists counts, checksums, indexes and the key ids the secrets need, without their contents', async () => {
    const db = dbName();
    const { older } = await sample(db);
    const d = await describeDatabase(connection, db);
    expect(d.collections.map((c) => c.name)).toEqual(['apicredentials', 'events', 'twofactors']);
    expect(d.collections.find((c) => c.name === 'events')).toMatchObject({ count: 25, indexes: ['_id_', 'by_record'] });
    expect(d.secretKeyIds).toEqual([keyIdOf(KEYS.ENCRYPTION_KEY), keyIdOf(older)].sort());
    expect(d.legacySecrets).toBe(1);
    expect(JSON.stringify(d)).not.toContain('a.b.c');
  });

  it('finds every kind of difference', () => {
    const c = (name, count, hash, indexes = ['_id_']) => ({ name, count, hash, indexes });
    const expected = { collections: [c('a', 1, 'h1'), c('b', 2, 'h2', ['_id_', 'x']), c('c', 3, 'h3')] };
    const actual = { collections: [c('a', 1, 'h1'), c('b', 2, 'zz', ['_id_']), c('d', 1, 'h4')] };
    expect(compareDescriptions(expected, actual)).toEqual(['b: checksum differs', 'b: indexes missing (x)', 'c: missing', 'd: not in the backup']);
    expect(compareDescriptions(expected, { collections: [c('a', 2, 'h1'), c('b', 2, 'h2', ['_id_', 'x']), c('c', 3, 'h3')] })).toEqual(['a: 2 documents, expected 1']);
  });
});

describe('backup and restore', () => {
  it('back up through the tool with the connection string in a private file, never on the command line', async () => {
    const tools = await stubTools();
    const db = dbName();
    await sample(db);
    standIns.started.length = 0;
    const made = await backup({ uri: uriFor(db), db, out: path.join(dir, 'out'), env: { ...env, MONGO_TOOLS_DIR: tools } });
    // mongodump was started directly from MONGO_TOOLS_DIR, given a config file, and no address.
    expect(standIns.started).toHaveLength(1);
    expect(standIns.started[0].command).toBe(path.join(tools, 'mongodump'));
    expect(standIns.started[0].args).toEqual(expect.arrayContaining([expect.stringMatching(/^--config=/), `--db=${db}`, '--archive', '--gzip']));
    expect(standIns.started[0].args.join(' ')).not.toMatch(/mongodb(\+srv)?:\/\//);
    expect(made.manifest).toMatchObject({ format: 1, consistent: true, source: { db } });
    expect(made.manifest.collections).toHaveLength(3);
    expect(made.manifest.secretKeyIds).toHaveLength(2);
    const text = await readFile(made.manifestFile, 'utf8');
    expect(text).not.toContain(KEYS.ENCRYPTION_KEY);
    expect(text).not.toContain('mongodb://');
    expect(JSON.parse(text).source.server).toBe(base.host);
    expect(await readBackup(made.archive, made.manifestFile, backupKey(env))).toMatchObject({ id: made.manifest.id });
  }, 30_000);

  it('restore checks the files first, writes through the tool, and reports what does not match', async () => {
    const tools = await stubTools();
    const db = dbName();
    await sample(db);
    const toolEnv = { ...env, MONGO_TOOLS_DIR: tools };
    process.env.MONGO_TOOLS_DIR = tools;
    try {
      const made = await backup({ uri: uriFor(db), db, out: path.join(dir, 'out'), env: toolEnv });
      const target = dbName();
      created.push(target);
      const report = await restore({ uri: uriFor(db), file: made.archive, manifestFile: made.manifestFile, targetDb: target, env: toolEnv });
      // The stand-in received exactly the archive that mongodump produced.
      expect(await readFile(path.join(dir, 'restored.sha256'), 'utf8')).toBe(crypto.createHash('sha256').update(Buffer.from('fake-archive-'.repeat(5000))).digest('hex'));
      // It restored nothing, so every collection is reported missing: a mismatch is never hidden.
      expect(report.outcome).toBe('MISMATCH');
      expect(report.problems).toEqual(['apicredentials: missing', 'events: missing', 'twofactors: missing']);
      // The older key the secrets need is not configured here.
      expect(report.missingKeyIds).toHaveLength(1);
    } finally {
      delete process.env.MONGO_TOOLS_DIR;
    }
  }, 30_000);

  it('refuses a changed archive, a changed manifest, and a manifest of another backup', async () => {
    const tools = await stubTools();
    const db = dbName();
    await sample(db);
    const toolEnv = { ...env, MONGO_TOOLS_DIR: tools };
    const first = await backup({ uri: uriFor(db), db, out: path.join(dir, 'one'), env: toolEnv });
    const second = await backup({ uri: uriFor(db), db, out: path.join(dir, 'two'), env: toolEnv });
    const key = backupKey(env);
    await expect(readBackup(first.archive, second.manifestFile, key)).rejects.toMatchObject({ code: 'MANIFEST_MISMATCH' });
    const manifest = JSON.parse(await readFile(first.manifestFile, 'utf8'));
    await writeFile(first.manifestFile, JSON.stringify({ ...manifest, consistent: !manifest.consistent }));
    await expect(readBackup(first.archive, first.manifestFile, key)).rejects.toMatchObject({ code: 'MANIFEST_INVALID' });
    await writeFile(first.manifestFile, JSON.stringify(manifest));
    const raw = await readFile(first.archive);
    raw[40] ^= 1;
    await writeFile(first.archive, raw);
    await expect(readBackup(first.archive, first.manifestFile, key)).rejects.toMatchObject({ code: 'ARCHIVE_DAMAGED' });
  }, 30_000);

  it('never overwrites: the source database and a non-empty target are refused unless confirmed', async () => {
    const db = dbName();
    await sample(db);
    const uri = uriFor(db);
    const manifest = { source: { server: maskUri(uri).split('/')[0], db } };
    await expect(assertTargetSafe({ connection, uri, manifest, targetDb: db })).rejects.toMatchObject({ code: 'TARGET_NOT_EMPTY' });
    const other = dbName();
    await sample(other);
    await expect(assertTargetSafe({ connection, uri, manifest, targetDb: other })).rejects.toThrow(/already holds 3 collections/);
    await expect(assertTargetSafe({ connection, uri, manifest, targetDb: other, replaceLive: true, confirm: 'wrong' })).rejects.toMatchObject({ code: 'CONFIRMATION_MISMATCH' });
    await expect(assertTargetSafe({ connection, uri, manifest, targetDb: other, replaceLive: true, confirm: other })).resolves.toEqual({ replace: true });
    await expect(assertTargetSafe({ connection, uri, manifest, targetDb: dbName() })).resolves.toEqual({ replace: false });
    await expect(assertTargetSafe({ connection, uri, manifest, targetDb: 'bad name; drop' })).rejects.toMatchObject({ code: 'USAGE' });
  });

  it('a missing tool is reported clearly', async () => {
    const db = dbName();
    await sample(db);
    await expect(backup({ uri: uriFor(db), db, out: await mkdtemp(path.join(os.tmpdir(), 'undo-ops-test-')), env: { ...env, MONGO_TOOLS_DIR: '/nonexistent' } }))
      .rejects.toMatchObject({ code: 'TOOL_MISSING' });
  });
});

describe('the drill', () => {
  it('runs only on a test installation; production is a separate, explicit step', () => {
    expect(() => assertDrillAllowed({}, { production: false })).toThrow(/TEST_INSTALLATION=true/);
    expect(() => assertDrillAllowed({ TEST_INSTALLATION: 'true' }, { production: false })).not.toThrow();
    expect(() => assertDrillAllowed({ TEST_INSTALLATION: 'true' }, { production: true })).toThrow(OpsError);
    expect(() => assertDrillAllowed({}, { production: true })).not.toThrow();
  });

  it('starts the API on the copy without jobs, email or archive, whatever the operator\'s environment has', () => {
    const e = copyApiEnv({ WORKER_INLINE: 'true', SMTP_URL: 'smtps://u:p@mail.example.com', ARCHIVE_DIR: '/var/archive', JWT_SECRET: 'j' }, 'mongodb://h/copy', 4123);
    expect(e).toMatchObject({ WORKER_INLINE: 'false', SMTP_URL: '', ARCHIVE_DIR: '', MONGODB_URI: 'mongodb://h/copy', PORT: '4123', JWT_SECRET: 'j' });
  });

  it('in docker mode, refuses when MONGODB_URI and the compose service are different servers', async () => {
    const id = String((await connection.db.admin().command({ replSetGetConfig: 1 })).config.settings.replicaSetId);
    const asked = [];
    const answer = (value) => async (cmd, args) => { asked.push([cmd, ...args]); if (value instanceof Error) throw value; return value; };
    await expect(assertSameServer(connection, { compose: ['a.yml'], exec: answer(id) })).resolves.toBeUndefined();
    expect(asked[0].slice(0, 8)).toEqual(['docker', 'compose', '-f', 'a.yml', 'exec', '-T', 'mongo', 'mongosh']);
    await expect(assertSameServer(connection, { exec: answer('64f000000000000000000000') })).rejects.toMatchObject({ code: 'SERVER_MISMATCH' });
    await expect(assertSameServer(connection, { exec: answer(new Error('auth failed')) })).rejects.toMatchObject({ code: 'SERVER_MISMATCH' });
  });

  it('refuses a database that is not marked as a test installation, whatever the shell says', async () => {
    const marked = dbName();
    const real = dbName();
    const unknown = dbName();
    await sample(marked, { testInstallation: true });
    await sample(real, { testInstallation: false });
    await sample(unknown, { testInstallation: null });
    await expect(assertDatabaseAllowed(connection, marked, { production: false })).resolves.toBeUndefined();
    await expect(assertDatabaseAllowed(connection, real, { production: false })).rejects.toMatchObject({ code: 'NOT_A_TEST_INSTALLATION' });
    await expect(assertDatabaseAllowed(connection, unknown, { production: false })).rejects.toMatchObject({ code: 'NOT_A_TEST_INSTALLATION' });
    await expect(assertDatabaseAllowed(connection, marked, { production: true })).rejects.toMatchObject({ code: 'USAGE' });
    await expect(assertDatabaseAllowed(connection, real, { production: true })).resolves.toBeUndefined();
    // The whole drill: TEST_INSTALLATION=true in its own environment is not enough.
    const before = await connection.useDb(real, { useCache: false }).db.collection('events').countDocuments();
    await expect(drill({ uri: uriFor(real), db: real, out: path.join(os.tmpdir(), `undo-drill-refused-${hex().slice(0, 6)}`), env: { ...env, TEST_INSTALLATION: 'true' } })).rejects.toMatchObject({ code: 'NOT_A_TEST_INSTALLATION' });
    expect(await connection.useDb(real, { useCache: false }).db.collection('events').countDocuments()).toBe(before);
  });

  it('reports a failed step, removes its scratch database and leaves the source alone', async () => {
    const tools = await stubTools();
    const db = dbName();
    await sample(db, { testInstallation: true });
    const before = await describeDatabase(connection, db);
    process.env.MONGO_TOOLS_DIR = tools;
    try {
      const out = path.join(dir, 'drill');
      const report = await drill({ uri: uriFor(db), db, out, env: { ...env, TEST_INSTALLATION: 'true', MONGO_TOOLS_DIR: tools } });
      expect(report.result).toBe('FAILED');
      expect(report.steps.map((s) => [s.name, s.ok])).toEqual([['backup', true], ['restore and compare', false]]);
      expect(await readFile(path.join(out, 'drill-report.md'), 'utf8')).toContain('FAILED');
      const names = (await connection.db.admin().listDatabases()).databases.map((d) => d.name);
      expect(names.filter((n) => n.startsWith(`${db}_drill_`))).toEqual([]);
      expect(compareDescriptions(before, await describeDatabase(connection, db))).toEqual([]);
      expect(await readFile(path.join(out, 'drill-report.json'), 'utf8')).not.toContain(KEYS.BACKUP_ENCRYPTION_KEY);
    } finally {
      delete process.env.MONGO_TOOLS_DIR;
    }
  }, 60_000);

  it('parses only known options', () => {
    expect(parseArgs(['--out', 'x', '--keep'], { flags: ['keep'], values: ['out'] })).toEqual({ out: 'x', keep: true });
    expect(() => parseArgs(['--uri', 'mongodb://x'], { flags: [], values: ['out'] })).toThrow(/Unknown option --uri/);
    expect(() => parseArgs(['--out'], { flags: [], values: ['out'] })).toThrow(/needs a value/);
  });
});

// With MongoDB Database Tools installed (on PATH or in MONGO_TOOLS_DIR), the real round trip.
const realTools = process.env.MONGO_TOOLS_DIR_REAL || (spawnSync('mongodump', ['--version']).status === 0 ? '' : null);
// CI sets REQUIRE_REAL_TOOLS, so a missing tool fails there instead of skipping without a word.
it.runIf(process.env.REQUIRE_REAL_TOOLS === 'true')('has the real MongoDB Database Tools where CI requires them', () => {
  expect(realTools).not.toBeNull();
  const dir = realTools || '';
  expect(spawnSync(dir ? path.join(dir, 'mongodump') : 'mongodump', ['--version']).status).toBe(0);
});
describe.skipIf(realTools === null)('with the real MongoDB Database Tools', () => {
  it('runs the drill with the real tools: backup, restore, exact comparison, then stops at the key check', async () => {
    const db = dbName();
    await sample(db, { older: hex(), testInstallation: true });
    if (realTools) process.env.MONGO_TOOLS_DIR = realTools;
    try {
      dir = await mkdtemp(path.join(os.tmpdir(), 'undo-ops-test-'));
      const older = hex();
      const report = await drill({ uri: uriFor(db), db, out: path.join(dir, 'drill'), env: { ...env, ...(realTools ? { MONGO_TOOLS_DIR: realTools } : {}), TEST_INSTALLATION: 'true', ENCRYPTION_PREVIOUS_KEYS: older, JWT_SECRET: 'x'.repeat(40) } });
      // The sample's second key is random and not configured: the drill must stop at the key check.
      expect(report.steps.map((s) => [s.name, s.ok])).toEqual([['backup', true], ['restore and compare', true], ['encryption keys', false]]);
    } finally {
      delete process.env.MONGO_TOOLS_DIR;
    }
  }, 120_000);
});
