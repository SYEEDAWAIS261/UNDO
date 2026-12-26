// Starts the real server process with wrong production settings. It has to refuse, and say why.
import { spawn } from 'node:child_process';
import net from 'node:net';
import { describe, expect, it } from 'vitest';

const good = {
  NODE_ENV: 'production', PORT: '4779', LOG_LEVEL: 'info', APP_URL: 'https://undo.example.com',
  MONGODB_URI: 'mongodb://127.0.0.1:1/none?serverSelectionTimeoutMS=300',
  JWT_SECRET: 'x'.repeat(40), ENCRYPTION_KEY: 'ab'.repeat(32),
  ALLOW_PRIVATE_WEBHOOKS: 'false', SMTP_URL: '', CORS_ORIGINS: '',
};
const start = (overrides) => new Promise((resolve) => {
  const child = spawn(process.execPath, ['apps/api/src/server.js'], { env: { PATH: process.env.PATH, ...good, ...overrides } });
  let output = '';
  child.stdout.on('data', (c) => { output += c; });
  child.stderr.on('data', (c) => { output += c; });
  child.on('close', (code) => resolve({ code, output }));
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
  ])('%s', async (name, overrides, message) => {
    const { code, output } = await start(overrides);
    expect(code).not.toBe(0);
    expect(output).toMatch(message);
    for (const key of ['ab'.repeat(32), 'cd'.repeat(32), 'CD'.repeat(32)]) expect(output).not.toContain(key);
  });

  it('when the database cannot be reached, and does not print secrets', async () => {
    const { code, output } = await start({});
    expect(code).not.toBe(0);
    expect(output).not.toMatch(/Invalid environment/);
    expect(output).not.toContain(good.JWT_SECRET);
    expect(output).not.toContain(good.ENCRYPTION_KEY);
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
    const blocker = net.createServer().listen(4781, '0.0.0.0');
    await new Promise((resolve) => { blocker.once('listening', resolve); });
    try {
      const { code, output } = await start({ MONGODB_URI: process.env.TEST_MONGODB_URI.replace('/?', '/undo_test_port?'), PORT: '4781' });
      expect(code).not.toBe(0);
      expect(output).toContain('Could not start the HTTP server: The port is already in use');
      expect(output).toContain('"code":"EADDRINUSE"');
    } finally { blocker.close(); }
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
