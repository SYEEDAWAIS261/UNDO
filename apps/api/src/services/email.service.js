import nodemailer from 'nodemailer';
import { EmailMessage } from '../models/index.js';
import { env } from '../config/env.js';
import { logger } from '../config/logger.js';
import { storedJobError } from '../utils/safe-error.js';
import { enqueue } from '../jobs/queue.js';
import { inTransaction } from '../config/database.js';

const transport = env.emailConfigured ? nodemailer.createTransport(env.SMTP_URL) : null;
const SEND_ATTEMPTS = 6;
/**
 * How long an email held while email was off may still be sent once it is back on. Older ones are
 * dropped: they may hold a sign-in or reset link that has expired, or news that is no longer new.
 */
export const HELD_SEND_WITHIN_MS = 24 * 3600_000;
/**
 * A message held this often is not resumed again. Held again right after a resume means a worker
 * with EMAIL_DISABLED (or no SMTP_URL) shares this database with one that sends: without a limit it
 * would go back and forth every 15 minutes. It then waits as HELD until it is dropped, and is counted
 * in the admin health page (email.held).
 */
export const MAX_HOLDS = 3;

/** Logged once at the start of each API and worker process in production with email off. */
export function warnAboutEmail(log, who = 'API') {
  if (env.EMAIL_DISABLED && env.isProduction) log.warn(`${who}: EMAIL_DISABLED is on: no email is sent, so nobody can confirm an address, reset a password or hear about a restore. Turn it off and set SMTP_URL for a real installation`);
}

const queueSend = (id, dedupeKey, session = null) => enqueue('email.send', { id: String(id) }, { maxAttempts: SEND_ATTEMPTS, session, ...(dedupeKey ? { dedupeKey } : {}) });
const tooOld = (message, now = Date.now()) => message.heldAt && message.createdAt.getTime() < now - HELD_SEND_WITHIN_MS;
const DROP = { $set: { status: 'NOT_SENT', error: 'EMAIL_HELD_TOO_LONG' }, $unset: { text: '' } };

/**
 * Queues an email. Without SMTP it is stored as NOT_SENT and never reported as delivered; in
 * development the text can be read in the outbox page.
 *
 * With a `dedupeKey` the email is made once: asking again for the same key queues nothing new.
 */
export async function sendEmail({ to, subject, text, dedupeKey }) {
  const key = dedupeKey ? { dedupeKey } : {};
  if (!transport) {
    try {
      // In production the text is dropped: it may hold a live sign-in link nobody will receive.
      await EmailMessage.create({ to, subject, status: 'NOT_SENT', ...key, ...(env.isProduction ? {} : { text }) });
    } catch (error) {
      if (!(dedupeKey && error.code === 11000)) throw error;
      return { queued: false };
    }
    logger.warn({ subject }, env.EMAIL_DISABLED ? 'Email not sent: EMAIL_DISABLED=true' : 'Email not sent: SMTP_URL is not configured');
    return { queued: false };
  }
  let message;
  try {
    message = await EmailMessage.create({ to, subject, text, status: 'QUEUED', ...key });
  } catch (error) {
    if (!(dedupeKey && error.code === 11000)) throw error;
    // Made by an earlier try, perhaps without its job: the job's own key makes this one job at most.
    const existing = await EmailMessage.findOne({ dedupeKey });
    if (existing?.status === 'QUEUED') await queueSend(existing._id, `email:${existing._id}`);
    return { queued: existing?.status === 'QUEUED' };
  }
  await queueSend(message._id, dedupeKey ? `email:${message._id}` : undefined);
  return { queued: true };
}

export async function deliverEmail(id, { isLastAttempt }) {
  const message = await EmailMessage.findById(id);
  if (!message || message.status !== 'QUEUED') return;
  if (!transport) {
    // Queued while email worked; this process has EMAIL_DISABLED or no SMTP_URL. Nothing is sent and
    // the job ends here, without failing six times. The message waits as HELD (resumeHeldEmail).
    await EmailMessage.updateOne({ _id: id, status: 'QUEUED' }, { $set: { status: 'HELD', heldAt: new Date() }, $inc: { holds: 1 } });
    if (message.holds) {
      logger.warn({ holds: message.holds + 1 }, 'Email held again after it was resumed: a worker without email shares this database with one that sends. Give every worker the same EMAIL_DISABLED and SMTP_URL');
      if (message.holds + 1 >= MAX_HOLDS) logger.error({ holds: message.holds + 1 }, 'Email held too often: it is no longer resumed and is dropped 24 hours after it was made');
    }
    else logger.warn({ subject: message.subject }, env.EMAIL_DISABLED ? 'Email held: EMAIL_DISABLED=true' : 'Email held: SMTP_URL is not configured');
    return;
  }
  // Held once and resumed, but its job only ran after the hold limit (retries, a long queue).
  if (tooOld(message)) {
    await EmailMessage.updateOne({ _id: id, status: 'QUEUED' }, DROP);
    return;
  }
  try {
    await transport.sendMail({ from: env.EMAIL_FROM, to: message.to, subject: message.subject, text: message.text });
    // The text is cleared once it is no longer needed, since it can hold single-use links.
    await EmailMessage.updateOne({ _id: id }, { $set: { status: 'SENT', sentAt: new Date() }, $unset: { text: '', error: '' } });
  } catch (error) {
    // A mail server's answer can quote the recipient or the message: only a code is kept.
    await EmailMessage.updateOne({ _id: id }, { $set: { error: storedJobError(error), ...(isLastAttempt ? { status: 'FAILED' } : {}) } });
    throw error;
  }
}

/**
 * Runs on a schedule. While email works, held emails younger than HELD_SEND_WITHIN_MS are queued
 * again, each once. Older ones, and every one while email stays off, are dropped once that time
 * has passed: marked NOT_SENT and their text removed.
 */
export async function resumeHeldEmail(now = new Date()) {
  const cutoff = new Date(now.getTime() - HELD_SEND_WITHIN_MS);
  const dropped = await EmailMessage.updateMany({ status: 'HELD', createdAt: { $lt: cutoff } }, DROP);
  let resumed = 0;
  if (transport) {
    const held = await EmailMessage.find({ status: 'HELD', createdAt: { $gte: cutoff }, holds: { $not: { $gte: MAX_HOLDS } } }).select('_id heldAt').limit(500).lean();
    for (const m of held) {
      // Together or not at all: a message marked QUEUED always has its job, and is never stranded.
      const back = await inTransaction(async (session) => {
        const r = await EmailMessage.updateOne({ _id: m._id, status: 'HELD' }, { $set: { status: 'QUEUED' } }, { session });
        if (r.modifiedCount) await queueSend(m._id, `email:${m._id}:held:${m.heldAt?.getTime() || 0}`, session);
        return r.modifiedCount;
      });
      if (back) resumed += 1;
    }
  }
  return { resumed, dropped: dropped.modifiedCount };
}
