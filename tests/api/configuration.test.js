// Starts the real server process with wrong production settings. It has to refuse, and say why.
import { spawn } from 'node:child_process';
import net from 'node:net';
import { afterAll, describe, expect, it } from 'vitest';
import { copyApiEnv } from '../../scripts/ops/drill.js';

const good = {
  NODE_ENV: 'production', PORT: '4779', LOG_LEVEL: 'info', APP_URL: 'https://undo.example.com',
  MONGODB_URI: 'mongodb://127.0.0.1:1/none?serverSelectionTimeoutMS=300',
  JWT_SECRET: 'x'.repeat(40), ENCRYPTION_KEY: 'ab'.repeat(32),
  // A valid production setting. Its password must never appear in any output below.
  ALLOW_PRIVATE_WEBHOOKS: 'false', SMTP_URL: 'smtps://undo-mail:mail-pass-8181@mail.example.com:465', CORS_ORIGINS: '',
};
const SMTP_PASSWORD = 'mail-pass-8181';
// Every server started here is stopped: when it has not refused within STOP_AFTER_MS (well inside
// the test's own time limit), and after the file in any case, so none is ever left running.
const STOP_AFTER_MS = 15_000;
const running = new Set();
const stop = (child) => { if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL'); };
afterAll(() => { for (const child of running) stop(child); });
const start = (overrides) => new Promise((resolve) => {
  const child = spawn(process.execPath, ['apps/api/src/server.js'], { env: { PATH: process.env.PATH, ...good, ...overrides } });
  running.add(child);
  let output = '';
  let timedOut = false;
  const timer = setTimeout(() => { timedOut = true; stop(child); }, STOP_AFTER_MS);
  child.stdout.on('data', (c) => { output += c; });
  child.stderr.on('data', (c) => { output += c; });
  child.on('close', (code) => { clearTimeout(timer); running.delete(child); resolve({ code, output, timedOut }); });
});

describe('production refuses to start', () => {
  it.each([
    ['without a token secret', { JWT_SECRET: '' }, /JWT_SECRET/],
    ['with a short token secret', { JWT_SECRET: 'short' }, /JWT_SECRET: must be at least 32/],
    ['without an encryption key', { ENCRYPTION_KEY: '' }, /ENCRYPTION_KEY/],
    ['with webhooks to private networks allowed', { ALLOW_PRIVATE_WEBHOOKS: 'true' }, /ALLOW_PRIVATE_WEBHOOKS: must not be true in production/],
    ['with an address that is not HTTPS', { APP_URL: 'http://undo.example.com' }, /APP_URL: must use https/],
    ['with a malformed previous encryption key', { ENCRYPTION_PREVIOUS_KEYS: `${'cd'.repeat(32)},not-a-key` }, /ENCRYPTION_PREVIOUS_KEYS: each key must be 64 hex/],
    ['with a previous key listed twice', { ENCRYPTION_PREVIOUS_KEYS: `${'cd'.repeat(32)}, ${'CD'.repeat(32)}` }, /ENCRYPTION_PREVIOUS_KEYS: lists the same key twice/],
    ['with the current key also listed as previous', { ENCRYPTION_PREVIOUS_KEYS: 'ab'.repeat(32) }, /ENCRYPTION_PREVIOUS_KEYS: must not contain the current/],
    ['without an SMTP server', { SMTP_URL: '' }, /SMTP_URL: must be set in production \(smtp:\/\/ or smtps:\/\/\), so password resets and restore approvals reach people/],
    ['with an SMTP setting that is not an SMTP URL', { SMTP_URL: 'https://s3cr3t-user:s3cr3t-smtp-pass@mail.example.com' }, /SMTP_URL: must be an smtp:\/\/ or smtps:\/\/ URL with a host/],
    ['with an SMTP setting that is not a URL', { SMTP_URL: 's3cr3t-smtp-pass@mail' }, /SMTP_URL: must be an smtp:\/\/ or smtps:\/\/ URL with a host/],
    ['with rate limits counted per process', { RATE_LIMIT_STORE: 'memory' }, /RATE_LIMIT_STORE: must be mongo in production: memory counts each process separately/],
  ])('%s', async (name, overrides, message) => {
    const { code, output } = await start(overrides);
    expect(code).not.toBe(0);
    expect(output).toMatch(message);
    for (const key of ['ab'.repeat(32), 'cd'.repeat(32), 'CD'.repeat(32)]) expect(output).not.toContain(key);
    // Messages name a setting, never its value.
    expect(output).not.toContain(SMTP_PASSWORD);
    expect(output.toLowerCase()).not.toContain('s3cr3t');
  });

  it('lists every wrong setting at once', async () => {
    const { code, output } = await start({ SMTP_URL: '', RATE_LIMIT_STORE: 'memory', ALLOW_PRIVATE_WEBHOOKS: 'true' });
    expect(code).not.toBe(0);
    for (const name of ['SMTP_URL', 'RATE_LIMIT_STORE', 'ALLOW_PRIVATE_WEBHOOKS']) expect(output).toContain(`  ${name}: `);
  });

  // The environment is accepted in each case below: startup goes on to the database, which is
  // unreachable here, so the process still ends, but not with a configuration error.
  it.each([
    ['no SMTP server when email is disabled on purpose', { SMTP_URL: '', EMAIL_DISABLED: 'true' }],
    ['EMAIL_DISABLED together with an SMTP server (no email is sent)', { EMAIL_DISABLED: 'true' }],
  ])('accepts %s', async (name, overrides) => {
    const { code, output } = await start(overrides);
    expect(code).not.toBe(0);
    expect(output).not.toMatch(/Invalid environment/);
    expect(output).toContain('Startup failed: Could not connect to MongoDB');
    expect(output).not.toContain(SMTP_PASSWORD);
  });

  it('lets the recovery drill start its copy in production mode, with email off', async () => {
    // The operator's environment may hold a real SMTP server: the copy must not use it.
    const env = copyApiEnv({ ...good }, good.MONGODB_URI, 4790);
    expect(env).toMatchObject({ NODE_ENV: 'production', SMTP_URL: '', EMAIL_DISABLED: 'true' });
    const { PATH: _path, ...copy } = env;
    const { code, output } = await start(copy);
    expect(code).not.toBe(0);
    expect(output).not.toMatch(/Invalid environment/);
    expect(output).toContain('Could not connect to MongoDB');
  });

  it('warns once it runs when email is disabled in production', async () => {
    const child = spawn(process.execPath, ['apps/api/src/server.js'], {
      env: { PATH: process.env.PATH, ...good, EMAIL_DISABLED: 'true', PORT: '4783', MONGODB_URI: process.env.TEST_MONGODB_URI.replace('/?', '/undo_test_email_off?') },
    });
    running.add(child);
    let output = '';
    const seen = await new Promise((resolve) => {
      const timer = setTimeout(() => resolve(false), STOP_AFTER_MS);
      const look = (c) => { output += c; if (output.includes('EMAIL_DISABLED is on')) { clearTimeout(timer); resolve(true); } };
      child.stdout.on('data', look);
      child.stderr.on('data', look);
    });
    await new Promise((resolve) => { child.once('close', resolve); stop(child); });
    running.delete(child);
    expect(seen).toBe(true);
    expect(output).toContain('UNDO API is listening');
    expect(output).not.toContain(SMTP_PASSWORD);
  });

  it('warns in the worker too when email is disabled in production', async () => {
    const child = spawn(process.execPath, ['apps/api/src/worker.js'], {
      env: { PATH: process.env.PATH, ...good, EMAIL_DISABLED: 'true', MONGODB_URI: process.env.TEST_MONGODB_URI.replace('/?', '/undo_test_email_off_worker?') },
    });
    running.add(child);
    let output = '';
    const seen = await new Promise((resolve) => {
      const timer = setTimeout(() => resolve(false), STOP_AFTER_MS);
      const look = (c) => { output += c; if (output.includes('Worker: EMAIL_DISABLED is on')) { clearTimeout(timer); resolve(true); } };
      child.stdout.on('data', look);
      child.stderr.on('data', look);
    });
    await new Promise((resolve) => { child.once('close', resolve); stop(child); });
    running.delete(child);
    expect(seen).toBe(true);
    expect(output).toContain('UNDO worker is running');
    expect(output).not.toContain(SMTP_PASSWORD);
  });

  it('sends no email when EMAIL_DISABLED is true, even with an SMTP server set', async () => {
    const script = "const { env } = await import('./apps/api/src/config/env.js'); console.log(JSON.stringify({ configured: env.emailConfigured, outbox: env.devOutbox }));";
    const read = (overrides) => new Promise((resolve) => {
      const child = spawn(process.execPath, ['--input-type=module', '-e', script], { env: { PATH: process.env.PATH, ...good, ...overrides } });
      let out = '';
      child.stdout.on('data', (c) => { out += c; });
      child.on('close', () => resolve(JSON.parse(out.trim())));
    });
    expect(await read({})).toEqual({ configured: true, outbox: false });
    expect(await read({ EMAIL_DISABLED: 'true' })).toEqual({ configured: false, outbox: false });
    expect(await read({ NODE_ENV: 'development', APP_URL: 'http://localhost:5173', EMAIL_DISABLED: 'true' })).toEqual({ configured: false, outbox: true });
  });

  it.each(['development', 'test'])('keeps %s as it was: no SMTP server and per-process counters are fine there', async (NODE_ENV) => {
    const { code, output } = await start({ NODE_ENV, APP_URL: 'http://localhost:5173', SMTP_URL: '', RATE_LIMIT_STORE: 'memory' });
    expect(code).not.toBe(0);
    // An environment error is printed before the logger exists, so it shows even in test mode,
    // where the logger itself is silent.
    expect(output).not.toMatch(/Invalid environment/);
    if (NODE_ENV === 'development') expect(output).toContain('Startup failed: Could not connect to MongoDB');
  });

  it('when the database cannot be reached, and does not print secrets', async () => {
    const { code, output } = await start({});
    expect(code).not.toBe(0);
    expect(output).not.toMatch(/Invalid environment/);
    expect(output).not.toContain(good.JWT_SECRET);
    expect(output).not.toContain(good.ENCRYPTION_KEY);
    expect(output).not.toContain(SMTP_PASSWORD);
  });

  it('logs a fixed description of an unreachable database, never the driver\'s text or the address', async () => {
    // The driver's message names the host it could not find, and the address carries a password.
    const uri = 'mongodb://s3cr3t-user:s3cr3t-pass-4646@s3cr3t-host-4646.invalid:1/x?serverSelectionTimeoutMS=300';
    const { code, output } = await start({ MONGODB_URI: uri });
    expect(code).not.toBe(0);
    expect(output).toContain('Startup failed: Could not connect to MongoDB. Check MONGODB_URI');
    expect(output).toContain('"code":"DATABASE_UNAVAILABLE"');
    expect(output.toLowerCase()).not.toContain('s3cr3t');
  });

  it('logs a fixed description when the port is taken', async () => {
    // Held the way the API listens (no address: every interface, IPv6 and IPv4), so the API's own
    // listen collides on every system. Holding only 0.0.0.0 lets it start on Windows.
    const blocker = net.createServer().listen(4781);
    // Fails at once, rather than waiting for the time limit, when the port is not free to begin with.
    await new Promise((resolve, reject) => { blocker.once('listening', resolve); blocker.once('error', reject); });
    try {
      const { code, output, timedOut } = await start({ MONGODB_URI: process.env.TEST_MONGODB_URI.replace('/?', '/undo_test_port?'), PORT: '4781' });
      expect(timedOut).toBe(false); // it refused by itself, rather than being stopped
      expect(code).not.toBe(0);
      expect(output).toContain('Could not start the HTTP server: The port is already in use');
      expect(output).toContain('"code":"EADDRINUSE"');
    } finally { await new Promise((resolve) => { blocker.close(resolve); }); }
  });

  // Needs a MongoDB that is not a replica set: TEST_STANDALONE_URI=mongodb://127.0.0.1:27018/x
  it.skipIf(!process.env.TEST_STANDALONE_URI)('on a database without transactions', async () => {
    const { code, output } = await start({ MONGODB_URI: process.env.TEST_STANDALONE_URI });
    expect(code).not.toBe(0);
    expect(output).toMatch(/not a replica set/);
    expect(output).toContain('Startup failed: MongoDB is not a replica set, so transactions are unavailable. UNDO does not run in production without them');
    expect(output).toContain('"code":"DATABASE_NOT_REPLICA_SET"');
  });
});
