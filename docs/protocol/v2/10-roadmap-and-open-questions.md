# 10. Roadmap, decision register and open questions

Status: proposed (M0).

## 1. Milestone dependency map

Effort estimates are those of the Phase 2 audit.

```
M0  specification and vectors (this folder)
 ├─> M1  identity and data model: instances, cin_legacy, credential modes, namespacing,
 │        PUT /integrations scoped to cin_legacy, strict JSON input (J1–J6) ............ 2–3 w
 │    ├─> M2  capture v2, deduplication, stream and record trackers, digests ........... 2–3 w
 │    │    └─> M3  snapshots, admission, stream reconciliation, read instructions ...... 2–3 w
 │    ├─> M5  registration, negotiation, policies, health ................................ 1–2 w
 │    └─> M4  restore levels, v2 instruction and result, fences, verify, groups ........ 3–4 w
 │             (needs M2 for expected values and order keys)
 └─> M6  conformance runner over these vectors, Node SDK v2, assurance testing ......... 2–3 w
          (needs M2–M5)
          ├─> M7  PHP runtime and a WooCommerce connector .............................. 5–8 w
          ├─> M8  hosted connector runtime ............................................. 4–6 w
          └─> M9  Shopify 4–6 w, BigCommerce 3–4 w, Magento 5–7 w, custom Node 2–3 w
```

Critical path: M1 → M2 → M4 → M6 → M7. M5 can run beside M2 and M3. Until M6, every level, fence,
version kind, read guarantee, capture mode and snapshot kind is `declared`. Every event is
`event_provisional` and every snapshot provisional, so no trusted record state exists and no v2
restore can be planned (D32), so no v2 restore runs before M6; legacy v1 restores are unaffected.
After M6, assurance is granted item by item. Where capture is tested but read guarantees are still
declared, restores can be planned and run, but no read-derived conclusion is possible (D29): no step
reaches `verified`, `retry_ready` or `diverged` through a read. Writes the connector reports as
applied then end `outcome_unknown` with `REPORTED_NOT_VERIFIED`, uncertain writes end
`outcome_unknown`, and only connector-reported refusals for attempt 1 (`conflict`, `failed`,
`unsupported`) end otherwise.

## 2. Decision register

### 2.1 Decided

| # | Decision |
|---|---|
| D1 | Reconcile deadline 24 h from the attempt-1 write lease, never reset, policy range 1 h to 7 days; verify backoff 30 s, 2 min, 10 min, 30 min, then hourly. |
| D2 | `bounded` reads at most 3600 s stale, otherwise `eventual`; `verifyAfterSeconds` at most 3600 and a scheduling hint only. |
| D3 | `restore.applyToLegacy` default off; turning it on needs the owner with step-up, lists the affected resources first and is audited. |
| D4 | Legacy history stays under `cin_legacy`; linking it to a v2 instance is an explicit admin action; no migration in M0–M6. |
| D5 | Automatic retry only under R8 and R9, with policy `restore.autoRetry` default off. |
| D6 | One-click retry by an approver only from `retry_ready`. |
| D7 | `outcome_unknown` notifies the project owner and the original approver. |
| D8 | `voided` stream ranges only with `stream.allocation: per_event` that is conformance-tested; until then ranges become `lost` after 24 h. |
| D9 | Money as fixed-scale decimal strings (or minor units within range), never floats; optional `fields.types` decimal scale enforced by the server (implementation in M2). |
| D10 | v2 only: an object with an all-digit key is one value, and v2 paths refuse all-digit segments. v1 unchanged. |
| D11 | Deduplication retention 90 days, minimum 30. |
| D12 | Event digest as defined in 07 §5; `metadata` excluded; `occurredAt` included; taken after defaults and redaction. |
| D13 | Assurance: retry fences, version evidence, read guarantees and the "atomic" label need `conformance_tested`; declared claims are shown as "declared (not tested)". A `version_cas` fence and its `atomic_cas` level are tested together. |
| D14 | `atomic_cas` ranks as `checked_write` for policy minimums until conformance-tested, and never implies a fence. This ranking never downgrades a granted fence (R4). |
| D15 | Cross-instance groups default off (policy `groups.allowCrossInstance`). |
| D16 | `multi_instance` keys: policy default off, plan feature flag, at most 100 instances, owner or admin with step-up, `connectorIds` allowlist required. |
| D17 | Instruction markers are kept permanently, outside the record's lifecycle. |
| D18 | Idempotency retry window: every write lease expires by `firstSend + R − S − P − max(300 s, 5% of R)`, and every request carries a platform-enforced absolute not-after no later than its lease's expiry; the window's end is final for the instruction. Request-age limits and key retention expiry are never fences or lapse evidence (R7). |
| D19 | A new restore while an earlier step on the record is open, or after it ended `outcome_unknown` (any code, D33) or `RECONCILE_DIVERGED` (D30), needs an audited acknowledgement (`ACKNOWLEDGEMENT_REQUIRED`), until the lapse conditions of R10a hold. |
| D21 | `sourceEventId` is required on every v2 event. |
| D22 | Snapshots expire after 24 h idle or 7 days in total; at most 1000 records per page. |
| D23 | `orderJumpLimit` 10⁹; accepting a jump needs the owner or an admin with step-up. |
| D24 | An open stream range becomes `lost` 24 h after it is detected. |
| D25 | `enumeration` snapshots without trusted record versions are allowed, but their records are only `baseline_provisional` (03 §3.4). |
| D26 | A lost `instanceKey` is recovered with a one-time `rekey` key bound to the existing instance; there is no instance merge. |
| D27 | The `legacy_unverified` label appears in v2 views only; the v1 dashboard is unchanged. |
| D28 | v2 credentials (`single_instance`, `multi_instance`) are refused on every v1 route, read or write, with `PROTOCOL_DOWNGRADE_REFUSED`. Legacy keys and their v1 behaviour are unchanged. |
| D29 | Every conclusion derived from a connector read (`verified`, `not_applied`, `diverged`, `retry_ready`) needs a conformance-tested read guarantee; an untested or insufficiently fresh read gives `inconclusive`. A signed `applied` result is connector-reported evidence, not proof: `verified` needs authoritative evidence, and connector-reported outcomes are labelled as such. Snapshot admission follows the same rule: a snapshot whose consistency kind (and, for `enumeration`, version kind) is not conformance-tested stays provisional and never becomes trusted state, establishes absence, closes a stream gap or serves as restore evidence (03 §3). A group whose steps were verified or only connector-reported applied is `completed_unverified`, never `completed` (05 §3.1). |
| D30 | A new restore after a step ended with `RECONCILE_DIVERGED` needs the same audited acknowledgement as after `unresolved` or `outcome_unknown`, whatever the earlier step's fence. |
| D31 | At most 3 write attempts per instruction by default (`restore.maxWriteAttempts`, 1 to 5). A definitive refusal on a retry gets exactly one verify and then ends `failed` with its code, or `outcome_unknown` if that verify is inconclusive. |
| D32 | Events carry the assurance of their capture mode at ingest. An untested event is `event_provisional`: stored, deduplicated, ordered and redacted as usual, but it never sets trusted record state, never feeds a derived `before`, and its values are never restore targets, `expected` values or plan inputs, whatever is acknowledged or approved; only trusted state from tested capture or an admitted post-M6 complete snapshot supplies them (04 §3). Separate M6 requirements apply to `full`, `after_only` and `id_only`; `id_only` is never record-value evidence (02 §2.1). |
| D33 | `REPORTED_NOT_VERIFIED` is not exempt from the acknowledgement of D19. The requirement lapses for an earlier step only under R10a: the earlier operation is conclusively reconciled or fenced so it cannot execute later, the record's current state is established by a conformance-tested read, and the lapse is recorded in the audit history. A later restore, a new snapshot or a connector report alone never clears it; the step's historical outcome never changes (04 §7). |
| D34 | `expired` is a permanent historical group status. `summary` follows the steps' actual outcomes; a separate `resolution` (`open` or `settled`, with the final outcome) serves dashboards (05 §3.2). |
| D35 | Provisional snapshots and events are never promoted, by sampling or otherwise. After M6, trusted state comes from a new complete snapshot under the tested kind, or from tested events; provisional data stays as reference history (03 §3.5). |
| D36 | A manifest that declares a retry fence on a level it declares `unsupported` (`restore.fields` or `restore.recreate`) is refused with `422 MANIFEST_INVALID` at the fence's pointer; the grant is never narrowed silently. The manifest schema mirrors the grant schema's rule (01 §3). |

