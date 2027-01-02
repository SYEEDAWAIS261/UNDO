import os from 'node:os';
import mongoose from 'mongoose';
import * as v from '../validators/common.js';
import { reply } from '../utils/route.js';
import { env } from '../config/env.js';
import { hasTransactions, inTransaction } from '../config/database.js';
import { organizationsOnPlan, touchEntitlement } from '../services/entitlement.service.js';
import { hook } from '../utils/test-hooks.js';
import {
  AuditLog, ContactMessage, EmailMessage, Event, Incident, Job, Organization, Plan, PlatformSetting, Project, RecoveryRequest, Subscription, UsageRecord, User, WorkerHeartbeat,
} from '../models/index.js';
import { audit, auditEntry } from '../services/audit.service.js';
import { connectionStatus } from '../services/connection.service.js';
import { listPlans, serializePlan } from '../services/plan.service.js';
import { revokeSessions } from '../services/session.service.js';
import { assertPassword } from '../services/auth.service.js';
import * as twoFactor from '../services/two-factor.service.js';
import { authLimiter } from '../middleware/limits.js';
import { WORKER_STALE_MS } from '../jobs/queue.js';
import { shownJobError } from '../utils/safe-error.js';
import { badRequest, conflict, notFound } from '../utils/errors.js';

/*
 * Platform administration. Every response here is limited to metadata: no route returns event
 * payloads, record identifiers or restore values, and project access rules do not change for
 * administrators. Each request is written to the audit log before it runs.
 */

const { z } = v;
const tag = 'Platform administration';
const escapeRegex = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
const search = z.object({ ...v.paging, q: z.string().trim().max(100).optional() });
const page = (cursor, { page: p, limit }) => cursor.skip((p - 1) * limit).limit(limit);
const limitValue = z.number().int().min(0).nullable();

/** Names of the plan settings that differ between two stored plans: `limits.projects`, `price`, ... */
function changedPlanSettings(before, after) {
  const names = [];
  const same = (a, b) => JSON.stringify(a ?? null) === JSON.stringify(b ?? null);
  for (const key of ['name', 'description', 'isPublic', 'sortOrder', 'features']) if (!same(before?.[key], after[key])) names.push(key);
  if (!same(before?.price?.amount, after.price?.amount) || !same(before?.price?.currency, after.price?.currency)) names.push('price');
  for (const group of ['limits', 'capabilities']) {
    const keys = new Set([...Object.keys(before?.[group] || {}), ...Object.keys(after[group] || {})]);
    for (const key of [...keys].sort()) if (!same(before?.[group]?.[key], after[group]?.[key])) names.push(`${group}.${key}`);
  }
  return names;
}

const route = (definition) => ({
  auth: 'admin', tag, ...definition,
  handler: async (ctx) => {
    await audit({ category: 'admin', action: `admin ${definition.method.toUpperCase()} ${definition.path}`, auth: ctx.auth, target: ctx.params?.id, details: definition.method === 'get' ? undefined : { fields: Object.keys(ctx.body || {}) }, req: ctx.req });
    return definition.handler(ctx);
  },
});

