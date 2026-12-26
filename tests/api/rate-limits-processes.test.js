// Two real API processes: with the MongoDB store they share one limit; with the memory
// fallback each process counts on its own, which is why memory is for emergencies only.
// Every variable is passed explicitly; .env is never read (NODE_ENV=test).
import { spawn } from 'node:child_process';
import crypto from 'node:crypto';
import net from 'node:net';
import { fileURLToPath } from 'node:url';
import mongoose from 'mongoose';
import { afterAll, describe, expect, it } from 'vitest';

const ROOT = fileURLToPath(new URL('../..', import.meta.url));
const LIMIT = 6;
const children = new Set();
const databases = new Set();

const freePort = () => new Promise((resolve, reject) => {
  const s = net.createServer().listen(0, '127.0.0.1', () => { const { port } = s.address(); s.close(() => resolve(port)); });
  s.on('error', reject);
});

async function startProcess({ db, store }) {
  const port = await freePort();
  const uri = new URL(process.env.TEST_MONGODB_URI);
  uri.pathname = `/${db}`;
  const output = [];
  const child = spawn(process.execPath, ['apps/api/src/server.js'], {
    cwd: ROOT,
    stdio: ['ignore', 'pipe', 'pipe'],
    env: {
      // Windows child processes need SystemRoot to open network connections; elsewhere it is unset.
      ...(process.env.SystemRoot ? { SystemRoot: process.env.SystemRoot } : {}),
      PATH: process.env.PATH, NODE_ENV: 'test', PORT: String(port), MONGODB_URI: uri.toString(),
      JWT_SECRET: process.env.JWT_SECRET, ENCRYPTION_KEY: process.env.ENCRYPTION_KEY, APP_URL: 'http://localhost:5173',
      WORKER_INLINE: 'false', RATE_LIMIT_STORE: store,
      RATE_LIMIT_AUTH_PER_15_MIN: String(LIMIT), RATE_LIMIT_USER_PER_MIN: '100000', RATE_LIMIT_KEY_PER_MIN: '100000',
    },
  });
  children.add(child);
  child.stdout.on('data', (d) => output.push(String(d)));
  child.stderr.on('data', (d) => output.push(String(d)));
  const origin = `http://127.0.0.1:${port}`;
  const deadline = Date.now() + 20_000;
  for (;;) {
    if (child.exitCode !== null) throw new Error(`API process exited: ${output.join('')}`);
    try { if ((await fetch(`${origin}/health/ready`)).ok) break; } catch { /* not listening yet */ }
    if (Date.now() > deadline) throw new Error(`API process did not start: ${output.join('')}`);
    await new Promise((r) => { setTimeout(r, 200); });
  }
  return { origin, child };
}

// A process that has ended has an exit code, or a signal when it was killed. On Windows kill() always
// ends the process at once, so there it ends with signalCode 'SIGTERM' and exitCode null.
const ended = (child) => child.exitCode !== null || child.signalCode !== null;

const stop = (child) => new Promise((resolve) => {
  if (ended(child)) { resolve(); return; }
  child.once('exit', resolve);
  child.kill('SIGTERM');
  setTimeout(() => child.kill('SIGKILL'), 5000).unref();
});

/** Sends failed sign-ins in turn to each process and returns their statuses. */
async function attempts(processes, count) {
  const statuses = [];
  for (let i = 0; i < count; i += 1) {
    const { origin } = processes[i % processes.length];
    const res = await fetch(`${origin}/api/v1/auth/login`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ email: `nobody-${i}@example.com`, password: 'Wrong-password-1' }),
    });
    statuses.push(res.status);
  }
  return statuses;
}

async function run(store) {
  const db = `undo_test_${crypto.randomBytes(5).toString('hex')}`;
  databases.add(db);
  const processes = await Promise.all([startProcess({ db, store }), startProcess({ db, store })]);
  try {
    return await attempts(processes, LIMIT * 2 + 2);
  } finally {
    await Promise.all(processes.map((p) => stop(p.child)));
  }
}

afterAll(async () => {
  await Promise.all([...children].map(stop));
  const connection = await mongoose.createConnection(process.env.TEST_MONGODB_URI).asPromise();
  for (const db of databases) await connection.useDb(db).dropDatabase();
  await connection.close();
});

describe('the clean-up of child processes', () => {
  it('also finishes for a process that a signal ended, as every kill does on Windows', async () => {
    const child = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore' });
    children.add(child);
    await new Promise((r) => { setTimeout(r, 200); });
    await stop(child);
    expect(child.exitCode).toBeNull();
    expect(child.signalCode).toBe('SIGTERM');
    // A second stop, as afterAll makes for every process, must not wait for an exit that already happened.
    await expect(Promise.race([stop(child).then(() => 'done'), new Promise((r) => { setTimeout(() => r('waiting'), 2000); })])).resolves.toBe('done');
  });
});

describe('two API processes', () => {
  it('share one limit with the MongoDB store', async () => {
    const statuses = await run('mongo');
    expect(statuses.filter((s) => s === 401)).toHaveLength(LIMIT);
    expect(statuses.slice(LIMIT).every((s) => s === 429)).toBe(true);
  }, 60_000);

  it('each allow the full limit with the memory fallback (the control run)', async () => {
    const statuses = await run('memory');
    expect(statuses.filter((s) => s === 401)).toHaveLength(LIMIT * 2);
    expect(statuses.slice(LIMIT * 2).every((s) => s === 429)).toBe(true);
  }, 60_000);
});
