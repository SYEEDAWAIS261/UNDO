// EMAIL_DISABLED checked where it matters: at the network. A local SMTP listener counts every
// connection, and real processes run the email service against it with email off and on.
import { spawn } from 'node:child_process';
import crypto from 'node:crypto';
import net from 'node:net';
import mongoose from 'mongoose';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

let smtp; let port; let connections = 0; let db; let uri;

/** Just enough SMTP for nodemailer to deliver one message. */
function smtpServer() {
  return net.createServer((socket) => {
    connections += 1;
    let data = false;
    socket.write('220 test ESMTP\r\n');
    let buffer = '';
    socket.on('data', (chunk) => {
      buffer += chunk;
      let end;
      while ((end = buffer.indexOf('\r\n')) >= 0) {
        const line = buffer.slice(0, end);
        buffer = buffer.slice(end + 2);
        if (data) { if (line === '.') { data = false; socket.write('250 queued\r\n'); } continue; }
        const verb = line.slice(0, 4).toUpperCase();
        if (verb === 'EHLO' || verb === 'HELO') socket.write('250 test\r\n');
        else if (verb === 'DATA') { data = true; socket.write('354 go\r\n'); } else if (verb === 'QUIT') { socket.end('221 bye\r\n'); } else socket.write('250 ok\r\n');
      }
    });
    socket.on('error', () => {});
  });
}

beforeAll(async () => {
  smtp = smtpServer();
  await new Promise((resolve) => { smtp.listen(0, '127.0.0.1', resolve); });
  ({ port } = smtp.address());
  const u = new URL(process.env.TEST_MONGODB_URI);
  u.pathname = `/undo_test_email_${crypto.randomBytes(4).toString('hex')}`;
  uri = u.toString();
  db = await mongoose.createConnection(uri).asPromise();
});
afterAll(async () => {
  await db?.dropDatabase();
  await db?.close();
  await new Promise((resolve) => { smtp.close(resolve); });
});

// Runs `body` in a fresh process with the email service loaded under `env`, and returns what it prints.
const SETUP = `
const { connectDatabase, createIndexes } = await import('./apps/api/src/config/database.js');
const mongoose = (await import('mongoose')).default;
const { EmailMessage, Job } = await import('./apps/api/src/models/index.js');
const email = await import('./apps/api/src/services/email.service.js');
await connectDatabase(process.env.MONGODB_URI);
await createIndexes();
const out = {};
`;
const run = (body, overrides) => new Promise((resolve, reject) => {
  const script = `${SETUP}${body}\nconsole.log(JSON.stringify(out));\nawait mongoose.disconnect();`;
  const child = spawn(process.execPath, ['--input-type=module', '-e', script], {
    env: {
      PATH: process.env.PATH, NODE_ENV: 'test', LOG_LEVEL: 'silent', APP_URL: 'http://localhost:5173', MONGODB_URI: uri,
      JWT_SECRET: 'x'.repeat(40), ENCRYPTION_KEY: 'ab'.repeat(32), SMTP_URL: `smtp://127.0.0.1:${port}`, ...overrides,
    },
  });
  let out = ''; let err = '';
  child.stdout.on('data', (c) => { out += c; });
  child.stderr.on('data', (c) => { err += c; });
  child.on('close', (code) => (code === 0 ? resolve(JSON.parse(out.trim().split('\n').pop())) : reject(new Error(`exit ${code}: ${err.slice(-500)}`))));
});

describe('EMAIL_DISABLED=true', () => {
  it('sends nothing, ends queued jobs without failing, and holds what was queued', async () => {
    const before = connections;
    const out = await run(`
      // Queued while email worked, delivered by a process that has it off.
      const queued = await EmailMessage.create({ to: 'held@example.com', subject: 'Queued earlier', text: 'reset link', status: 'QUEUED' });
      try { await email.deliverEmail(queued._id, { isLastAttempt: false }); out.threw = false; } catch { out.threw = true; }
      out.queued = await EmailMessage.findById(queued._id).lean();
      out.sent = await email.sendEmail({ to: 'new@example.com', subject: 'New', text: 'hello' });
      out.fresh = await EmailMessage.findOne({ to: 'new@example.com' }).lean();
      out.jobs = await Job.countDocuments({ type: 'email.send' });
    `, { EMAIL_DISABLED: 'true' });
    expect(connections - before).toBe(0);
    expect(out.threw).toBe(false);
    expect(out.queued).toMatchObject({ status: 'HELD', text: 'reset link' });
    expect(out.queued.heldAt).toBeTruthy();
    expect(out.sent).toEqual({ queued: false });
    expect(out.fresh.status).toBe('NOT_SENT');
    expect(out.jobs).toBe(0);
  });

  it('drops a held email after the hold limit, and its text with it', async () => {
    const out = await run(`
      const old = new Date(Date.now() - email.HELD_SEND_WITHIN_MS - 60_000);
      const { insertedId } = await EmailMessage.collection.insertOne({ to: 'old@example.com', subject: 'Old', text: 'expired link', status: 'HELD', heldAt: old, createdAt: old, updatedAt: old });
      out.result = await email.resumeHeldEmail();
      out.old = await EmailMessage.findById(insertedId).lean();
      out.young = await EmailMessage.findOne({ to: 'held@example.com' }).lean();
    `, { EMAIL_DISABLED: 'true' });
    expect(out.result).toEqual({ resumed: 0, dropped: 1 });
    expect(out.old.status).toBe('NOT_SENT');
    expect(out.old.text).toBeUndefined();
    // Still within the limit and email still off: kept as it is.
    expect(out.young.status).toBe('HELD');
  });
});

