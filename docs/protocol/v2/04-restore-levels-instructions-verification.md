# 04. Restore levels, instructions and verification

Status: proposed (M0). Implemented by M4. Rules R1–R12 in this chapter are normative for every
other file; where another file seems to disagree, this chapter wins.

## 1. Restore levels

A restore level describes **conflict detection at write time**. It never implies that a retry is
safe (R1).

| Level | Contract the connector MUST meet | Shown to the approver as |
|---|---|---|
| `atomic_cas` | writes only if every `expected` value (or the precondition version) still holds, in one atomic store operation | "Checked and atomic (declared)" until conformance-tested, then "Checked and atomic" |
| `checked_write` | reads the precondition, compares it with `expected`, writes, then reads the result. Reports both reads and the record version where one exists. There is a race window between the read and the write. | "Checked, not atomic" |
| `recreate_supported` | inserts the record under its original identity only if it is absent | as above, for recreate |
| `unsupported` | nothing | restore disabled; refused before approval with `422 RESTORE_UNSUPPORTED` |
| `legacy_unverified` | assigned by the server to v1 connections only (section 2); cannot be declared | "v1 connection: values are checked after the restore; UNDO cannot confirm the live value was checked before writing" |

Policy ranking for minimums and maximums: `unsupported` < `legacy_unverified` < `checked_write` <
`atomic_cas`. Until it is conformance-tested, `atomic_cas` ranks as `checked_write` for policy
minimums (D14).

`checked_write` race: when the resource's version is a `store_counter` and the post-read version is
not the pre-read version + 1, or (for any version kind) untouched fields changed, the step is
verified with the notice `CONCURRENT_CHANGE_SUSPECTED`.
Policy `restore.allowCheckedWrite: false` downgrades such resources to `unsupported`.

**Recreate verification requirements.** `recreate_supported` is granted only with one of:

- `recreateIdentity: original_id` with `uniqueEnforced: true` and a **linearizable** `reads.byId`;
- `recreateIdentity: recreate_key` with `keyAtomic: true` (the key is stored in the same insert or
  transaction as the record) and a `reads.byRecreateKey` lookup.

Otherwise recreate is downgraded with `RECREATE_IDENTITY_UNVERIFIABLE`. These identities are
**evidence for verification only, never retry fences** (R6).

## 2. Legacy v1 mapping

**[v1] facts** (read at `62ab95e`): the server checks `expected` against its own history at
approval (not again when a lease is re-issued), and verifies the values reported after the write
by value. It never compares the reported
`before` with `expected`. The live expected-value check exists only inside the Mongoose handler of
`packages/integration-core`; a custom v1 handler may write without any check. An expired lease is
re-leased and the write is sent again; one silent for an hour ends as `FAILED / NO_RESULT`.

**Mapping.**

- v1 `restoreFields: true` and v1 `recreate` map to `legacy_unverified`, with assurance `none`.
- `legacy_unverified` is **never equal to `checked_write`** and is never shown as one. It promises:
  revalidation against UNDO's history at approval, and post-write values verified by value. It does
  not promise a live precondition check, conflict detection, a fence or reconciliation.
- The v1 runtime is unchanged: the v1 instruction and `accepts`, re-lease on expiry, `NO_RESULT`,
  the ledger keyed by `recoveryId`, and v1 verification. The v2 state machine of section 9 never
  applies to `cin_legacy`.
- v2 restore policies apply to `cin_legacy` only when an owner with step-up turns on
  `restore.applyToLegacy` (default off), after the settings screen lists the affected resources
  (D3). With it on, a minimum of `checked_write` or higher blocks new legacy restores. It never
  changes how the v1 runtime retries.
- No silent upgrade: a resource gets a v2 level only through a v2 instance that registers a
  manifest with a non-legacy key. Legacy history stays under `cin_legacy` (D4).
- Legacy steps cannot join v2 groups: `422 LEGACY_NOT_GROUPABLE`.

## 3. Instructions

Schema: [`schemas/restore-instruction.schema.json`](schemas/restore-instruction.schema.json). The
legacy instance keeps the v1 instruction byte for byte.

