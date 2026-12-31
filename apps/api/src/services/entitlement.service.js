import { ApiCredential, Organization, Plan, Project, Subscription } from '../models/index.js';

/*
 * Plan entitlement versus multi-instance decisions (docs/protocol/v2/01 section 4.1, D16).
 *
 * A transaction that only reads the plan does not conflict with a plan change, so a registration
 * could commit a new instance under an entitlement that was just removed. The rare side pays to
 * close that, so registrations add no contention of their own:
 *   - a change that can remove the entitlement (an organization's plan switch, a plan's flag turned
 *     off) writes, in its transaction, the affected subscriptions and every active multi_instance
 *     key of the affected organizations;
 *   - a registration already writes its own key (the instance-limit $addToSet), so it conflicts with
 *     such a change whichever commits first, and the later one retries on fresh reads;
 *   - creating or rotating a multi_instance key writes its organization's subscription (creating it
 *     as free when missing, as organizationPlan() reads it) and the plan that subscription is on, so
 *     a key made while a switch or an edit is open cannot slip past the change's key writes;
 *   - a plan switch also writes the plan it switches to, so it conflicts with an open edit of that
 *     plan, whose list of organizations would otherwise miss the organization switching onto it;
 *   - turning the flag off on the free plan also covers organizations with no subscription, which
 *     read as free.
 * Every write is an $inc, never a no-op, so MongoDB always detects the conflict.
 */

/** Inside a transaction that changes the entitlement of `organizationIds`. */
export async function touchEntitlement(organizationIds, session) {
  if (!organizationIds.length) return;
  await Subscription.updateMany({ organization: { $in: organizationIds } }, { $inc: { entitlementChecks: 1 } }, { session });
  const projects = await Project.find({ organization: { $in: organizationIds } }).select('_id').session(session).lean();
  if (!projects.length) return;
  await ApiCredential.updateMany(
    { project: { $in: projects.map((p) => p._id) }, mode: 'multi_instance', status: 'active' },
    { $inc: { entitlementChecks: 1 } },
    { session },
  );
}

/** Inside a transaction that creates or rotates a multi_instance key of `organizationId`. */
export async function touchOrganizationEntitlement(organizationId, session) {
  const subscription = await Subscription.findOneAndUpdate(
    { organization: organizationId }, { $inc: { entitlementChecks: 1 }, $setOnInsert: { planKey: 'free' } },
    { upsert: true, returnDocument: 'after', session },
  ).lean();
  // Also the plan it is on, so an edit of that plan that is open now (and listed its organizations
  // before this one joined it, or before this subscription existed) conflicts with this decision.
  await touchPlan(subscription.planKey, session);
}

/** Inside a plan switch: conflicts with any open edit of the plan switched to. */
export const touchPlan = (planKey, session) => Plan.updateOne({ key: planKey }, { $inc: { entitlementChecks: 1 } }, { session });

/** The organizations whose entitlement a change to `planKey` affects, read inside the change's transaction. */
export async function organizationsOnPlan(planKey, session) {
  const on = (await Subscription.find({ planKey }).select('organization').session(session).lean()).map((s) => s.organization);
  if (planKey !== 'free') return on;
  // An organization with no subscription reads as free (usage.service.js organizationPlan).
  const without = await Organization.aggregate([
    { $lookup: { from: Subscription.collection.name, localField: '_id', foreignField: 'organization', as: 's' } },
    { $match: { s: { $size: 0 } } }, { $project: { _id: 1 } },
  ]).session(session);
  return [...on, ...without.map((o) => o._id)];
}