describe('email turned back on', () => {
  it('sends the held email once, and new email as before', async () => {
    const before = connections;
    const out = await run(`
      out.first = await email.resumeHeldEmail();
      out.second = await email.resumeHeldEmail();
      const held = await EmailMessage.findOne({ to: 'held@example.com' });
      out.jobs = await Job.countDocuments({ type: 'email.send', 'payload.id': String(held._id) });
      await email.deliverEmail(held._id, { isLastAttempt: false });
      out.held = await EmailMessage.findById(held._id).lean();
      await email.sendEmail({ to: 'later@example.com', subject: 'Later', text: 'hi' });
      const later = await EmailMessage.findOne({ to: 'later@example.com' });
      await email.deliverEmail(later._id, { isLastAttempt: false });
      out.later = await EmailMessage.findById(later._id).lean();
    `, { EMAIL_DISABLED: 'false' });
    expect(out.first).toEqual({ resumed: 1, dropped: 0 });
    expect(out.second).toEqual({ resumed: 0, dropped: 0 });
    expect(out.jobs).toBe(1);
    expect(out.held.status).toBe('SENT');
    expect(out.held.text).toBeUndefined();
    expect(out.later.status).toBe('SENT');
    // The control: the same process with email on does reach the server, so the zero above counts.
    expect(connections - before).toBeGreaterThanOrEqual(2);
  });

  it('drops, at delivery, a resumed email whose hold limit has passed', async () => {
    const before = connections;
    const out = await run(`
      const old = new Date(Date.now() - email.HELD_SEND_WITHIN_MS - 60_000);
      const { insertedId } = await EmailMessage.collection.insertOne({ to: 'late@example.com', subject: 'Late', text: 'expired link', status: 'QUEUED', heldAt: old, createdAt: old, updatedAt: old });
      await email.deliverEmail(insertedId, { isLastAttempt: false });
      out.late = await EmailMessage.findById(insertedId).lean();
    `, { EMAIL_DISABLED: 'false' });
    expect(out.late).toMatchObject({ status: 'NOT_SENT', error: 'EMAIL_HELD_TOO_LONG' });
    expect(out.late.text).toBeUndefined();
    expect(connections - before).toBe(0);
  });

  it('stops resuming an email that workers keep holding: they disagree about email', async () => {
    const before = connections;
    const hold = (id) => run(`await email.deliverEmail('${id}', { isLastAttempt: false }); out.m = await EmailMessage.findById('${id}').lean();`, { EMAIL_DISABLED: 'true' });
    const resume = () => run('out.r = await email.resumeHeldEmail();', { EMAIL_DISABLED: 'false' });
    const made = await run(`out.id = String((await EmailMessage.create({ to: 'bounce@example.com', subject: 'Bounce', text: 'x', status: 'QUEUED' }))._id);`, { EMAIL_DISABLED: 'false' });
    for (let i = 1; i <= 3; i += 1) {
      const { m } = await hold(made.id);
      expect(m).toMatchObject({ status: 'HELD', holds: i });
      const { r } = await resume();
      // Resumed after the first and second hold; after the third it stays held.
      expect(r.resumed).toBe(i < 3 ? 1 : 0);
    }
    const { m } = await run(`out.m = await EmailMessage.findById('${made.id}').lean();`, { EMAIL_DISABLED: 'false' });
    expect(m.status).toBe('HELD');
    expect(connections - before).toBe(0);
  });

  it('makes one email for one dedupe key, however often it is asked for', async () => {
    const out = await run(`
      for (let i = 0; i < 3; i += 1) await email.sendEmail({ to: 'once@example.com', subject: 'Once', text: 'x', dedupeKey: 'test:once' });
      out.messages = await EmailMessage.countDocuments({ to: 'once@example.com' });
      const m = await EmailMessage.findOne({ to: 'once@example.com' });
      out.jobs = await Job.countDocuments({ type: 'email.send', 'payload.id': String(m._id) });
    `, { EMAIL_DISABLED: 'false' });
    expect(out).toEqual({ messages: 1, jobs: 1 });
  });
});