- `kind`: `fields`, `recreate` or `read` (fetch content for an ID-only event).
- `level` and `retryFence` are fixed at approval.
- `fenceToken` holds what every attempt MUST reuse: `versionPre`, `markerId` (equal to
  `instructionId`) or `idempotencyKey` (`undo-<projectPublicId>-<instructionId>`).
- `changes[].expected` is the value the live record must still hold (already emitted by the v1
  planner); `obligations` are computed by the server with the shared algorithm and recomputed when
  the result arrives (`409 RESULT_DIGEST_MISMATCH` on divergence).
- **Target provenance (D32).** A plan takes its target and `expected` values **only from trusted
  record state**: values set by events whose capture mode was conformance-tested at ingest, values
  from records admitted out of a complete snapshot taken under tested assurance
  ([03 §3.3, §3.5](03-baselines-snapshots-stream-reconciliation.md#33-admitting-records-of-a-trusted-snapshot)),
  and `before` values derived from them ([02 §5](02-capture-dedup-ordering.md#5-deriving-before-for-after-only-events)).
  `expected` values come from trusted state current at the record's watermark (knowledge `known`).
  Values from `event_provisional` events, provisional state, `baseline_provisional` records and
  `id_only` events are never targets, `expected` values or inputs to a derived plan; they stay
  visible in history as labelled evidence only. A plan that would need them is refused before
  approval with `422 BASELINE_MISSING`. No acknowledgement, approval or policy overrides this.
- `lease.mode` is `write` or `verify`. A verify is a lease of **the same instruction**, so its digest
  stays the same across attempts and verifies. A verify lease MUST NOT write.
- `digest` excludes `lease`, `deadline` and display names
  ([07 §5](07-auth-signatures-canonical-json-errors.md#5-digests)). The connector ledger keys
  entries by (`instructionId`, `digest`).

## 4. Results and obligations

Write results: [`schemas/restore-result.schema.json`](schemas/restore-result.schema.json), with status
`applied`, `conflict`, `failed`, `unsupported` or `indeterminate` (the write may have happened).
Codes only; no free text is sent or stored.

**A signed `applied` result is connector-reported evidence, not proof** (D29). The server checks the
reported values against the obligations (a mismatch ends the step `failed` with
`VERIFICATION_FAILED`) and records the result as connector-reported. The step becomes `verified`
only when the obligations are proved by authoritative evidence
([§7.1](#71-verification-outcomes)): a post-read in the same result, or a later verify read, whose
read guarantee is conformance-tested. Otherwise the step goes to `verifying` and verify leases are
issued. If the reconcile deadline passes without authoritative evidence, the step ends
`outcome_unknown` with code `REPORTED_NOT_VERIFIED`, shown as "applied according to the connector;
not independently verified".

Conflicts, failures and refusals reported for attempt 1 are recorded with the notice
`CONNECTOR_REPORTED`. They end the step, since no write is claimed, but they are never shown as
independently verified.

Obligations ([v1], unchanged and normative; vectors in `obligations.v1.json`):

- **fields**: each changed field gets `equals_requested`; a skipped top-level field gets `unchanged`
  instead; each skipped path inside a field gets `absent` at that field's location.
- **recreate**: `equals_requested` for each top-level key left after removing skipped and private
  paths, plus `absent` for each skipped path at its root.
- An obligation whose location overlaps a redacted path MUST be proved by a private check
  `{field, check, ok: true}`. A private check for a location that was not redacted is refused.

## 5. Version evidence

| `versionKind` | Definition | Evidence |
|---|---|---|
| `store_counter` | maintained by the authoritative store; incremented by exactly one in the same atomic commit as **every** write by **any** writer; never decreased and **never repeated for the same record identity, across deletes and re-inserts**; read together with the values | ordering |
| `commit_position` | the record's last commit position in the store's own log | ordering |
| `etag` | opaque value that changes on every write | equality only |
| `app_counter`, `timestamp`, `none` | maintained by application code paths, or a time | never; display only |

A per-row counter that restarts at insert is not a `store_counter`. Mongoose's default `__v` is not
one either: the v1 handler increments it only when a list is replaced and sets it to 0 on recreate.

Version evidence counts only for `store_counter` or `commit_position` with assurance
`conformance_tested` (D13), **and** only from a read whose guarantee is conformance-tested (D29).
Then:

- **version greater than V_pre**, with obligations holding, proves `verified` from any read
  ("target observed after the precondition"). It never proves `not_applied` or `diverged`, and never
  proves that the write was ours.
- **version equal to V_pre** (or an etag equal to the precondition's) means "unchanged" only in a
  **linearizable** read, because a stale read can show V_pre after a commit.

**Read guarantees** (manifest `reads.*.consistency`):

- `linearizable`: reflects every write acknowledged before the read began;
- `bounded`: reflects every write older than `maxStalenessSeconds` (at most 3600, D2);
- `eventual`: no bound; includes search indexes and caches.

**Read assurance.** Each granted read guarantee (`byId`, `byRecreateKey`, `marker`, and the platform
key-status lookup) carries an assurance, `declared` or `conformance_tested`
([`$defs/grant`](schemas/manifest.schema.json)). **Every conclusion derived from a connector read**,
that is `verified`, `not_applied`, `diverged` and therefore `retry_ready`, requires that read's
guarantee to be conformance-tested (D29). An untested read, or one not fresh enough for the
conclusion, gives `inconclusive`, never a negative or terminal conclusion.

For any **negative** conclusion (not applied, diverged), `bounded` counts as `eventual`. A read
claiming a stronger consistency than the manifest declares is refused with `422 EVIDENCE_INVALID`,
and the step stays `unresolved`.

## 6. Retry fences (R1–R7)

**R1. Restore level and retry fence are separate.** The manifest declares `restore.fields`,
`restore.recreate` and `restore.conditionalWrite` (conflict detection) and, separately,
`restore.retryFence: {fields, recreate}`. Only `retryFence` can make an automatic or one-click retry
safe. `atomic_cas` never implies a fence. A fence never outlives its level: a `version_cas` fence
becomes `none` when policy lowers its level below `atomic_cas` (`FENCE_REQUIRES_ATOMIC_LEVEL`), and
any other fence becomes `none` when policy or the recreate evidence rule removes its level (makes it
`unsupported`), with the reason of that level's downgrade
([01 §3](01-identity-registration-credentials.md#3-capability-negotiation)); a manifest that declares a
fence on a level it declares `unsupported` is refused with `422 MANIFEST_INVALID` (D36).

**R2. What a fence is.** A `retryFence` qualifies only if a mechanism outside the connector process
ensures that **at most one attempt of a given `instructionId` can ever commit**, whatever the
timing, process pauses, network delay or external writes, including after the record has been
deleted, recreated or returned to an earlier value. A policy setting cannot create or widen a fence.

**R3. `value_cas` is a conditional-write capability, never a fence.** It detects conflicts at write
time. It cannot stop a delayed attempt that arrives after values changed and changed back
(A → B → A): both attempts can commit. There is no policy that makes it a fence.

**R4. `version_cas`** qualifies only when the version is `store_counter` or `commit_position`
(section 5), the condition and the write are one atomic store operation, and the store never
produces the same version twice for the same record identity, across deletes and re-inserts. It is
granted only together with level `atomic_cas`: when policy lowers the level below `atomic_cas`, the
fence is downgraded to `none` with reason `FENCE_REQUIRES_ATOMIC_LEVEL`. Assurance never changes a
grant (D14 affects only how an untested `atomic_cas` ranks against policy minimums). A `version_cas`
fence and its `atomic_cas` level are conformance-tested together, so the fence's assurance is
`conformance_tested` only when the level's is. It fences field restores only; a recreate has no
record to compare.

**R5. `instruction_marker`.** The connector writes a row whose unique key is the `instructionId`, in
the same store transaction as the data write or insert. The marker MUST live outside the record's
lifecycle (deleting, archiving or cascading the record does not remove it), MUST be kept
permanently (D17) and MUST be protected from ordinary application deletes. `markerStore:
same_transaction_table` is a dedicated table with a unique index, written in the same database
transaction; `platform_permanent_unique` is a platform entity **keyed by `instructionId`** (not by
the record's id), created atomically with the data write, whose key the platform keeps unique
permanently, even after the entity is deleted. It is accepted only once conformance-tested (D20). A marker that is present proves
a commit, even from a stale read.

**R6. Recreate identities are evidence, not fences.**

| Mechanism | Gives | Fence |
|---|---|---|
| original-id uniqueness | no two live copies at once; recreate over a live record gets `RECORD_EXISTS` | no: once the record is deleted the id can be inserted again |
| `recreate_key` stored on the record | positive proof of creation, from any read | no: it disappears with the record |
| `instruction_marker` | at most one insert per instruction, even after deletion | yes |

**R7. `platform_idempotency`** qualifies only if the platform's own documentation guarantees every
item below; the manifest restates each in `restore.platformIdempotency`:

| Item | Requirement |
|---|---|
| Key | `undo-<projectPublicId>-<instructionId>`, the same for every attempt, within the platform's length and character limits (`keyMaxLength`) |
| Scope | `keyScope` is the documented namespace (account, store or tenant, possibly per endpoint). Every attempt uses the same endpoint when the scope is per endpoint. |
| Payload | every attempt sends the **byte-identical request** (method, endpoint, query and body) saved in the connector's ledger **before the first send**. If it cannot be reproduced, the fence is `none` for this instruction. |
| Mismatch | the platform documents that a known key with a different payload is refused or answered with the original response **without running it** (`mismatchBehavior`). A platform that would run it does not qualify. A mismatch response makes the step `indeterminate`. |
| Retention R | the documented minimum `retentionSeconds` for which a used key stays known, counted from the first request that reached the platform |
| Absolute not-after | the platform itself refuses any request presented after an absolute deadline carried in that request (`notAfter.enforced`), outside the byte-identical part. The connector MUST set every request's not-after no later than its write lease's `expiresAt`. A request **age** limit (a timestamp plus a maximum age) does **not** qualify: a stalled attempt can build a fresh request with a new timestamp at any later time, and once the key's retention has ended that request would run again. Without a platform-enforced absolute not-after there is no fence. |
| Clock skew S | the documented maximum tolerance of the platform's not-after check against UTC (`notAfter.clockSkewSeconds`) |
| Processing bound P | the documented maximum time after which a request the platform accepted has either completed or failed (`notAfter.maxProcessingSeconds`) |
| In-flight requests | a second request with the same key while the first is still being processed never runs in parallel with it: it is refused, or answered with the first request's outcome once that completes (`concurrentRequests`) |
| Window | `firstSend` is the server-recorded issue time of the attempt-1 write lease. A write lease may be issued only if its `expiresAt` is at or before `firstSend + R − S − P − max(300 s, 5% of R)` (D18). Every request, carrying a not-after no later than its lease's expiry, can then only be accepted while its key is still retained, so the platform runs the instruction at most once. Each write lease's `expiresAt` is also at or before the instruction's `deadline`; verify leases, including R10a's lapse check, are not limited by the window. |
| After the window | the fence ends **permanently** for that instruction: no automatic or one-click retry; the step behaves as fence `none` |
| Not evidence | key retention expiry, a key that is no longer found, a request's age, or the connector stating that it stopped sending never prove that no request can run |
| Key status lookup | optional. Only a lookup the platform documents as authoritative and **linearizable**, and whose read assurance is conformance-tested, can report a key as not found; any other "not found" is inconclusive. |

## 7. Retry rules (R8–R12)

**R8. `retry_ready`** requires all of:

1. a `retryFence` other than `none` for this kind, with assurance `conformance_tested`;
2. a **conformance-tested linearizable** read taken after the lease expired showing *not applied*
   for that fence:
   - `version_cas`: the version equals `versionPre` and the changed fields equal `expected`;
   - `instruction_marker`: a conformance-tested linearizable marker lookup finds no marker, and the
     changed fields equal `expected` (fields) or the record read finds no record (recreate);
   - `platform_idempotency`: the record read shows `expected` (fields) or no record (recreate), and
     a key status lookup, if made, is conformance-tested, linearizable and finds nothing. Any other
     key lookup that finds nothing is **inconclusive**, never proof;
3. the retry reuses the same fence token (same `versionPre`, `instructionId` or idempotency key,
   with a byte-identical payload);
4. for `platform_idempotency`, being inside the window of R7;
5. fewer write attempts made than `restore.maxWriteAttempts` (R12b).

R8 is evaluated again on **every** transition out of `retry_ready`: automatic, one-click, or a lease
being issued. A step whose window has ended or whose reconcile deadline has passed leaves
`retry_ready` for `unresolved` (and then `outcome_unknown` at the deadline).

**R9. Automatic retry** (from `retry_ready` to `queued` without a person) requires R8 and policy
`restore.autoRetry` (default off, D5). An approver's **one-click retry** also requires
`retry_ready`; it never bypasses R8 (D6).

**R10. Fence `none`, or a fence that has ended.** Verify can conclude only `verified` or `diverged`,
each from a conformance-tested read.
Anything else stays `unresolved` until the reconcile deadline, then becomes `outcome_unknown`,
notified to the project owner and the original approver (D7). The only way forward is a **new**
restore with a new plan and a new approval. While an earlier step on the same record is not
terminal (for example `verifying`, `unresolved` or `retry_ready`), or after it ended
`outcome_unknown` with any code, including `REPORTED_NOT_VERIFIED`, or `conflict` with code
`RECONCILE_DIVERGED`, creating one needs the requester's explicit acknowledgement that an earlier
attempt may still take effect (`428 ACKNOWLEDGEMENT_REQUIRED` without it); the acknowledgement is
audited (D19, D30, D33). This applies whatever the fence of the earlier step, and lasts until R10a
holds for that step.

**R10a. Acknowledgement lapse.** An earlier step's historical outcome (its status, code and place in
the group summary) never changes. What can change is whether it still requires an acknowledgement.
The requirement lapses for an earlier step only when the server establishes all three of:

1. **The earlier operation can no longer execute.** Shown by one of:
   - **every write attempt is accounted for and the step was verified from its own result:** each
     write lease of the instruction ended with that attempt's own result (none expired without
     one, so no attempt is left in flight), and the step ended `verified` from the last result with
     a conformance-tested post-read (section 7.1). A result ends its attempt: a connector MUST NOT
     write for a lease after sending its result (an M6 conformance item). A step verified only by
     reconciliation after a lease expired without a result (`VERIFIED_BY_RECONCILIATION`) does
     not qualify here; it needs its fence; or
   - **its qualifying, conformance-tested fence rules out any further commit of its
     instruction:** for `version_cas`, a conformance-tested linearizable read shows the record's
     version past `versionPre`, so every attempt's condition fails from then on; for
     `instruction_marker`, a conformance-tested linearizable marker lookup finds the marker, so the
     one permitted commit has happened; for `platform_idempotency`, the server's clock is past the
     latest `expiresAt` of all write leases issued for the instruction plus S, P and 300 seconds
     (R7): every request carried a not-after no later than its lease's expiry, so the platform
     refuses anything later and has finished whatever it accepted. Key retention expiry, a key no
     longer found, or a request's age are not evidence.

   With fence `none`, or a fence that is only declared, only the first path can be shown. If any
   write lease of the step expired without a result, the requirement does not lapse for that
   step.
2. **The record's current state is established by authoritative evidence:** a conformance-tested
   linearizable read of the record, taken after condition 1 holds, which becomes its trusted state.
3. **The lapse is recorded** in the audit history as `restore.acknowledgement_lapsed`, naming the
   earlier step, the evidence for conditions 1 and 2 (read times, versions, marker or expiry) and
   who or what started the check.

The check is a read-only verify lease of the earlier instruction (`lease.mode: verify`), allowed on
a terminal step for this purpose only; it never changes that step's status, code or summary counts.
A connector's report of success, a later successful restore, a new snapshot or a tested event alone
never clears an earlier step. Historical outcome and current record trust are kept apart: the
step's status records what happened, while the record's trusted state and acknowledgement
requirement record what is known now.

**R11. Marker present, record not matching.** A present marker with the obligations holding in a
conformance-tested linearizable record read is `verified`. A present marker, found by a
conformance-tested linearizable marker lookup, with the record missing or different in a
conformance-tested linearizable record read is `diverged`: the restore was applied and changed
afterwards. Terminal, no retry. Without tested reads both cases are inconclusive.

**R12. Any outcome other than `applied` on a retry** (attempt n > 1), whether a conflict caused by
the fence (version moved, marker exists, idempotent replay), `failed`, `unsupported` or
`indeterminate`, returns the step to verify. It is never terminal, because attempt n − 1 may have
landed. R12a–R12c bound this so it cannot loop.

**R12a. Definitive refusal.** A result for attempt n > 1 with status `unsupported`, or `failed` with
a definitive code (`NO_HANDLER`, `RECREATE_UNSUPPORTED`, `UNSAFE_PATH`,
`PRIVACY_NEEDS_NEWER_SERVER`, `PROTECTED_FIELD`, `CALCULATED_STORED`;
[07 §7](07-auth-signatures-canonical-json-errors.md#7-errors)), would be refused the same way again.
The step gets **exactly one** verify lease. If it establishes not applied, the step ends `failed`
with that refusal code; `verified` and `diverged` apply as usual; if that verify is inconclusive or
unanswered, the step ends `outcome_unknown` with code `VERIFY_INCONCLUSIVE`. No further write is
issued. Conflict codes and `HANDLER_EXCEPTION` are not definitive: an earlier attempt or a passing
fault can cause them.

**R12b. Attempt limit.** At most `restore.maxWriteAttempts` write attempts per instruction: default
3, policy range 1 to 5 (D31). When not applied is established after the last allowed attempt, the
step ends `failed` with code `RETRY_LIMIT_REACHED` instead of `retry_ready`.

**R12c. Deadline.** The reconcile deadline runs from the issue of the attempt-1 write lease. Retries,
verifies and late results never reset it.

### 7.1 Verification outcomes

The connector reports evidence ([`schemas/verify-result.schema.json`](schemas/verify-result.schema.json));
the server decides. Time never establishes `not_applied`. `verifyAfterSeconds` (at most 3600) only
schedules the first verify read.

Every row needs reads whose guarantees are conformance-tested (D29).

| Outcome | Evidence required | Next step |
|---|---|---|
| `verified` | obligations hold in a conformance-tested linearizable read; or in a conformance-tested read with trusted version evidence greater than V_pre (section 5); or, for recreate, the `recreate_key` is found on the record by a conformance-tested read and the obligations hold in that read | `verified` |
| `not_applied` | R8 | `retry_ready` (or `queued` with `restore.autoRetry`); `failed` with the refusal code (R12a) or `RETRY_LIMIT_REACHED` (R12b) |
| `diverged` | a conformance-tested linearizable read showing neither the target nor the not-applied state; R11; or, after the connector reported applied, a conformance-tested linearizable read showing the precondition (notice `REPORT_CONTRADICTED`) | `conflict` with code `RECONCILE_DIVERGED` |
| `inconclusive` | anything else: every read whose guarantee is untested, every eventual or bounded read for a negative conclusion, every search or index miss, every declared-only fence | `unresolved`, or `verifying` after a connector-reported `applied`; at the deadline `outcome_unknown` with `DEADLINE_PASSED` or `REPORTED_NOT_VERIFIED`; after a definitive refusal `outcome_unknown` with `VERIFY_INCONCLUSIVE` (R12a) |

Verify reads are retried at 30 s, 2 min, 10 min, 30 min, then hourly, until the reconcile deadline:
24 hours by default from the attempt-1 write lease, configurable between 1 hour and 7 days (D1,
R12c). Decision table vectors:
`tests/conformance/vectors/verification-rules.v2.proposed.json`; worked evidence:
[`verification-outcomes.json`](examples/verification-outcomes.json); timelines A–C and E1–E14:
[`write-fence-timelines.json`](examples/write-fence-timelines.json).

## 8. What the server trusts and what it verifies

| The server verifies | The server trusts, and labels as such |
|---|---|
| signature, timestamp, nonce, protocol and instance binding; project from the credential | nothing about persisted state from a connector's report alone: `applied` results, conflicts and refusals are recorded as connector-reported evidence (D29) |
| JSON input rules J1–J6, schemas, path grammar, size limits | the declared atomicity of `atomic_cas`, until conformance-tested |
| that a result belongs to this recovery, lease, instance and digest | the truth of a private check on redacted data |
| every visible obligation, by value, against authoritative evidence | declared read consistency, fences and version kinds are never used for a conclusion; until conformance-tested they can only lead to `inconclusive` |
| skipped paths are within the request and remove something; redacted paths are absent from the report | reported order keys and `occurredAt` (bounded: at most 5 minutes in the future; jump guard) |
| server-side redaction of every ingest | `changedFields` hints (display only) |
| deduplication conflicts, watermark regressions, policy ceilings, group digest | snapshot completeness beyond counts and the cursor chain |

## 9. Step state machine

```
queued ──lease(write, attempt n)──> leased_write
leased_write ── applied, authoritative evidence, obligations hold ──> verified
leased_write ── applied, reported values fail the obligations ──> failed (VERIFICATION_FAILED)
leased_write ── applied, no authoritative evidence ──> verifying (connector-reported)
verifying ──verify──> verified | conflict (RECONCILE_DIVERGED, notice REPORT_CONTRADICTED) | verifying (inconclusive)
verifying ── reconcile deadline ──> outcome_unknown (REPORTED_NOT_VERIFIED)
leased_write (attempt 1) ── conflict | failed | unsupported ──> terminal (notice CONNECTOR_REPORTED)
leased_write (attempt n>1) ── definitive refusal ──> one verify (R12a):
        verified | conflict (RECONCILE_DIVERGED) | failed (refusal code) | outcome_unknown (VERIFY_INCONCLUSIVE)
leased_write (attempt n>1) ── any other outcome but applied ──> unresolved (R12)
leased_write ── indeterminate, or lease expires ──> unresolved        (never back to queued)
unresolved ──lease(verify)──> leased_verify
leased_verify ── verified ──> verified (notice VERIFIED_BY_RECONCILIATION)
leased_verify ── not_applied (R8), attempts left ──> retry_ready
leased_verify ── not_applied, last allowed attempt made ──> failed (RETRY_LIMIT_REACHED, R12b)
retry_ready ── R8 still holds; autoRetry or one-click ──> queued (attempt n+1)
retry_ready ── window ended or deadline passed (R8 re-check) ──> unresolved
retry_ready | queued ── late result of an earlier attempt ──> unresolved (pending retry cancelled)
leased_verify ── diverged ──> conflict (RECONCILE_DIVERGED)
leased_verify ── inconclusive, lease expires, no answer ──> unresolved (backoff)
unresolved ── reconcile deadline (R12c) ──> outcome_unknown (DEADLINE_PASSED; never written again automatically)
```

Only one lease is outstanding per step. A late result of an earlier attempt counts as evidence
whenever the step is not yet resolved. While the step is `unresolved` or `leased_verify` it goes
through normal verification; while it is `retry_ready` or `queued` it cancels the pending retry and
returns the step to `unresolved`; while a later attempt is `leased_write`, that attempt's own result
is awaited and the late one is kept as evidence for the verify that follows. After the step is
resolved, late results get `409 LEASE_SUPERSEDED` and are recorded as an audit code only.
Worked example: [`unresolved-restore.json`](examples/unresolved-restore.json).

## 10. Policy and manifest changes during a restore

Every policy change increases `policyRevision`; each lease records the revision it was issued under.

| Change | Not yet leased | Leased | Unresolved |
|---|---|---|---|
| privacy tightened | instructions rebuilt with the new private paths; a changed digest needs re-approval | result verified in memory against the lease revision, then stored under the current, stricter revision | verify allowed; evidence stored under the current revision |
| capability narrowed | `blocked_by_policy`, needs re-approval | the write already sent cannot be recalled; its result is accepted and verified | verify allowed; a retry needs the current policy to allow the approved level, otherwise `blocked_by_policy` |
| loosened | no effect; the approved level and fence are fixed | none | none |

Approvals bind to each step's `grantDigest`, not to the manifest digest:

| After re-registration | Effect |
|---|---|
| grant unchanged (including cosmetic manifest edits) | approvals stay valid |
| grant narrowed | not-yet-leased steps `blocked_by_grant` (re-approval); leased and unresolved steps as for a narrowed policy |
| grant widened | no effect on existing approvals |
| instance revoked | not-yet-leased steps `cancelled`; unresolved steps `outcome_unknown` |
