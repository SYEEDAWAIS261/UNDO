import { Plan } from '../models/index.js';

/*
 * Starting values only. They are inserted when a plan does not exist yet and are never applied
 * again, so prices and limits changed in the admin console are kept.
 */
export const STARTING_PLANS = [
  {
    key: 'free', name: 'Free', sortOrder: 1, description: 'For trying UNDO on one project.', price: { amount: 0 },
    limits: { projects: 1, monthlyEvents: 10_000, retentionDays: 14, membersPerProject: 2, detectionRules: 2 },
    capabilities: { bulkRecovery: false, activityExport: false, twoPersonApproval: false, multiInstanceCredentials: false },
    features: ['Field-level and full-record recovery', 'Restore previews and conflict checks', 'Documentation'],
  },
  {
    key: 'pro', name: 'Pro', sortOrder: 2, description: 'For developers running several production apps.', price: { amount: 29 },
    limits: { projects: 10, monthlyEvents: 250_000, retentionDays: 90, membersPerProject: 5, detectionRules: 10 },
    capabilities: { bulkRecovery: true, activityExport: true, twoPersonApproval: false, multiInstanceCredentials: false },
    features: ['Everything in Free', 'Bulk recovery from incidents', 'Activity export'],
  },
  {
    key: 'business', name: 'Business', sortOrder: 3, description: 'For teams that share responsibility for data.', price: { amount: 99 },
    limits: { projects: 50, monthlyEvents: 2_000_000, retentionDays: 365, membersPerProject: 50, detectionRules: 50 },
    capabilities: { bulkRecovery: true, activityExport: true, twoPersonApproval: true, multiInstanceCredentials: true },
    features: ['Everything in Pro', 'Two-person approval for restores', 'Priority support'],
  },
  {
    key: 'enterprise', name: 'Enterprise', sortOrder: 4, description: 'For custom retention and volume.', price: { amount: null },
    limits: { projects: null, monthlyEvents: null, retentionDays: null, membersPerProject: null, detectionRules: null },
    capabilities: { bulkRecovery: true, activityExport: true, twoPersonApproval: true, multiInstanceCredentials: true },
    features: ['Everything in Business', 'Custom retention and limits', 'Help with integrations', 'Dedicated support'],
  },
];

/** Capabilities added after the first release. Existing plans get their starting value once. */
const ADDED_CAPABILITIES = ['multiInstanceCredentials'];

export async function ensurePlans() {
  for (const plan of STARTING_PLANS) {
    await Plan.updateOne({ key: plan.key }, { $setOnInsert: plan }, { upsert: true });
    // Only where the plan has no value at all: a value an administrator saved, true or false, stays.
    for (const name of ADDED_CAPABILITIES) {
      const path = `capabilities.${name}`;
      await Plan.collection.updateOne({ key: plan.key, [path]: { $exists: false } }, { $set: { [path]: plan.capabilities[name] } });
    }
  }
}

export const listPlans = (filter = {}) => Plan.find(filter).sort({ sortOrder: 1 }).lean();
export const getPlan = async (key, session = null) => (await Plan.findOne({ key }).session(session).lean()) || STARTING_PLANS[0];

export const serializePlan = (p) => ({
  key: p.key, name: p.name, description: p.description, price: p.price, limits: p.limits, capabilities: p.capabilities, features: p.features, isPublic: p.isPublic, sortOrder: p.sortOrder,
});