### 2.2 Deferred (none blocks M0)

| # | Item | Earliest |
|---|---|---|
| D20 | Platforms whose identities stay unique among deleted records, accepted as `instruction_marker` with `markerStore: platform_permanent_unique` | M6 |
| DF1 | Compensation groups (proposed undo of a partial group) | after M4 |
| DF2 | Moving legacy history into a v2 instance | after M6 |
| DF3 | An escape syntax for all-digit and dotted keys in v2 paths | M2 |
| DF4 | The conformance runner and assurance testing | M6 |
| DF5 | A strict JSON validator for the PHP SDK's own tests | M7 |
| DF6 | Hardening the v1 JSON parser (invalid UTF-8 first); it changes v1 behaviour, so it needs its own decision | outside Phase 2 |

### 2.3 Explicitly unsupported in v2.0

- `value_cas`, original-id uniqueness or a key stored on the record as a retry fence.
- `platform_idempotency` without a platform-enforced absolute not-after on every request (a request
  age limit or key retention expiry is not enough), or a retry after its window ends.
- Any policy that creates or widens a fence.
- `not_applied` concluded from elapsed time, or from a bounded or eventual read.
- Automatic compensation or rollback.
- Inferring deletions from snapshots.
- Legacy steps in v2 groups; legacy keys on v2 routes; v2 keys on any v1 route; protocol
  downgrade.
- `verified` from a connector's report alone, or any conclusion from a read guarantee that is not
  conformance-tested.
- Trusted baselines from snapshots whose consistency is not conformance-tested, and promoting a
  provisional snapshot to trusted later.
- Trusted record state from events whose capture mode is not conformance-tested; promoting
  provisional events or snapshots by sampling or otherwise; record values from `id_only` events.
- Restore targets, `expected` values or plan inputs from provisional data, with or without an
  acknowledgement.
- Index-based array patches; partial `after_only` records.
- Connectors computing canonical JSON or digests.
- Request bodies that are not UTF-8.

## 3. Open questions

No question blocks M1. The following are to be settled by the milestone named:

1. M2: the exact JSON pointer format in `details` for nested array positions.
2. M3: whether `read` instructions for ID-only events count against the same lease limits as
   restores.
3. M4: the dashboard wording for `outcome_unknown` and for the acknowledgement of R10.
4. M6: the conformance procedure that moves a declared fence, version kind or read consistency to
   `conformance_tested`, and how it is renewed after a connector upgrade.
