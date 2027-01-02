import * as v from '../validators/common.js';
import { reply } from '../utils/route.js';
import { env } from '../config/env.js';
import { authLimiter } from '../middleware/limits.js';
import { AuditLog, ContactMessage, EmailMessage, PlatformSetting, Subscription } from '../models/index.js';
import { projectScope } from '../services/access.service.js';
import { analytics, dashboard } from '../services/analytics.service.js';
import { auditEntry } from '../services/audit.service.js';
import { sendEmail } from '../services/email.service.js';
import * as notifications from '../services/notification.service.js';
import { getPlan, listPlans, serializePlan } from '../services/plan.service.js';
import { organizationUsage } from '../services/usage.service.js';
import { AppError, badRequest, notFound } from '../utils/errors.js';
import { requireOrganization } from './project.routes.js';
import { inTransaction } from '../config/database.js';
import { touchEntitlement, touchPlan } from '../services/entitlement.service.js';
import { hook } from '../utils/test-hooks.js';

const { z } = v;

const DAY = 86400_000;
const rangeQuery = z.object({ projectId: v.projectIdQuery, ...v.range }).transform((q) => {
  const to = q.to || new Date();
  return { ...q, to, from: q.from || new Date(to.getTime() - 29 * DAY) };
}).refine((q) => q.from <= q.to, { path: ['from'], message: 'must be before "to"' })
  .refine((q) => q.to - q.from <= 366 * DAY, { path: ['from'], message: 'The range can cover at most one year' });

/**
 * No payment provider is connected. Outside production a plan can be switched without payment,
 * to try its limits. In production the change is refused: nothing pretends to take money.
 */
const billingMode = () => (env.isProduction ? 'unavailable' : 'development');

