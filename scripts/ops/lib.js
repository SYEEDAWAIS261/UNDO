// Shared parts of the backup, restore and drill tools. Node.js built-ins and the MongoDB driver only.
//
// Never printed or written to a report: connection strings with credentials, encryption keys, the
// backup key, secrets, or record contents. Connection strings are shown as host and database only.
import crypto from 'node:crypto';
import { spawn } from 'node:child_process';
import { createReadStream, createWriteStream } from 'node:fs';
import { mkdtemp, open, rename, rm, stat, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { pipeline } from 'node:stream/promises';
import mongoose from 'mongoose';

export const MAGIC = Buffer.from('UNDOBK1\n');
const NONCE_BYTES = 12;
const TAG_BYTES = 16;

/** Collections that hold encrypted secrets, and their field. Kept in step with SECRET_STORES in the API. */
export const SECRET_COLLECTIONS = [
  { collection: 'apicredentials', field: 'secretEncrypted' },
  { collection: 'webhookendpoints', field: 'secretEncrypted' },
  { collection: 'twofactors', field: 'secretEncrypted' },
];

export class OpsError extends Error {
  constructor(code, message) { super(message); this.code = code; }
}

/** host[:port]/database, never the user name or the password. */
export function maskUri(uri, db) {
  try {
    const url = new URL(uri);
    return `${url.host}/${db || url.pathname.replace(/^\//, '') || '(default)'}`;
  } catch {
    return '(unreadable connection string)';
  }
}

/** The same one-way key id as apps/api/src/utils/crypto.js keyIdOf (a test keeps them equal). */
export const keyIdOf = (keyHex) => crypto.createHash('sha256').update(`undo-encryption-key-id\n${keyHex.toLowerCase()}`).digest('hex').slice(0, 12);

const isKey = (v) => typeof v === 'string' && /^[0-9a-f]{64}$/i.test(v);

/**
 * The backup key from BACKUP_ENCRYPTION_KEY. It must be 64 hex characters and must not be one of the
 * keys that encrypt the stored secrets: a backup and the keys to its secrets are kept apart.
 */
export function backupKey(env = process.env) {
  const key = env.BACKUP_ENCRYPTION_KEY;
  if (!isKey(key)) throw new OpsError('BACKUP_KEY_MISSING', 'Set BACKUP_ENCRYPTION_KEY to 64 hex characters (create one with: openssl rand -hex 32)');
  const secretKeys = [env.ENCRYPTION_KEY, ...(env.ENCRYPTION_PREVIOUS_KEYS || '').split(',')].map((k) => (k || '').trim().toLowerCase()).filter(Boolean);
  if (secretKeys.includes(key.toLowerCase())) throw new OpsError('BACKUP_KEY_REUSED', 'BACKUP_ENCRYPTION_KEY must not be ENCRYPTION_KEY or one of ENCRYPTION_PREVIOUS_KEYS');
  return Buffer.from(key, 'hex');
}

/** The key ids of ENCRYPTION_KEY and ENCRYPTION_PREVIOUS_KEYS, as the API names them. */
export function configuredKeyIds(env = process.env) {
  return [env.ENCRYPTION_KEY, ...(env.ENCRYPTION_PREVIOUS_KEYS || '').split(',')].map((k) => (k || '').trim()).filter(isKey).map(keyIdOf);
}

const subKey = (key, purpose) => Buffer.from(crypto.hkdfSync('sha256', key, Buffer.alloc(0), `undo-backup-${purpose}`, 32));

/**
 * Encrypts a stream to `file`: MAGIC, nonce, AES-256-GCM ciphertext, tag. `aad` binds the archive to its
 * backup id, so an archive cannot be swapped for another backup's. Returns the file's size and SHA-256.
 */
export async function encryptTo(source, file, key, aad) {
  const nonce = crypto.randomBytes(NONCE_BYTES);
  const cipher = crypto.createCipheriv('aes-256-gcm', subKey(key, 'archive'), nonce);
  cipher.setAAD(Buffer.from(aad));
  const partial = `${file}.partial`;
  const out = createWriteStream(partial, { mode: 0o600 });
  const write = (chunk) => (chunk.length && !out.write(chunk) ? new Promise((resolve, reject) => { out.once('drain', resolve); out.once('error', reject); }) : null);
  try {
    await write(Buffer.concat([MAGIC, nonce]));
    for await (const chunk of source) await write(cipher.update(chunk));
    await write(cipher.final());
    await write(cipher.getAuthTag());
    await new Promise((resolve, reject) => { out.end((err) => (err ? reject(err) : resolve())); });
  } catch (error) {
    out.destroy();
    await rm(partial, { force: true });
    throw error;
  }
  await rename(partial, file);
  return { bytes: (await stat(file)).size, sha256: await sha256File(file) };
}

/**
 * Decrypts `file` into a private temporary file and returns its path. The tag is checked before the
 * path is returned, so nothing from a damaged or altered archive is ever handed on. The caller removes it.
 */
export async function decryptToTemp(file, key, aad) {
  const { size } = await stat(file);
  if (size < MAGIC.length + NONCE_BYTES + TAG_BYTES) throw new OpsError('ARCHIVE_DAMAGED', 'The backup file is too short');
  const handle = await open(file, 'r');
  const head = Buffer.alloc(MAGIC.length + NONCE_BYTES);
  const tag = Buffer.alloc(TAG_BYTES);
  try {
    await handle.read(head, 0, head.length, 0);
    await handle.read(tag, 0, TAG_BYTES, size - TAG_BYTES);
  } finally {
    await handle.close();
  }
  if (!head.subarray(0, MAGIC.length).equals(MAGIC)) throw new OpsError('ARCHIVE_DAMAGED', 'This is not an UNDO backup file');
  const decipher = crypto.createDecipheriv('aes-256-gcm', subKey(key, 'archive'), head.subarray(MAGIC.length));
  decipher.setAAD(Buffer.from(aad));
  decipher.setAuthTag(tag);
  const dir = await mkdtemp(path.join(os.tmpdir(), 'undo-restore-'));
  const plain = path.join(dir, 'archive.gz');
  try {
    await pipeline(createReadStream(file, { start: head.length, end: size - TAG_BYTES - 1 }), decipher, createWriteStream(plain, { mode: 0o600 }));
  } catch {
    await rm(dir, { recursive: true, force: true });
    throw new OpsError('ARCHIVE_DAMAGED', 'The backup does not decrypt with this BACKUP_ENCRYPTION_KEY, or it was changed or damaged');
  }
  return { file: plain, cleanup: () => rm(dir, { recursive: true, force: true }) };
}

export async function sha256File(file) {
  const hash = crypto.createHash('sha256');
  await pipeline(createReadStream(file), hash);
  return hash.digest('hex');
}

/** A manifest is signed with a key derived from the backup key: a changed manifest is refused. */
export function signManifest(manifest, key) {
  const { mac: _mac, ...body } = manifest;
  return { ...body, mac: crypto.createHmac('sha256', subKey(key, 'manifest')).update(stableJson(body)).digest('hex') };
}
export function checkManifest(manifest, key) {
  const expected = signManifest(manifest, key).mac;
  if (typeof manifest.mac !== 'string' || manifest.mac.length !== expected.length || !crypto.timingSafeEqual(Buffer.from(manifest.mac), Buffer.from(expected))) {
    throw new OpsError('MANIFEST_INVALID', 'The manifest was changed, belongs to another backup key, or is damaged');
  }
  if (manifest.format !== 1) throw new OpsError('MANIFEST_INVALID', `Unknown manifest format ${manifest.format}`);
}
export function stableJson(value) {
  if (Array.isArray(value)) return `[${value.map(stableJson).join(',')}]`;
  if (value && typeof value === 'object') return `{${Object.keys(value).sort().map((k) => `${JSON.stringify(k)}:${stableJson(value[k])}`).join(',')}}`;
  return JSON.stringify(value);
}

export async function connect(uri) {
  const connection = await mongoose.createConnection(uri, { serverSelectionTimeoutMS: 10_000 }).asPromise();
  return connection;
}

/**
 * What a database holds, without reading record contents into the report: per collection its document
 * count, MongoDB's dbHash checksum and index names, plus the ids of the keys its stored secrets need.
 */
export async function describeDatabase(connection, db) {
  const database = connection.useDb(db, { useCache: false }).db;
  const names = (await database.listCollections({}, { nameOnly: true }).toArray()).map((c) => c.name).filter((n) => !n.startsWith('system.')).sort();
  const hashes = names.length ? (await database.command({ dbHash: 1, collections: names })).collections : {};
  const collections = [];
  for (const name of names) {
    const indexes = (await database.collection(name).indexes()).map((i) => i.name).sort();
    collections.push({ name, count: await database.collection(name).countDocuments({}), hash: hashes[name], indexes });
  }
  const keyIds = new Set();
  let legacySecrets = 0;
  for (const { collection, field } of SECRET_COLLECTIONS) {
    if (!names.includes(collection)) continue;
    const cursor = database.collection(collection).find({ [field]: { $type: 'string' } }, { projection: { [field]: 1 } });
    for await (const doc of cursor) {
      const parts = doc[field].split('.');
      if (parts[0] === 'v2' && /^[0-9a-f]{12}$/.test(parts[1])) keyIds.add(parts[1]);
      else legacySecrets += 1;
    }
  }
  return { collections, secretKeyIds: [...keyIds].sort(), legacySecrets };
}

/** Collections whose count, checksum or indexes differ between two descriptions. */
export function compareDescriptions(expected, actual) {
  const problems = [];
  const byName = new Map(actual.collections.map((c) => [c.name, c]));
  for (const c of expected.collections) {
    const got = byName.get(c.name);
    if (!got) { problems.push(`${c.name}: missing`); continue; }
    if (got.count !== c.count) problems.push(`${c.name}: ${got.count} documents, expected ${c.count}`);
    if (got.hash !== c.hash) problems.push(`${c.name}: checksum differs`);
    const missingIndexes = c.indexes.filter((i) => !got.indexes.includes(i));
    if (missingIndexes.length) problems.push(`${c.name}: indexes missing (${missingIndexes.join(', ')})`);
  }
  for (const c of actual.collections) if (!expected.collections.some((e) => e.name === c.name)) problems.push(`${c.name}: not in the backup`);
  return problems;
}

/** Key ids the backup's secrets need that the given configuration does not have. */
export const missingKeyIds = (manifest, env = process.env) => manifest.secretKeyIds.filter((id) => !configuredKeyIds(env).includes(id));

/**
 * Runs a MongoDB tool. `mode` local: the tool on PATH (or MONGO_TOOLS_DIR), with the connection string
 * in a private config file, never on the command line. `mode` docker: inside the compose service, where
 * it connects to its own mongod. Resolves with the exit code; stderr is kept for errors only.
 */
/** Runs a command and returns its standard output. */
function captureCommand(command, args) {
  return new Promise((resolve, reject) => {
    const child = spawn(command, args, { stdio: ['ignore', 'pipe', 'pipe'] });
    let out = '';
    let err = '';
    child.stdout.on('data', (d) => { out = (out + d).slice(-4000); });
    child.stderr.on('data', (d) => { err = (err + d).slice(-4000); });
    child.on('error', (error) => reject(new OpsError('TOOL_MISSING', `${command} could not be started (${error.code})`)));
    child.on('close', (code) => (code === 0 ? resolve(out.trim()) : reject(new OpsError('TOOL_FAILED', `${command} ended with code ${code}: ${redactTool(err)}`))));
  });
}

/**
 * --mode docker runs mongodump and mongorestore against the mongod inside the compose service, while
 * every check (empty target, source database, comparison) uses MONGODB_URI. Both must be the same
 * server, or a restore could pass its checks on one server and write into another. A replica set's
 * replicaSetId is unique, so it is compared on both sides. The compose mongod must accept mongosh
 * without credentials (as the stack in this repository does); otherwise use --mode local.
 */
export async function assertSameServer(connection, { compose = [], service = 'mongo', exec = captureCommand } = {}) {
  let viaUri;
  try {
    viaUri = String((await connection.db.admin().command({ replSetGetConfig: 1 })).config.settings.replicaSetId);
  } catch {
    throw new OpsError('SERVER_MISMATCH', '--mode docker needs MONGODB_URI to reach the replica set of the compose service; its configuration could not be read');
  }
  let viaService;
  try {
    viaService = await exec('docker', ['compose', ...compose.flatMap((f) => ['-f', f]), 'exec', '-T', service, 'mongosh', '--quiet', '--eval', 'print(String(db.adminCommand({ replSetGetConfig: 1 }).config.settings.replicaSetId))']);
  } catch (error) {
    throw new OpsError('SERVER_MISMATCH', `The compose service "${service}" could not be asked which replica set it runs (${error.message}). A mongod that needs credentials works only with --mode local`);
  }
  if (viaService !== viaUri) throw new OpsError('SERVER_MISMATCH', `Refused: MONGODB_URI and the compose service "${service}" are different servers. Point MONGODB_URI at the same MongoDB, or use --mode local`);
}

export function runTool(tool, args, { mode = 'local', uri, compose = [], service = 'mongo', toolsDir, stdin, stdout } = {}) {
  return (async () => {
    let configDir;
    let command;
    let fullArgs;
    if (mode === 'docker') {
      command = 'docker';
      fullArgs = ['compose', ...compose.flatMap((f) => ['-f', f]), 'exec', '-T', service, tool, ...args];
    } else {
      configDir = await mkdtemp(path.join(os.tmpdir(), 'undo-tool-'));
      const config = path.join(configDir, 'config.yaml');
      await writeFile(config, `uri: ${JSON.stringify(uri)}\n`, { mode: 0o600 });
      command = toolsDir ? path.join(toolsDir, tool) : tool;
      fullArgs = [`--config=${config}`, ...args];
    }
    try {
      return await new Promise((resolve, reject) => {
        const child = spawn(command, fullArgs, { stdio: [stdin ? 'pipe' : 'ignore', stdout ? 'pipe' : 'ignore', 'pipe'] });
        let stderr = '';
        child.stderr.on('data', (d) => { stderr = (stderr + d).slice(-4000); });
        child.on('error', (err) => reject(new OpsError('TOOL_MISSING', `${tool} could not be started (${err.code}). Install MongoDB Database Tools, set MONGO_TOOLS_DIR, or use --mode docker`)));
        const work = [];
        if (stdin) work.push(pipeline(stdin, child.stdin));
        if (stdout) work.push(stdout(child.stdout));
        child.on('close', async (code) => {
          try { await Promise.all(work); } catch (err) { reject(err); return; }
          if (code === 0) resolve(0);
          else reject(new OpsError('TOOL_FAILED', `${tool} ended with code ${code}: ${redactTool(stderr, uri)}`));
        });
      });
    } finally {
      if (configDir) await rm(configDir, { recursive: true, force: true });
    }
  })();
}

/** Tool output can quote the connection string; it is replaced by its masked form. */
export function redactTool(text, uri) {
  let out = String(text).trim().split('\n').slice(-3).join(' ');
  if (uri) out = out.split(uri).join(maskUri(uri));
  return out.replace(/mongodb(\+srv)?:\/\/[^\s'"]+/g, (m) => maskUri(m));
}

/** Small argument parser: --name value and --flag. */
export function parseArgs(argv, { flags = [], values = [] }) {
  const out = {};
  for (let i = 0; i < argv.length; i += 1) {
    const a = argv[i];
    if (!a.startsWith('--')) throw new OpsError('USAGE', `Unexpected argument "${a}"`);
    const name = a.slice(2);
    if (flags.includes(name)) out[name] = true;
    else if (values.includes(name)) {
      if (i + 1 >= argv.length) throw new OpsError('USAGE', `--${name} needs a value`);
      out[name] = argv[++i];
    } else throw new OpsError('USAGE', `Unknown option --${name}`);
  }
  return out;
}

export const now = () => new Date().toISOString();
export const ms = (start) => Math.round(performance.now() - start);
