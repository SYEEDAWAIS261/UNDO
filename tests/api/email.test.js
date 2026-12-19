// Sends real email over SMTP to a local server: content, retry after a failure, and honest status.
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { SMTPServer } from 'smtp-server';

let smtp; let api; let h; let models;
const inbox = [];
let refuse = 0;

beforeAll(async () => {
  smtp = new SMTPServer({
    authOptional: true, disabledCommands: ['STARTTLS'],
    onData(stream, session, done) {
      let raw = '';
      stream.on('data', (c) => { raw += c; });
      stream.on('end', () => {
        if (refuse > 0) { refuse -= 1; done(new Error('Mailbox busy')); return; }
        inbox.push({ to: session.envelope.rcptTo.map((r) => r.address), from: session.envelope.mailFrom.address, raw: raw.replace(/=\r\n/g, '').replace(/=3D/g, '=') });
        done();
      });
    },
  });
  await new Promise((r) => { smtp.listen(0, '127.0.0.1', r); });
  // Read when the configuration module is first loaded, so it is set before any API import.
  process.env.SMTP_URL = `smtp://127.0.0.1:${smtp.server.address().port}`;
  process.env.EMAIL_FROM = 'UNDO <no-reply@undo.example>';
  h = await import('./harness.js');
  models = await import('../../apps/api/src/models/index.js');
  api = await h.startApi();
});
afterAll(async () => { await api.stop(); await new Promise((r) => { smtp.close(r); }); });

const form = (email) => ({ name: 'Ada', email, password: h.PASSWORD, confirmPassword: h.PASSWORD, acceptTerms: true });

describe('email over SMTP', () => {
  it('delivers a confirmation link that works, then removes the text', async () => {
    const email = h.uniqueEmail();
    const res = await api.http.post('/api/v1/auth/register').send(form(email)).expect(201);
    expect(res.body.data).toMatchObject({ verificationEmail: 'queued', devOutbox: false });
    const mail = await h.waitFor(() => inbox.find((m) => m.to.includes(email)), { message: 'the email' });
    expect(mail.from).toBe('no-reply@undo.example');
    await api.http.post('/api/v1/auth/verify-email').send({ token: /token=([\w-]{20,})/.exec(mail.raw)[1] }).expect(200);
    const stored = await h.waitFor(() => models.EmailMessage.findOne({ to: email, status: 'SENT' }));
    expect(stored.text).toBeUndefined();
    expect(stored.sentAt).toBeInstanceOf(Date);
    await api.http.get('/api/v1/dev/outbox').expect(404);
  });

  it('tries again after a failure and only then says SENT', async () => {
    const email = h.uniqueEmail();
    refuse = 1;
    await api.http.post('/api/v1/auth/register').send(form(email)).expect(201);
    const failed = await h.waitFor(() => models.EmailMessage.findOne({ to: email, error: { $exists: true } }), { message: 'the first failure' });
    expect(failed.status).toBe('QUEUED');
    await h.waitFor(() => models.EmailMessage.findOne({ to: email, status: 'SENT' }), { timeout: 10_000, message: 'the retry' });
    expect(inbox.filter((m) => m.to.includes(email))).toHaveLength(1);
  });

  it('cannot be used to add recipients or headers', async () => {
    await api.http.post('/api/v1/auth/register').send(form('a@example.com\r\nBcc: victim@example.com')).expect(400);
    await api.http.post('/api/v1/auth/register').send({ ...form(h.uniqueEmail()), name: 'Eve\r\nBcc: victim@example.com' });
    expect(inbox.every((m) => !m.to.includes('victim@example.com') && !/^Bcc:/mi.test(m.raw.split('\r\n\r\n')[0]))).toBe(true);
  });
});