export const accountRoutes = [
  {
    method: 'get', path: '/dashboard', auth: 'user', tag: 'Usage', summary: 'Overview figures and recent activity', query: z.object({ projectId: v.projectIdQuery }),
    handler: async ({ auth, query }) => dashboard(await projectScope(auth, query.projectId)),
  },
  {
    method: 'get', path: '/usage', auth: 'user', tag: 'Usage', summary: 'This month\'s usage against plan limits', query: z.object({ organizationId: z.string().max(64) }),
    handler: async ({ auth, query }) => {
      const { organization } = await requireOrganization(auth, query.organizationId);
      const { plan, ...usage } = await organizationUsage(organization);
      return { ...usage, request: { perMinute: env.RATE_LIMIT_KEY_PER_MIN, maxEventBytes: env.MAX_EVENT_BYTES, maxBatch: 500 }, plan: serializePlan(plan), month: new Date().toISOString().slice(0, 7) };
    },
  },
  {
    method: 'get', path: '/usage/analytics', auth: 'user', tag: 'Usage', summary: 'Activity over time', query: rangeQuery,
    handler: async ({ auth, query }) => analytics(await projectScope(auth, query.projectId), query),
  },

  {
    method: 'get', path: '/notifications', auth: 'user', tag: 'Notifications', summary: 'Your notifications', query: z.object({ ...v.paging, unread: v.flag.optional() }),
    handler: async ({ auth, query }) => {
      const { items, meta } = await notifications.listNotifications(auth.user, query);
      return reply(items, meta);
    },
  },
  { method: 'post', path: '/notifications/read-all', auth: 'user', tag: 'Notifications', summary: 'Mark every notification as read', handler: async ({ auth }) => { await notifications.markAllRead(auth.user); } },
  { method: 'post', path: '/notifications/:id/read', auth: 'user', tag: 'Notifications', summary: 'Mark one notification as read', params: v.idParam, handler: ({ auth, params }) => notifications.markRead(auth.user, params.id) },

  { method: 'get', path: '/plans', auth: 'public', tag: 'Billing', summary: 'Available plans', handler: async () => (await listPlans({ isPublic: true })).map(serializePlan) },
  {
    method: 'get', path: '/billing', auth: 'user', tag: 'Billing', summary: 'Subscription of an organization', query: z.object({ organizationId: z.string().max(64) }),
    handler: async ({ auth, query }) => {
      const { organization, role } = await requireOrganization(auth, query.organizationId);
      const subscription = await Subscription.findOne({ organization: organization._id }).lean();
      return { planKey: subscription?.planKey || 'free', status: subscription?.status || 'active', provider: subscription?.provider || 'none', mode: billingMode(), canManage: role === 'owner', changedAt: subscription?.changedAt || null };
    },
  },
  {
    method: 'post', path: '/billing/plan', auth: 'user', tag: 'Billing', summary: 'Switch plan (development mode only)', body: z.object({ organizationId: z.string().max(64), planKey: z.string().max(40) }),
    description: 'No payment provider is connected. In production this returns 501 and changes nothing. Switching to the plan the organization already has changes nothing and records nothing.',
    handler: async ({ auth, body, req }) => {
      const { organization } = await requireOrganization(auth, body.organizationId, { ownerOnly: true });
      if (billingMode() !== 'development') throw new AppError(501, 'BILLING_NOT_CONFIGURED', 'Online payments are not available yet. Contact us to change your plan');
      const plan = await getPlan(body.planKey);
      if (plan.key !== body.planKey) throw notFound('Plan');
      const { projects } = await organizationUsage(organization);
      if (plan.limits.projects !== null && projects > plan.limits.projects) throw badRequest('TOO_MANY_PROJECTS', `The ${plan.name} plan allows ${plan.limits.projects}, and you have ${projects} projects. Delete some first`);
      // The switch, its entitlement writes and its audit entry commit together (entitlement.service.js):
      // a retried transaction writes them again from fresh reads, and an unconfirmed commit is never
      // run twice, so the entry exists exactly when the switch does. Switching to the plan already held
      // changes nothing and records nothing, so a client repeating the request adds no second entry.
      await inTransaction(async (session) => {
        const current = await Subscription.findOne({ organization: organization._id }).session(session).lean();
        const from = current?.planKey || 'free';
        if (current && from === plan.key) return;
        await Subscription.updateOne({ organization: organization._id }, { planKey: plan.key, provider: 'none', changedAt: new Date() }, { upsert: true, session });
        await touchPlan(plan.key, session);
        await touchEntitlement([organization._id], session);
        await AuditLog.create([auditEntry({ action: 'billing.plan_changed', auth, organization: organization._id, target: plan.key, details: { from }, req })], { session });
        await hook('entitlementBeforeCommit', { organizationId: organization._id, planKey: plan.key });
      });
      return { planKey: plan.key, charged: false };
    },
  },

  {
    method: 'get', path: '/site', auth: 'public', tag: 'Site', summary: 'Public site settings',
    handler: async () => {
      const s = await PlatformSetting.findById('platform').lean();
      return { registrationOpen: s?.registrationOpen ?? true, announcement: s?.announcement || '', supportEmail: s?.supportEmail || '', devOutbox: env.devOutbox };
    },
  },
  {
    method: 'post', path: '/contact', auth: 'public', tag: 'Site', status: 201, limiter: authLimiter, summary: 'Send a message to the UNDO team',
    body: z.object({ name: v.personName, email: v.email, topic: z.enum(['sales', 'support', 'security', 'other']), message: v.trimmed(5000) }),
    handler: async ({ body }) => {
      await ContactMessage.create(body);
      const settings = await PlatformSetting.findById('platform').lean();
      if (settings?.supportEmail) await sendEmail({ to: settings.supportEmail, subject: `Contact form: ${body.topic}`, text: `${body.name} <${body.email}>\n\n${body.message}` });
      return { stored: true };
    },
  },

  ...(env.devOutbox ? [{
    method: 'get', path: '/dev/outbox', auth: 'public', tag: 'Development', summary: 'Unsent emails (development only)', query: z.object({ to: z.string().max(254).optional() }),
    handler: async ({ query }) => (await EmailMessage.find(query.to ? { to: query.to.toLowerCase() } : {}).sort({ createdAt: -1 }).limit(50).lean())
      .map((m) => ({ id: String(m._id), to: m.to, subject: m.subject, text: m.text, status: m.status, createdAt: m.createdAt })),
  }] : []),
];
