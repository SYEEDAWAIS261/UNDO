import { Project, ProjectMember, Subscription, UsageRecord } from '../models/index.js';
import { AppError } from '../utils/errors.js';
import { enqueue } from '../jobs/queue.js';
import { BOOKKEEPING_WRITE } from '../config/database.js';
import { getPlan } from './plan.service.js';

const dayKey = (date = new Date()) => date.toISOString().slice(0, 10);
const monthStart = () => `${dayKey().slice(0, 7)}-01`;

const increment = (project, inc, options = {}) => UsageRecord.updateOne(
  { project: project._id, day: dayKey() },
  { $inc: inc, $setOnInsert: { organization: project.organization } },
  { upsert: true, ...options },
);

// A count shown in the dashboard, not used for limits: bookkeeping (see config/database.js). Event
// counts below stay majority writes, since monthly limits are checked against them.
export const recordApiRequest = (project) => increment(project, { apiRequests: 1 }, { writeConcern: BOOKKEEPING_WRITE });

export async function recordEvents(project, events, bytes) {
  if (!events) return;
  await increment(project, { events, bytes });
  await enqueue('usage.check', { organization: String(project.organization) }, {
    dedupeKey: `usage:${project.organization}`, releaseKeyOnStart: true, delayMs: 2000,
  });
}

/** `session` reads the plan inside a transaction's snapshot (optional). */
export async function organizationPlan(organizationId, session = null) {
  const subscription = await Subscription.findOne({ organization: organizationId }).session(session).lean();
  return getPlan(subscription?.planKey || 'free', session);
}

export async function monthlyEvents(organizationId) {
  const [row] = await UsageRecord.aggregate([
    { $match: { organization: organizationId, day: { $gte: monthStart() } } },
    { $group: { _id: null, events: { $sum: '$events' }, apiRequests: { $sum: '$apiRequests' } } },
  ]);
  return { events: row?.events || 0, apiRequests: row?.apiRequests || 0 };
}

/** Rejects a capture that would go over the plan's monthly allowance. */
export async function assertEventQuota(project, count) {
  const plan = await organizationPlan(project.organization);
  const limit = plan.limits.monthlyEvents;
  if (limit === null) return;
  const { events } = await monthlyEvents(project.organization);
  if (events + count > limit) {
    throw new AppError(402, 'USAGE_LIMIT_EXCEEDED', `The ${plan.name} plan includes ${limit.toLocaleString('en-US')} events per month, and that allowance is used up`, { used: events, limit });
  }
}

/** Throws when an organization already has as many of something as its plan allows. */
export async function assertPlanLimit(organizationId, key, current, label) {
  const plan = await organizationPlan(organizationId);
  const limit = plan.limits[key];
  if (limit !== null && current >= limit) {
    throw new AppError(402, 'PLAN_LIMIT_REACHED', `The ${plan.name} plan allows ${limit} ${label}. Change your plan to add more`, { limit, current });
  }
}

export async function assertPlanFeature(organizationId, key, label, { session = null } = {}) {
  const plan = await organizationPlan(organizationId, session);
  if (!plan.capabilities?.[key]) {
    throw new AppError(402, 'PLAN_FEATURE_REQUIRED', `${label} is not part of the ${plan.name} plan`, { feature: key });
  }
}

/** What the billing page shows for one organization. */
export async function organizationUsage(organization) {
  const projects = await Project.find({ organization: organization._id, deletedAt: null }).distinct('_id');
  const [plan, month, members] = await Promise.all([
    organizationPlan(organization._id),
    monthlyEvents(organization._id),
    ProjectMember.countDocuments({ project: { $in: projects } }),
  ]);
  return { plan, projects: projects.length, members, monthlyEvents: month.events, monthlyApiRequests: month.apiRequests };
}
