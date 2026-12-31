# 05. Restore groups

Status: proposed (M0). Implemented by M4.

**[v1]** `batchId` groups approvals only; each request runs on its own. Unchanged for the legacy
instance.

**[v2]** Every restore is a group. A single restore is a one-step group. Schema:
[`schemas/restore-group.schema.json`](schemas/restore-group.schema.json).

## 1. Structure and approval

- A group is a directed acyclic graph of at most 500 steps. Each step is one instruction for one
  instance. A cycle is refused at creation with `422 GROUP_CYCLE`.
- The approval covers the **group digest**: the digest of the ordered step list
  (`step`, `instanceId`, sorted `dependsOn`, `instructionDigest`) and the failure policy
  ([07 §5](07-auth-signatures-canonical-json-errors.md#5-digests)). Any change invalidates the
  approval. The v1 approval and step-up rules apply unchanged.
- Each step's level and retry fence are fixed at approval. Steps bind to their resource's
  `grantDigest` ([04 §10](04-restore-levels-instructions-verification.md#10-policy-and-manifest-changes-during-a-restore)).
- Legacy (v1) steps cannot join: `422 LEGACY_NOT_GROUPABLE`.

## 2. Running

- A step is leased only after every step in its `dependsOn` is `verified`.
- If a dependency ends in `conflict`, `failed`, `unsupported` or `outcome_unknown`, its dependents
  become `skipped_dependency` with `blockedBy`. A dependency that is `unresolved` keeps its
  dependents waiting.
- **Failure policy.** `stop_on_failure` (default): no new leases after the first step that ends
  without being verified. `continue_independent`: steps that do not depend on it keep running.
- Step states are those of [04 §9](04-restore-levels-instructions-verification.md#9-step-state-machine),
  plus `skipped_dependency`, `cancelled`, `blocked_by_policy` and `blocked_by_grant`.

## 3. Outcomes

| Group status | Meaning |
|---|---|
| `draft` | being assembled; not yet submitted |
| `pending_approval` | submitted; the group digest is fixed and waits for approval under the v1 approval rules |
| `approved` | approved; no step leased yet |
| `executing` | at least one step leased; at least one step not yet terminal |
| `completed` | every step `verified` |
| `completed_unverified` | every step `verified` or connector-reported applied, and at least one connector-reported applied |
| `partially_completed` | at least one step `verified` or connector-reported applied, and at least one that is neither |
| `failed` | no step `verified` or connector-reported applied |
| `cancelled` | cancelled before any step was leased |
| `expired` | the group deadline passed while a step was not yet terminal. Historical: it stays the group status permanently (section 3.2). |

### 3.1 Aggregation rules

Each step keeps its own status and code; the group status is derived from them and never replaces
them. A step is **terminal** when its status is `verified`, `conflict`, `failed`, `unsupported`,
`outcome_unknown`, `skipped_dependency` or `cancelled`. A step is **connector-reported applied**
when it ended `outcome_unknown` with code `REPORTED_NOT_VERIFIED`: the connector reported the write
but no authoritative evidence proved it (D29). Every other non-terminal status (`queued`,
`leased_write`, `verifying`, `unresolved`, `leased_verify`, `retry_ready`, `blocked_by_policy`,
`blocked_by_grant`) is **open**.

After approval, the first rule that matches decides:

1. a person cancelled the group before any step was leased: `cancelled` (every step `cancelled`);
2. at least one step is open and the group deadline has not passed: `executing`;
3. at least one step is open and the group deadline has passed: `expired`;
4. every step is `verified`: `completed`;
5. every step is `verified` or connector-reported applied: `completed_unverified`;
6. at least one step is `verified` or connector-reported applied: `partially_completed`;
7. otherwise: `failed`.

A person who cancels a running group cancels its queued steps; leased steps finish, and the group
is then aggregated by rules 2 to 7.

Connector-reported application is never shown as verified success. The group carries a `summary`
with the count of steps per outcome (`verified`, `reportedNotVerified`, `conflict`, `failed`
including `unsupported`, other `outcomeUnknown`, `skipped`, `cancelled`, `open`), so a
`partially_completed` group shows how many of its steps were verified and how many only reported.

### 3.2 Expiry and resolution (D34)

`expired` records that the group deadline passed while a step was still open. It is never replaced:
the open steps go on reconciling, end `verified`, `conflict`, `failed` or `outcome_unknown`, and are
never written again without proof (R8), but the group status stays `expired`. `summary` always
reflects the steps' current outcomes, verified and connector-reported counted separately.

For dashboards the group also carries a `resolution`, kept apart from the status:

- `resolution.state`: `open` while any step is open, `settled` once every step is terminal;
- `resolution.outcome`: set when settled, by rules 4 to 7 applied to the final step statuses
  (`completed`, `completed_unverified`, `partially_completed` or `failed`), or `cancelled` for rule 1;
- `resolution.settledAt`: when the last step became terminal.

For a group that did not expire, a settled `resolution.outcome` equals its status. For an expired
group the dashboard shows both, for example "expired at the deadline; settled later as
partially completed", with the summary counts.

**No automatic rollback or compensation.** Atomicity across steps cannot be assumed, and v2.0 does
not propose compensation groups (deferred, DF1). To undo a partial outcome a person starts a new
restore, with a new plan and a new approval.

## 4. Cross-instance groups

Steps may belong to different instances only when project policy `groups.allowCrossInstance` is on
(default off, D15).

- A claim carries `x-undo-instance: cin_…` and returns only steps of that instance. A
  `single_instance` key claims only for its own instance; a `multi_instance` key for instances in
  its set ([01 §4](01-identity-registration-credentials.md#4-credentials)).
- Leases, attempts and key rotation are separate per instance. Instance ids are part of the group
  digest.
- If one instance is offline, its steps stay leased until expiry and then become `unresolved`;
  their dependents wait. Under `continue_independent`, independent steps on other instances carry
  on.
- Each step's fence is evaluated on its own. A fence on one instance gives no guarantee for a step
  on another.

Example with a single-instance partial outcome and a cross-instance outage:
[`group-partial.json`](examples/group-partial.json).
