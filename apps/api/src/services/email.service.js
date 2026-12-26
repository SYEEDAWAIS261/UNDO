import nodemailer from 'nodemailer';
import { EmailMessage } from '../models/index.js';
import { env } from '../config/env.js';
import { logger } from '../config/logger.js';
import { storedJobError } from '../utils/safe-error.js';
import { enqueue } from '../jobs/queue.js';

const transport = env.emailConfigured ? nodemailer.createTransport(env.SMTP_URL) : null;

/**
 * Queues an email. Without SMTP it is stored as NOT_SENT and never reported as delivered; in
 * development the text can be read in the outbox page.
 */
export async function sendEmail({ to, subject, text }) {
  if (!transport) {
    // In production the text is dropped: it may hold a live sign-in link nobody will receive.
    await EmailMessage.create({ to, subject, status: 'NOT_SENT', ...(env.isProduction ? {} : { text }) });
    logger.warn({ subject }, 'Email not sent: SMTP_URL is not configured');
    return { queued: false };
  }
  const message = await EmailMessage.create({ to, subject, text, status: 'QUEUED' });
  await enqueue('email.send', { id: String(message._id) }, { maxAttempts: 6 });
  return { queued: true };
}

export async function deliverEmail(id, { isLastAttempt }) {
  const message = await EmailMessage.findById(id);
  if (!message || message.status === 'SENT') return;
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
