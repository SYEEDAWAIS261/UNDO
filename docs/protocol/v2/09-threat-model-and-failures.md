# 09. Threat model and failure scenarios

Status: proposed (M0).

## 1. Threats

| # | Threat | Mitigation | Residual risk |
|---|---|---|---|
| T1 | stolen connector secret | scopes, instance binding by credential mode, rotation grace, verification by value, human approval | forged private checks on redacted data (as in v1) |
| T2 | replay of a signed request | nonce per credential, ±300 s window, protocol and instance in the signed string | none known |
| T3 | downgrade from v2 to v1 | separate signature schemes, protocol pinned per instance, `PROTOCOL_DOWNGRADE_REFUSED`, `protocol.minVersion` | none known |
| T4 | cross-tenant access | project from the credential; instance must belong to it and be in the key's set | none known |
| T5 | capability or fence inflation (a connector claims atomicity, a fence or read consistency it does not have) | declared versus conformance-tested assurance; automatic and one-click retry, version evidence and the "atomic" label need conformance testing; every read-derived conclusion needs a conformance-tested read guarantee (D29); `value_cas`, original-id uniqueness and on-record keys can never be fences | a declared claim cannot be verified remotely before M6 |
| T6 | duplicate write after an uncertain attempt | no retry without R8: a qualifying, conformance-tested fence, conformance-tested linearizable proof of not applied, and an attempt below the limit (R12b); time never proves anything | a person may start a new restore after an audited acknowledgement (R10, D30) |
| T17 | a connector reports success it did not achieve | `applied` is connector-reported evidence; `verified` needs authoritative evidence from a conformance-tested read (D29) | until read guarantees are conformance-tested, no restore is independently verified (and before M6 no v2 restore runs) |
| T7 | manifest widening privacy | exclusions are union-only; server-side redaction of every ingest | none known |
| T8 | event, nonce or deduplication flooding | rate limits, batch and size caps, retention | as for v1 |
| T9 | order-key poisoning | jump guard; events are never discarded, only flagged | an admin must accept a genuine renumbering |
| T10 | snapshot poisoning | staging until completion; admission never overrides newer events; separate scope; no inferred deletions | a complete enumeration proves nothing about records it missed |
| T11 | result forgery or misrouting | lease, recovery, instance and instruction digest binding; server recomputes obligations | none known |
| T12 | group tampering after approval | group digest over every step digest | none known |
| T13 | read results leaking secrets | server redaction applies to read and verify evidence too | none known |
| T14 | free-text leakage | codes and fixed texts only | none known |
| T15 | webhook request forgery towards internal hosts | the v1 private-address guard carries over | as for v1 |
| T16 | parser differences (duplicate keys, rounding, surrogates) used to make the signed bytes mean something else | J1–J6 on the raw body; server-computed digests | v1 routes keep their parser ([06 §4](06-versioning-and-v1-compatibility.md#4-accepted-differences-between-v1-and-v2)) |

## 2. Failure scenarios

| Scenario | Defined behaviour |
|---|---|
| duplicate delivery | `duplicate: true` ([02 §3](02-capture-dedup-ordering.md#3-source-event-identity-and-deduplication)) |
| same `sourceEventId`, different body | `409 SOURCE_EVENT_CONFLICT`; the original is kept |
| out-of-order event | stored `stale`; known state unchanged |
| missing stream sequence | instance range `open`; never a record gap; closed only by fill, void or loss ([03 §4](03-baselines-snapshots-stream-reconciliation.md#4-instance-stream-reconciliation)) |
| record counter gap | record `gapped` until a tested `full` event or an admitted snapshot record |
| after-only event without a baseline | `after` becomes trusted state only if the capture mode is tested, otherwise provisional state; undo refused with `BASELINE_MISSING` |
| event from a capture mode that is not conformance-tested | `event_provisional`: deduplicated, ordered and redacted as usual; never trusted state; never a restore target, `expected` value or plan input (02 §2.1, 04 §3, D32) |
| `id_only` event | never record-value evidence; makes trusted knowledge `unknown` when above its key |
| ID-only event without `read` | history only; restore refused before approval |
| snapshot interrupted | resume from `lastAcceptedSeq` and `lastCursorOut`; expires after 24 h idle or 7 days |
| snapshot racing events | newer order keys win; the snapshot record is `superseded` |
| lease expires during a write | step `unresolved`, never `queued` |
| crash after a write, before the result | `unresolved`; verify; retry only under R8 |
| delayed first write arrives after a retry | refused by the fence (`version_cas`, `instruction_marker`, `platform_idempotency` inside its window); timelines A, B, E2, E5, E7 |
| no fence | no retry; `verified` if evidence appears, otherwise `outcome_unknown` at the deadline (timeline C) |
| record deleted after a recreate | marker present, record missing: `diverged` (R11, timeline E5) |
| search index lags behind a recreate | inconclusive; never a second insert |
| eventually consistent platform key lookup | inconclusive (timeline E11) |
| idempotency window ends | fence ends permanently; `outcome_unknown` at the deadline (timeline E8) |
| platform enforces only a request age or key retention, not an absolute not-after | not a fence: a stalled attempt can build a fresh request later and run again after the key is gone (R7, timelines E10, E14) |
| step verified only by reconciliation, with fence `none` | verified, but the acknowledgement does not lapse: an attempt whose lease expired without a result may still land (R10a) |
| `retry_ready` outlives its window or deadline | R8 is re-checked on every transition out of `retry_ready`; the step returns to `unresolved` |
| late result of an earlier attempt while a retry is pending | the pending retry is cancelled and the step returns to `unresolved` |
| definitive refusal on a retry | exactly one verify; `failed` with the refusal code if not applied, `outcome_unknown` (`VERIFY_INCONCLUSIVE`) if inconclusive (R12a, timeline E12) |
| other non-applied outcome on a retry | back to verify (R12); at most 3 write attempts by default, then `RETRY_LIMIT_REACHED` (R12b) |
| connector reports `applied` without authoritative evidence | `verifying`; `outcome_unknown` with `REPORTED_NOT_VERIFIED` at the deadline, shown as connector-reported (timeline E13) |
| authoritative read contradicts a reported `applied` | `conflict` with `RECONCILE_DIVERGED` and notice `REPORT_CONTRADICTED` |
| new restore after `RECONCILE_DIVERGED` | audited acknowledgement required (R10, D30) |
| new restore after `REPORTED_NOT_VERIFIED` or while an earlier step is open | audited acknowledgement required until R10a holds: the earlier operation can no longer execute, the record's state is re-established by a conformance-tested read, and the lapse is audited (D33) |
| later successful restore or new snapshot of a record with an unresolved earlier step | does not clear the earlier step; the acknowledgement is still required (R10a) |
| group deadline passes, steps settle later | status stays `expired`; `resolution` settles with the final outcome; `summary` follows the steps (05 §3.2, D34) |
| connector passes conformance after provisional snapshots | a new complete snapshot under the tested kind; no promotion of provisional data (03 §3.5, D35) |
| read guarantee not conformance-tested | `inconclusive`: never `verified`, `not_applied` or `diverged` (D29) |
| v2 key on any v1 route | `403 PROTOCOL_DOWNGRADE_REFUSED` (D28) |
| partial group failure | `partially_completed` with per-step codes; no automatic rollback |
| dependency failed | dependents `skipped_dependency` |
| policy narrowed mid-group | not-yet-leased steps `blocked_by_policy`; leased steps finish and are verified |
| privacy tightened mid-group | verified against the lease revision, stored under the stricter one |
| key rotated mid-group | the grace window keeps the old key valid; afterwards its results are refused, and a write lease that could not report becomes `unresolved` at expiry and follows R8. Steps not yet leased are claimed with the new key. |
| `WRITE_NOT_CONFIRMED` on a result | send the same result again; idempotent per lease and digest |
| heartbeat lost | `stale`; history unaffected |
