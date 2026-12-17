import { Notification, User } from '../models/index.js';
import { env } from '../config/env.js';
import { notFound } from '../utils/errors.js';
import { sendEmail } from './email.service.js';

/**
 * Creates in-app notifications and queues emails, following each person's preferences.
 * Pass `email: false` when the caller already sends its own message.
 */
export async function notify({ users, project, type, title, body, link, email = true }) {
  const people = await User.find({ _id: { $in: users }, status: 'active' });
  for (const user of people) {
    const pref = user.preferences?.notifications?.[type] || {};
    if (pref.inApp !== false) await Notification.create({ user: user._id, project: project?._id, type, title, body, link });
    if (email && pref.email !== false) {
      await sendEmail({
        to: user.email, subject: title,
        text: [`Hello ${user.name},`, '', title, ...(body ? [body] : []), '', ...(link ? [`${env.APP_URL}${link}`, ''] : []), `Change what you receive: ${env.APP_URL}/app/notifications`].join('\n'),
      });
    }
  }
}

export const serializeNotification = (n) => ({
  id: n.publicId, type: n.type, title: n.title, body: n.body, link: n.link, readAt: n.readAt || null, createdAt: n.createdAt, isDemo: n.isDemo,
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
