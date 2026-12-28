import { Notification, User } from '../models/index.js';
import { env } from '../config/env.js';
import { notFound } from '../utils/errors.js';
import { sendEmail } from './email.service.js';

/**
 * Creates in-app notifications and queues emails, following each person's preferences.
 * Pass `email: false` when the caller already sends its own message.
 *
 * With a `dedupeKey`, sending the same notice again (a retried job, a follow-up that ran twice)
 * adds nothing: each person gets one notification and one email per key.
 *
 * Titles and bodies never contain a record's label (D10): they name a record by type and
 * identifier. `subject` says which record a notification is about.
 */
export async function notify({ users, project, type, title, body, link, subject, email = true, dedupeKey }) {
  const people = await User.find({ _id: { $in: users }, status: 'active' });
  for (const user of people) {
    const pref = user.preferences?.notifications?.[type] || {};
    if (pref.inApp !== false) {
      try {
        await Notification.create({ user: user._id, project: project?._id, type, title, body, link, ...(subject ? { subject } : {}), ...(dedupeKey ? { dedupeKey } : {}) });
      } catch (error) {
        if (!(dedupeKey && error.code === 11000)) throw error;
      }
    }
    if (email && pref.email !== false) {
      await sendEmail({
        dedupeKey: dedupeKey && `${dedupeKey}:${user._id}`,
        to: user.email, subject: title,
        text: [`Hello ${user.name},`, '', title, ...(body ? [body] : []), '', ...(link ? [`${env.APP_URL}${link}`, ''] : []), `Change what you receive: ${env.APP_URL}/app/notifications`].join('\n'),
      });
    }
  }
}

/**
 * Restore notifications written by older versions named the record by its label, and could carry
 * an application's own error text. They are shown with the fixed wording of today.
 */
const LEGACY_RESTORE = /^recovery\./;
function shownText(n) {
  if (n.subject || !LEGACY_RESTORE.test(n.type)) return { title: n.title, body: n.body };
  const title = n.type === 'recovery.requested' ? 'Restore requested' : n.type === 'recovery.succeeded' ? 'Restore finished' : 'Restore did not finish';
  return { title, body: 'Open it to see the details.' };
}

export const serializeNotification = (n) => ({
  id: n.publicId, type: n.type, ...shownText(n), link: n.link, readAt: n.readAt || null, createdAt: n.createdAt, isDemo: n.isDemo,
});

export async function listNotifications(user, { page, limit, unread }) {
  const filter = { user: user._id, ...(unread ? { readAt: null } : {}) };
  const [items, total, unreadCount] = await Promise.all([
    Notification.find(filter).sort({ createdAt: -1 }).skip((page - 1) * limit).limit(limit).lean(),
    Notification.countDocuments(filter),
    Notification.countDocuments({ user: user._id, readAt: null }),
  ]);
  return { items: items.map(serializeNotification), meta: { page, limit, total, unreadCount } };
}

export async function markRead(user, id) {
  const updated = await Notification.findOneAndUpdate(
    { publicId: id, user: user._id }, { $set: { readAt: new Date() } }, { returnDocument: 'after' },
  );
  if (!updated) throw notFound('Notification');
  return serializeNotification(updated);
}

export const markAllRead = (user) => Notification.updateMany({ user: user._id, readAt: null }, { readAt: new Date() });
