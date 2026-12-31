/*
 * Controlled barriers for deterministic concurrency tests. Every hook is null in production and
 * the code that calls one only awaits it when a test has set it, so production behaviour is
 * unchanged. The object is sealed: a test can only set a hook that the code actually calls.
 *
 *   registrationAfterPolicyRead  inside a registration transaction, after it read the policy revision
 *   policyBeforeCommit           inside a policy change transaction, after its policy, revision and audit entry
 *   credentialAfterAudit         inside a v2 key creation, rotation or revocation transaction, after its audit entry
 *   instanceRevokeAfterAudit     inside an instance revocation transaction, after its audit entry
 *   entitlementBeforeCommit      inside a plan change transaction, after its subscription and key writes
 */
export const testHooks = Object.seal({
  registrationAfterPolicyRead: null,
  policyBeforeCommit: null,
  credentialAfterAudit: null,
  instanceRevokeAfterAudit: null,
  entitlementBeforeCommit: null,
});

export async function hook(name, context) {
  const fn = testHooks[name];
  if (fn) await fn(context);
}
