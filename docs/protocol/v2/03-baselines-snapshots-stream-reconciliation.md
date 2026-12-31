# 03. Baselines, snapshots and stream reconciliation

Status: proposed (M0). Implemented by M3.

There are two different kinds of knowledge, repaired by two different mechanisms:

- **Record state knowledge**, per record: what the server knows the record held, and at which order
  key. Only trusted record state (ResourceState) counts: it comes from tested events
  ([02 §2.1](02-capture-dedup-ordering.md#21-event-provenance-d32)) and from admitted snapshots.
  Repaired by **baselines** (snapshot admission).
- **History completeness**, per instance stream: whether every change event was received. Repaired
  only by **stream reconciliation**.

A snapshot of one resource can never close a missing stream range, because the missing sequence
number may belong to any resource of the instance.

## 1. [v1] Current baselines

v1 keeps a lazy baseline: `saveBaseline` stores the first `before` seen for a record. This stays
unchanged for the legacy instance.

## 2. Snapshots

```
POST /api/v2/snapshots                     snapshot-start.schema.json   -> {snapshotId, expiresAt}
PUT  /api/v2/snapshots/:id/pages/:seq      snapshot-page.schema.json    -> pageAck
GET  /api/v2/snapshots/:id                 -> {status, lastAcceptedSeq, lastCursorOut, records}
POST /api/v2/snapshots/:id/complete        snapshot-page.schema.json#/$defs/complete
```

Scope `snapshots:write`.

- **Consistency.** `point_in_time`: the platform read every record at one consistent moment, given
  as `sourceAsOf.sequence`. `enumeration`: each record was read at its own moment, with its own
  `order.version` when the resource has a record version; there is **no guarantee across records**.
- **Start.** The server records the stream tracker position and the time.
- **Pages.** Numbered from 1. Seq must be exactly lastAccepted + 1, otherwise
  `409 SNAPSHOT_SEQUENCE_GAP`. `cursorIn` must equal the previous page's `cursorOut`, otherwise
  `409 SNAPSHOT_CURSOR_MISMATCH`; page 1 has `cursorIn: null`. Cursors are opaque and at most 1024
  characters. The same page sent again is idempotent; different content for an accepted seq is
  `409 SNAPSHOT_PAGE_CONFLICT`. At most 1000 records per page.
- **Acknowledgement.** Each accepted page returns `pageDigest` and `chainDigest`, computed by the
  server ([07 §5](07-auth-signatures-canonical-json-errors.md#5-digests)). The connector never
  computes them.
- **Resume.** After a crash the connector calls `GET` and continues at `lastAcceptedSeq + 1` with
  `cursorIn` set to `lastCursorOut`.
- **Staging.** Pages are **staged, never applied**. Nothing in them changes known state until the
  snapshot completes. A snapshot idle for 24 hours or open for 7 days expires
  (`410 SNAPSHOT_EXPIRED`) and its staged data is discarded (D22). An incomplete snapshot is never
  trusted.
- **Completion.** `{pages, records, lastCursor, sourceCount?}`. The server checks that `pages`
  equals the last accepted seq, that page had `last: true`, `records` equals the staged total and
  `lastCursor` equals the last `cursorOut`. Otherwise `422 SNAPSHOT_INCOMPLETE` and the snapshot
  stays open. A `sourceCount` mismatch fails a `point_in_time` snapshot and adds the notice
  `COUNT_MISMATCH` to an `enumeration`.
- **No inference.** No snapshot infers deletions, creates events, or overrides newer known state.

## 3. Admission (baseline repair)

Admission turns a staged snapshot record into trusted record state. **Only a snapshot whose reads
are conformance-tested can be admitted** (D29). Every other completed snapshot stays **provisional**
(section 3.4). The staging, paging, cursor, resume and completion rules of section 2 are the same
for both.

### 3.1 Trust conditions

A completed snapshot is eligible for admission only when all of these hold:

1. its consistency kind has assurance `conformance_tested` in the resource's grant
   (`assurance.snapshots.point_in_time` or `assurance.snapshots.enumeration`,
   [`$defs/grant`](schemas/manifest.schema.json));
2. for `enumeration`: the resource has a record version whose `versionKind` is `store_counter` or
   `commit_position` with assurance `conformance_tested`, and every record carries that version;
3. the completion checks of section 2 passed.

Otherwise every record of the snapshot is stored `baseline_provisional` (section 3.4).

### 3.2 What M6 conformance must prove

For `point_in_time`:

- **one moment:** with writes running during the snapshot, every page reflects exactly the committed
  state of one moment;
- **correct position:** `sourceAsOf` is that moment's stream position: every event with a sequence at
  or below it is reflected in the pages, and no event above it is;
- **resume:** resuming from a cursor continues the same moment, or the connector fails the snapshot
  explicitly; it never mixes moments silently;
- **count:** a reported `sourceCount` counts that same moment.

For `enumeration`:

- **atomic records:** each record's state and version are read together, in one read of committed
  state;
- **trusted version:** the version is a conformance-tested `store_counter` or `commit_position`
  ([04 §5](04-restore-levels-instructions-verification.md#5-version-evidence));
- **resume:** a record read again after resuming carries its current version, so duplicates resolve by
  version.

For both: records are the complete committed stored state, not projections or uncommitted data,
apart from fields the manifest excludes or marks calculated.

Neither kind proves that an enumeration found every record, so **no snapshot, trusted or provisional,
ever establishes that a record was absent.**

### 3.3 Admitting records of a trusted snapshot

At completion each staged record is checked against the record watermark **at that moment**:

| Snapshot | Admitted as trusted baseline when | Otherwise |
|---|---|---|
| `point_in_time` | no event for that record with sequence > `sourceAsOf` has been applied, and, where the resource has record versions, its version is not below the watermark | `superseded`: newer events keep priority |
| `enumeration` | its version ≥ the watermark | `superseded` |

Duplicate ids within one snapshot: the higher version wins.

Admitting record r at key K:

- re-establishes **r's** state at K and clears r's `gapped` and `conflicted` states;
- lets later events of r derive `before` again, subject only to stream ranges **after** K;
- makes stream ranges at or below K irrelevant **for r only**;
- **never changes the history status of any stream range.**

Events for r with sequence at or below `sourceAsOf` that arrive later are stored as history and are
stale for state.

An **instance checkpoint** is a set of trusted `point_in_time` snapshots, one for every resource with
stream ordering, at one shared `sourceAsOf`. It repairs state for every record of the instance. It
still does not change any range's history status: a lost event stays lost.

### 3.4 Provisional snapshots

The records of a snapshot that fails section 3.1, including every `enumeration` without trusted
record versions (D25), are stored as `baseline_provisional`. History shows them labelled
"provisional: connector reads not conformance-tested". A provisional record never:

- becomes trusted record state, or changes a record's knowledge state (`unknown`, `gapped` and
  `conflicted` stay as they are);
- is used to derive `before`;
- establishes that a record was absent;
- closes, voids or resolves an instance stream range, or makes a range irrelevant for any record;
- serves as evidence for any restore conclusion, positive or negative.

Snapshot records of any kind are never verify evidence; restore conclusions come only from write
results and verify reads ([04 §7](04-restore-levels-instructions-verification.md#7-retry-rules-r8r12)).

### 3.5 After conformance (D35)

Provisional snapshots and provisional events are never promoted, by sampling, re-reading part of
the data or any other means. Once M6 conformance succeeds, trusted state for a resource is
established only by:

- a **new, complete** snapshot under the tested kind. Its assurance is evaluated when the snapshot
  starts and must still hold at completion; every completion check of section 2 and every
  admission rule of section 3.3 applies; or
- for a record that changes afterwards, a tested `full` or `after_only` event, whose `after` is the
  complete record (02 §2.1).

Provisional snapshots and events stay in history as reference data, labelled provisional. The new
snapshot uses the same staged, resumable paging and can be taken one resource at a time; once a
record is admitted, tested events keep it current incrementally, without further snapshots.

## 4. Instance stream reconciliation

Each missing range has a history status: `open` → `filled`, `voided` or `lost`.

| Transition | How | Condition |
|---|---|---|
| `open` → `filled` | the missing events arrive | none |
| `open` → `voided` | `POST /api/v2/streams/reconcile` with `disposition: not_events` ([schema](schemas/stream-reconcile.schema.json)) | the manifest declares `stream.allocation: per_event` (every sequence number is given to exactly one recorded event) **and** that claim is conformance-tested (D8). Otherwise `422 STREAM_VOID_UNSUPPORTED`. |
| `open` → `lost` | `disposition: unrecoverable`, or still open 24 hours after it was detected (D24) | permanent; history shows "history may be incomplete here" |

Any received event fills a missing range, tested or provisional: ranges record receipt, not trust.
A provisional event never voids a range.

While a range is `open` or `lost`, `before` is not derived for an after-only event of a record whose
previous event or baseline lies before the range, unless the record has a `counter`
([02 §5](02-capture-dedup-ordering.md#5-deriving-before-for-after-only-events)).

## 5. Missing baselines

| Situation | Behaviour |
|---|---|
| `after_only`, record knowledge `unknown` | a tested event: `after` becomes trusted state; a provisional event: `after` is provisional state only and knowledge stays `unknown`. Either way `before: unknown`; undoing this event is refused with `422 BASELINE_MISSING`; "return to this version" is allowed only when that version is trusted state; for a provisional event it is refused with `422 BASELINE_MISSING` (04 §3) |
| `id_only`, record `unknown`, connector declares `read: true` | the server queues a `read` instruction. Its result fills `after` only if its order key equals the event's key and the read guarantee is conformance-tested; otherwise it becomes a baseline record, admitted by the rules of section 3 or kept provisional. |
| `id_only` without `read` | history only; restore is refused before approval with `422 RESTORE_UNSUPPORTED` |
| `full` event, record `unknown` | a tested event: `before` becomes the trusted baseline and `after` trusted state (v1-compatible); a provisional event: both are provisional state only |

Worked example with a product and an order resource sharing one stream:
[`stream-gap-product-order.json`](examples/stream-gap-product-order.json).
