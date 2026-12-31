# 02. Capture, deduplication and ordering

Status: proposed (M0). Implemented by M2.

## 1. [v1] Current capture

`POST /api/v1/events` (batch ≤ 500). UPDATE and DELETE require `before`, CREATE requires `after`,
UPDATE requires both. `idempotencyKey` (8–200 characters) is optional, and the v1 payload hash uses
the v1 `canonicalJson`. There is no source event identity, no ordering key and no after-only or
ID-only capture. All of this stays unchanged on v1 routes.

## 2. [v2] Event envelope

`POST /api/v2/events`, body `{events: [...]}` (1–500), schema
[`schemas/capture-event.schema.json`](schemas/capture-event.schema.json). The instance comes from the
signed header. Required: `sourceEventId`, `order`, `resource`, `resourceId`, `operation`,
`capture`, `occurredAt`.

| Mode | Content | What the server derives | Restorable |
|---|---|---|---|
| `full` | as in v1 | diff(before, after); trusted state becomes `after` when the event is tested, otherwise provisional state (section 2.1) | yes, at the granted level |
| `after_only` | `after` is the **full stored record**, never a patch; no `before` | `before` only when derivable (section 5), otherwise `unknown` | "return to this version" always; "undo this event" only with a known or derived `before` |
| `id_only` | no `before`, no `after`; `changedFields` is an untrusted hint shown only | nothing; content is `none`; never record-value evidence, tested or not | no, until a read fills it ([03 §5](03-baselines-snapshots-stream-reconciliation.md#5-missing-baselines)) |

`occurredAt` may be at most 5 minutes in the future. `metadata` is at most 4096 bytes of canonical
JSON. Money values are decimal strings with a fixed scale (D9); integers above 2^53−1 are strings
([07 §4](07-auth-signatures-canonical-json-errors.md#4-number-profile-undo-num-1)).

**Privacy.** The server runs v1 `redact()` with the project's exclusions, the manifest's exclusions
and the always-prohibited names, whatever the connector already removed. Connector-reported
`redactedFields` are added, never subtracted.

### 2.1 Event provenance (D32)

Every event is stamped at ingest with the assurance of its capture mode for its resource
(`assurance.capture.<mode>` in the grant, [`$defs/grant`](schemas/manifest.schema.json)). An event
whose mode was conformance-tested at ingest is **tested**; any other event is **`event_provisional`**.
A valid signature proves who sent an event, not that its content is complete or that every change
is captured. The stamp never changes: events ingested before their mode passed conformance stay
provisional (D35).

What M6 conformance must prove for each capture mode:

- **`full`:** `before` is the complete committed stored state immediately before the change and
  `after` the complete committed state the change produced, both from the same committed change;
  an event is sent as `COMMITTED` only after the change committed; every write path of the
  resource emits exactly one event per change; order keys follow commit order; with a record
  `counter`, the version increases by exactly one per change.
- **`after_only`:** `after` is the complete committed stored state the change produced, read
  atomically with its order key; every write path emits an event; order keys follow commit order;
  the counter rule as for `full`.
- **`id_only`:** an event for every committed change of the resource, with the right `resourceId`,
  operation and order key, in commit order. This proves that a change happened at that key and
  nothing about values.

"Complete" means every stored field except those the manifest excludes or marks calculated.

| Area | Tested event | `event_provisional` |
|---|---|---|
| History | stored and shown | stored and shown, labelled "provisional: capture not conformance-tested" |
| Deduplication and ordering (sections 3 and 4) | all rules | exactly the same rules: deduplication, watermarks, stream ranges, jump and collision flags, using the order keys as reported |
| Privacy | server-side redaction | the same redaction; provisional status never relaxes privacy |
| Trusted record state (ResourceState) | `full` and `after_only` set it to `after` | never changes trusted state; the values are kept as **provisional state**, shown labelled |
| Record knowledge | `known` at the event's key | `provisional` when the record has provisional values newer than its trusted state |
| Deriving `before` (section 5) | from trusted state only | never derived from or across a provisional event |
| Restore planning | targets and `expected` values from trusted state | never a restore target, `expected` value or input to a derived plan; no acknowledgement overrides this ([04 §3](04-restore-levels-instructions-verification.md#3-instructions)) |
| Stream reconciliation | fills a missing range | fills a missing range (ranges record receipt, not trust); never voids one ([03 §4](03-baselines-snapshots-stream-reconciliation.md#4-instance-stream-reconciliation)) |

An `id_only` event, tested or not, never carries record values: it never sets trusted or
provisional state and is never a restore target. A tested `id_only` event above the trusted state's
key makes the record's knowledge `unknown`; a provisional one does the same, since it can only make
trust more cautious.

Examples: [`capture-full.json`](examples/capture-full.json),
[`capture-after-only.json`](examples/capture-after-only.json),
[`capture-id-only.json`](examples/capture-id-only.json).

## 3. Source event identity and deduplication

`sourceEventId` (1–200 printable ASCII characters) is **required** in v2 (D21) and unique per
(project, instance).

| Case | Outcome |
|---|---|
| Same id, same event digest | `200 {duplicate: true, eventId}`. Nothing is stored. |
| Same id, different digest | `409 SOURCE_EVENT_CONFLICT`. The original is kept. |
| Retry after `WRITE_NOT_CONFIRMED` | the same id resolves to one of the two rows above |

The event digest is defined in [07 §5](07-auth-signatures-canonical-json-errors.md#5-digests): it is
taken after defaults and server redaction and excludes `sourceEventId`, `idempotencyKey` and
`metadata` (D12). Two deliveries that differ only in a redacted value or in metadata are therefore
the same event. Deduplication records are kept 90 days, at least 30 (D11). There is no
deduplication across v1 and v2 routes ([06 §4](06-versioning-and-v1-compatibility.md#4-accepted-differences-between-v1-and-v2)).

## 4. Ordering

The manifest declares, per resource, `ordering: {stream: sequence|none, record: counter|monotonic|timestamp|none}`.
Each event carries `order: {sequence?, version?}` as decimal strings of at most 20 digits.

There are two independent trackers:

- **Stream tracker**, one per instance, when `stream: sequence`. It keeps the highest contiguous
  sequence and the set of missing ranges. The sequence covers **every resource of the instance**,
  so an order event and a product event advance the same stream. A missing range is an instance
  fact; it never marks a particular record as gapped.
- **Record tracker**, one per (instance, resource, resourceId). It keeps a watermark, the trusted
  state with its key, any provisional state, and a knowledge state: `unknown`, `known` (trusted
  state current at the watermark), `provisional` (newer values exist only as provisional state),
  `gapped` or `conflicted`.

**Restore safety never depends on watermarks.** Every write compares live values with `expected` at
the connector, and retries are governed by fences ([04 §6](04-restore-levels-instructions-verification.md#6-retry-fences-r1r7)).
Watermarks affect only history completeness and whether `before` can be derived.

`counter` means the record version increases by exactly 1 per change, so gaps are detectable.
`monotonic` only increases, so gaps are not detectable. `timestamp` and `none` give no gap
detection. These ordering kinds are separate from the `versionKind` used as verification evidence
([04 §5](04-restore-levels-instructions-verification.md#5-version-evidence)).

### 4.1 Classification

Each event is checked against these rules in order; the first match decides.

| # | Condition | Result |
|---|---|---|
| 1 | `sourceEventId` seen, same digest | duplicate |
| 2 | `sourceEventId` seen, different digest | `409 SOURCE_EVENT_CONFLICT` |
| 3 | a declared key is missing | `422 ORDER_KEY_MISSING` |
| 4 | a key is not a decimal string of at most 20 digits | `422 ORDER_KEY_INVALID` |
| 5 | stream: sequence already used by another `sourceEventId` | stored, flagged `SEQUENCE_REUSED`; the stream tracker does not change |
| 6 | stream: sequence > contiguous + 1 | stored; the missing range is added; instance health `stream_gap` |
| 7 | stream: jump > `orderJumpLimit` (10⁹) | stored, flagged `ORDER_KEY_JUMP`; the tracker does not move until an owner or an admin with step-up accepts the jump and re-bases it (D23) |
| 8 | record: version < watermark | stored as `stale`; known state unchanged; with `after_only`, `before` is unknown |
| 9 | record: version = watermark, same digest as the event that set it | stored as an alias of that event, not shown as a second change |
| 10 | record: version = watermark, different content | stored, flagged `ORDER_KEY_COLLISION`; the record becomes `conflicted` until a higher version or an admitted snapshot record |
| 11 | record (`counter`): version > watermark + 1 | applied; the record becomes `gapped` |
| 12 | record: jump > limit | as rule 7, for that record only |
| 13 | otherwise | applied; the watermark advances |

"Applied" advances the watermark for every event, tested or provisional. Only a tested `full` or
`after_only` event also updates trusted state (section 2.1).

## 5. Deriving `before` for after-only events

`before` is derived only when the event is tested, the record is `known` (its trusted state is
current at the preceding key) and one of these holds:

- the resource has a record `counter` and this version is exactly watermark + 1. Stream ranges then
  do not matter; or
- the resource has only stream ordering, and no `open` or `lost` stream range lies between the
  record's baseline or previous event and this event
  ([03 §4](03-baselines-snapshots-stream-reconciliation.md#4-instance-stream-reconciliation)).

`monotonic`, `timestamp` and `none` never allow derivation. Example with two resources in one
instance: [`stream-gap-product-order.json`](examples/stream-gap-product-order.json).