export const adminRoutes = [
  {
    method: 'get', path: '/admin/overview', summary: 'Platform totals',
    handler: async () => {
      const since = new Date(Date.now() - 13 * 86400_000).toISOString().slice(0, 10);
      const [users, organizations, projects, events, recoveries, incidents, pendingEvents, daily, plans] = await Promise.all([
        User.countDocuments({ status: 'active' }), Organization.countDocuments({ deletedAt: null }), Project.countDocuments({ deletedAt: null }),
        Event.estimatedDocumentCount(), RecoveryRequest.estimatedDocumentCount(), Incident.countDocuments({ status: { $in: ['open', 'acknowledged', 'investigating'] } }),
        Event.countDocuments({ status: 'PENDING', createdAt: { $lt: new Date(Date.now() - 10 * 60_000) } }),
        UsageRecord.aggregate([{ $match: { day: { $gte: since } } }, { $group: { _id: '$day', events: { $sum: '$events' }, apiRequests: { $sum: '$apiRequests' } } }, { $sort: { _id: 1 } }]),
        Subscription.aggregate([{ $group: { _id: '$planKey', count: { $sum: 1 } } }]),
      ]);
      const byDay = new Map(daily.map((d) => [d._id, d]));
      return {
        totals: { users, organizations, projects, events, recoveries, activeIncidents: incidents, unconfirmedEvents: pendingEvents },
        daily: Array.from({ length: 14 }, (_, i) => {
          const day = new Date(Date.now() - (13 - i) * 86400_000).toISOString().slice(0, 10);
          return { day, events: byDay.get(day)?.events || 0, apiRequests: byDay.get(day)?.apiRequests || 0 };
        }),
        subscriptions: plans.map((p) => ({ planKey: p._id, count: p.count })),
      };
    },
  },
  {
    method: 'get', path: '/admin/health', summary: 'System health',
    handler: async () => {
      const started = performance.now();
      await mongoose.connection.db.admin().ping();
      const databaseLatencyMs = Math.round((performance.now() - started) * 10) / 10;
      const [jobs, oldest, failedEmails, workers, deadLastDay, heldEmails] = await Promise.all([
        Job.aggregate([{ $group: { _id: '$status', count: { $sum: 1 } } }]),
        Job.findOne({ status: 'queued', runAt: { $lte: new Date() } }).sort({ runAt: 1 }).lean(),
        EmailMessage.countDocuments({ status: 'FAILED' }),
        WorkerHeartbeat.find().sort({ seenAt: -1 }).limit(50).lean(),
        Job.aggregate([{ $match: { status: 'dead', finishedAt: { $gte: new Date(Date.now() - 86400_000) } } }, { $group: { _id: '$type', count: { $sum: 1 } } }]),
        EmailMessage.countDocuments({ status: 'HELD' }),
      ]);
      const seconds = (date) => Math.round((Date.now() - date.getTime()) / 1000);
      return {
        databaseLatencyMs, transactions: hasTransactions(), uptimeSeconds: Math.round(process.uptime()), nodeVersion: process.version,
        memoryMb: Math.round(process.memoryUsage().rss / 1048576), loadAverage: os.loadavg()[0],
        jobs: { queued: 0, running: 0, succeeded: 0, dead: 0, ...Object.fromEntries(jobs.map((j) => [j._id, j.count])) },
        // Jobs that gave up in the last 24 hours, by type: anything here needs a look (and an alert).
        deadLastDay: Object.fromEntries(deadLastDay.map((j) => [j._id, j.count])),
        oldestWaitingJobSeconds: oldest ? Math.round((Date.now() - oldest.runAt.getTime()) / 1000) : 0,
        // Workers that reported in the last day. One silent for more than 90 seconds is down.
        workers: workers.map((w) => ({ host: w.host, lastSeenSeconds: seconds(w.seenAt), jobsRunning: w.jobsRunning, up: Date.now() - w.seenAt.getTime() <= WORKER_STALE_MS })),
        workerLastSeenSeconds: workers.length ? seconds(workers[0].seenAt) : null,
        email: { configured: env.emailConfigured, disabled: env.EMAIL_DISABLED, failed: failedEmails, held: heldEmails }, payments: 'not configured', environment: env.NODE_ENV,
      };
    },
  },
  {
    method: 'get', path: '/admin/users', summary: 'Users', query: search,
    description: 'Each user has `twoFactorEnabled`: whether their account is marked as using two-factor authentication.',
    handler: async ({ query }) => {
      const match = query.q && new RegExp(escapeRegex(query.q), 'i');
      const filter = { status: { $ne: 'deleted' }, ...(match ? { $or: [{ name: match }, { email: match }] } : {}) };
      const [rows, total] = await Promise.all([page(User.find(filter).sort({ createdAt: -1 }), query).lean(), User.countDocuments(filter)]);
      return reply(rows.map((u) => ({ id: u.publicId, name: u.name, email: u.email, status: u.status, platformRole: u.platformRole, emailVerified: Boolean(u.emailVerifiedAt), twoFactorEnabled: Boolean(u.twoFactorEnabledAt), lastLoginAt: u.lastLoginAt || null, createdAt: u.createdAt, isDemo: u.isDemo })), { ...query, total });
    },
  },
  {
    method: 'patch', path: '/admin/users/:id', summary: 'Suspend, reactivate or change the platform role of a user', params: v.idParam,
    body: z.object({ status: z.enum(['active', 'suspended']).optional(), platformRole: z.enum(['user', 'admin']).optional() }),
    handler: async ({ auth, params, body }) => {
      if (params.id === auth.user.publicId) throw badRequest('OWN_ACCOUNT', 'You cannot change your own status or platform role');
      const user = await User.findOneAndUpdate({ publicId: params.id, status: { $ne: 'deleted' } }, { $set: body }, { returnDocument: 'after' });
      if (!user) throw notFound('User');
      if (body.status === 'suspended') await revokeSessions(user._id);
      return { id: user.publicId, status: user.status, platformRole: user.platformRole };
    },
  },
  {
    method: 'post', path: '/admin/users/:id/two-factor/reset', summary: 'Reset the two-factor authentication of a user', params: v.idParam, limiter: authLimiter,
    description: 'For someone who lost both their authenticator app and their recovery codes. Needs your password, and your own authenticator code when you use two-factor authentication. Every session of the user ends, and the user is told by email. Recovery codes are not accepted for this. Your own two-factor authentication cannot be reset here (`400 OWN_ACCOUNT`): use `npm run admin:reset-2fa` on the server. Answers `{ id, twoFactorEnabled: false, sessionsEnded, repaired }`; `409 TWO_FACTOR_NOT_ENABLED` when it is already off, `400 TWO_FACTOR_CODE_REQUIRED` when your code is missing.',
    body: z.object({ password: z.string().min(1, 'is required').max(200), code: z.string().max(20).optional() }),
    handler: async ({ auth, params, body, req }) => {
      if (params.id === auth.user.publicId) throw badRequest('OWN_ACCOUNT', 'You cannot reset your own two-factor authentication here. Use the command line on the server');
      const target = await User.findOne({ publicId: params.id, status: { $ne: 'deleted' } });
      if (!target) throw notFound('User');
      // Refused before anything is checked or used up, when there is nothing to reset.
      if ((await twoFactor.resetPreview(target)).state === 'off') throw conflict('TWO_FACTOR_NOT_ENABLED', 'Two-factor authentication is not on for this user');
      // The administrator proves who they are: password, and their own authenticator code if they use it.
      await assertPassword(auth.user._id, body.password);
      if (await twoFactor.requireState(auth.user)) {
        if (!body.code) throw badRequest('TWO_FACTOR_CODE_REQUIRED', 'Enter the code from your authenticator app');
        await twoFactor.verifySecondFactor(auth.user, { code: body.code }, { allowRecoveryCode: false });
      }
      const result = await twoFactor.resetTwoFactor({ target, actor: { user: auth.user._id, label: auth.user.email }, req });
      return { id: target.publicId, twoFactorEnabled: false, sessionsEnded: result.sessionsEnded, repaired: result.repaired };
    },
  },
  {
    method: 'get', path: '/admin/projects', summary: 'Projects (metadata only)', query: search,
    handler: async ({ query }) => {
      const filter = { deletedAt: null, ...(query.q ? { $or: [{ name: new RegExp(escapeRegex(query.q), 'i') }, { publicId: query.q }] } : {}) };
      const [rows, total] = await Promise.all([page(Project.find(filter).sort({ createdAt: -1 }), query).populate('organization'), Project.countDocuments(filter)]);
      const counts = await Event.aggregate([{ $match: { project: { $in: rows.map((p) => p._id) } } }, { $group: { _id: '$project', events: { $sum: 1 }, bytes: { $sum: '$sizeBytes' } } }]);
      const byProject = new Map(counts.map((c) => [String(c._id), c]));
      return reply(rows.map((p) => ({
        id: p.publicId, name: p.name, organization: p.organization?.name, environment: p.environment, status: p.status, connectionStatus: connectionStatus(p),
        events: byProject.get(String(p._id))?.events || 0, storageBytes: byProject.get(String(p._id))?.bytes || 0, createdAt: p.createdAt, isDemo: p.isDemo,
      })), { ...query, total });
    },
  },
  {
    method: 'patch', path: '/admin/projects/:id', summary: 'Suspend or reactivate a project', params: v.idParam, body: z.object({ status: z.enum(['active', 'suspended']) }),
    handler: async ({ params, body }) => {
      const project = await Project.findOneAndUpdate({ publicId: params.id, deletedAt: null }, { status: body.status }, { returnDocument: 'after' });
      if (!project) throw notFound('Project');
      return { id: project.publicId, status: project.status };
    },
  },
  {
    method: 'get', path: '/admin/jobs', summary: 'Background jobs', query: z.object({ ...v.paging, status: z.enum(['queued', 'running', 'succeeded', 'dead']).default('dead') }),
    handler: async ({ query }) => {
      const filter = { status: query.status };
      const [rows, total] = await Promise.all([page(Job.find(filter).sort({ updatedAt: -1 }), query).lean(), Job.countDocuments(filter)]);
      return reply(rows.map((j) => ({ id: String(j._id), type: j.type, status: j.status, attempts: j.attempts, maxAttempts: j.maxAttempts, lastError: shownJobError(j.lastError), runAt: j.runAt, createdAt: j.createdAt })), { ...query, total });
    },
  },
  {
    method: 'post', path: '/admin/jobs/:id/retry', summary: 'Run a failed job again', params: z.object({ id: z.string().regex(/^[0-9a-f]{24}$/) }),
    handler: async ({ params }) => {
      const result = await Job.updateOne({ _id: params.id, status: 'dead' }, { $set: { status: 'queued', attempts: 0, runAt: new Date() }, $unset: { finishedAt: '' } });
      if (!result.matchedCount) throw conflict('NOT_FAILED', 'Only failed jobs can be run again');
    },
  },
  { method: 'get', path: '/admin/plans', summary: 'All plans', handler: async () => (await listPlans()).map(serializePlan) },
  {
    method: 'put', path: '/admin/plans/:id', summary: 'Change a plan', params: v.idParam,
    body: z.object({
      name: v.trimmed(60), description: z.string().max(300), price: z.object({ amount: z.number().min(0).nullable(), currency: z.string().length(3).toUpperCase() }),
      limits: z.object({ projects: limitValue, monthlyEvents: limitValue, retentionDays: limitValue, membersPerProject: limitValue, detectionRules: limitValue }),
      capabilities: z.object({ bulkRecovery: z.boolean(), activityExport: z.boolean(), twoPersonApproval: z.boolean(), multiInstanceCredentials: z.boolean().optional() }),
      features: z.array(v.trimmed(120)).max(20), isPublic: z.boolean(),
    }),
    handler: async ({ auth, params, body, req }) => {
      // Capabilities are set one by one, so a client that does not send a newer flag leaves it as it is.
      const { capabilities, ...rest } = body;
      const flags = Object.fromEntries(Object.entries(capabilities).filter(([, on]) => on !== undefined).map(([k, on]) => [`capabilities.${k}`, on]));
      // Turning the multi-instance flag from on to off also writes the entitlement of every
      // organization on the plan, in the same transaction (entitlement.service.js). Any other save
      // writes only the plan, which still conflicts with a switch onto it.
      const plan = await inTransaction(async (session) => {
        const before = await Plan.findOne({ key: params.id }).session(session).lean();
        const updated = await Plan.findOneAndUpdate({ key: params.id }, { $set: { ...rest, ...flags, price: { ...body.price, interval: 'month' } } }, { returnDocument: 'after', session }).lean();
        if (updated && before?.capabilities?.multiInstanceCredentials === true && updated.capabilities.multiInstanceCredentials !== true) {
          await touchEntitlement(await organizationsOnPlan(params.id, session), session);
          await hook('entitlementBeforeCommit', { planKey: params.id });
        }
        // What changed, by setting name, in this transaction: it is recorded exactly when the change
        // is. A save that changes nothing records nothing, so repeating a request adds no entry.
        const changed = updated ? changedPlanSettings(before, updated) : [];
        if (changed.length) {
          await AuditLog.create([auditEntry({ category: 'admin', action: 'admin.plan_changed', auth, target: params.id, details: { changed }, req })], { session });
        }
        return updated;
      });
      if (!plan) throw notFound('Plan');
      return serializePlan(plan);
    },
  },
  {
    method: 'get', path: '/admin/settings', summary: 'Platform settings',
    handler: async () => {
      const s = await PlatformSetting.findById('platform').lean();
      return { registrationOpen: s?.registrationOpen ?? true, announcement: s?.announcement || '', supportEmail: s?.supportEmail || '' };
    },
  },
  {
    method: 'put', path: '/admin/settings', summary: 'Change platform settings',
    body: z.object({ registrationOpen: z.boolean(), announcement: z.string().trim().max(300), supportEmail: z.literal('').or(v.email) }),
    handler: async ({ body }) => { await PlatformSetting.updateOne({ _id: 'platform' }, { $set: body }, { upsert: true }); return body; },
  },
  {
    method: 'get', path: '/admin/audit', summary: 'Security events and administrator activity', query: z.object({ ...v.paging, category: z.enum(['security', 'admin']).default('security') }),
    handler: async ({ query }) => {
      const filter = { category: query.category };
      const [rows, total] = await Promise.all([page(AuditLog.find(filter).sort({ createdAt: -1 }), query).lean(), AuditLog.countDocuments(filter)]);
      return reply(rows.map((r) => ({ id: String(r._id), action: r.action, actor: r.actor?.label || (r.actor?.credential ? 'API key' : null), target: r.target || null, ip: r.ip || null, createdAt: r.createdAt })), { ...query, total });
    },
  },
  {
    method: 'get', path: '/admin/messages', summary: 'Contact form messages', query: z.object(v.paging),
    handler: async ({ query }) => {
      const [rows, total] = await Promise.all([page(ContactMessage.find().sort({ createdAt: -1 }), query).lean(), ContactMessage.estimatedDocumentCount()]);
      return reply(rows.map((m) => ({ id: String(m._id), name: m.name, email: m.email, topic: m.topic, message: m.message, handledAt: m.handledAt || null, createdAt: m.createdAt })), { ...query, total });
    },
  },
  {
    method: 'post', path: '/admin/messages/:id/handled', summary: 'Mark a contact message as handled', params: z.object({ id: z.string().regex(/^[0-9a-f]{24}$/) }),
    handler: async ({ params }) => { if (!(await ContactMessage.updateOne({ _id: params.id }, { handledAt: new Date() })).matchedCount) throw notFound('Message'); },
  },
].map(route);
