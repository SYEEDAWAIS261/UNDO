# 08. Health and capability reporting

Status: proposed (M0). Implemented by M5.

## 1. Heartbeat

`POST /api/v2/connectors/:instanceId/heartbeat`, every `policy.heartbeatSeconds` (default 60).
Schema: [`schemas/heartbeat.schema.json`](schemas/heartbeat.schema.json). The body carries counts and
codes only, never payloads or free text: `manifestDigest` (the value returned at the last
registration, echoed unchanged), `status` (`ok` or `degraded`), queue depth, `lastEventAt`, error
counts by code, and status codes such as `SNAPSHOT_RUNNING`.

## 2. Health states

Computed by the server:

| State | When |
|---|---|
| `healthy` | heartbeats arrive and nothing below applies |
| `degraded` | reported by the connector, or derived from verification or signature failure rates |
| `stale` | three heartbeats missed |
| `stream_gap` | the instance stream has an `open` range ([03 §4](03-baselines-snapshots-stream-reconciliation.md#4-instance-stream-reconciliation)) |
| `drifted` | the heartbeat's `manifestDigest` differs from the one granted; new restores for the instance pause until it re-registers |
| `no_credential` | every key that could act for the instance is revoked |
| `revoked` | the instance was revoked |
| `incompatible` | the instance's protocol is below the project's `protocol.minVersion` |

Health never changes stored history and never upgrades a capability. Leased steps keep their own
rules in every state ([04 §9](04-restore-levels-instructions-verification.md#9-step-state-machine)).

## 3. Capability and assurance reporting

The project's connection page shows, per instance and resource, the granted capture modes,
snapshot kinds, ordering, restore level, conditional write, retry fence, version kind and read
consistency, each with its assurance, using the grant's own names and values
([`$defs/grant`](schemas/manifest.schema.json), [01 §3](01-identity-registration-credentials.md#3-capability-negotiation)):
`conformance_tested` is shown as **tested**, `declared` as **declared only**, and `none` for the
legacy instance. In particular it shows:

- for each granted capture mode, the value of `assurance.capture.full`,
  `assurance.capture.after_only` and `assurance.capture.id_only`. Events of a declared-only mode are
  `event_provisional`: they never become trusted state and are never restore targets (D32);
- for each granted snapshot kind, the value of `assurance.snapshots.point_in_time` and
  `assurance.snapshots.enumeration`. Snapshots of a declared-only kind stay provisional; after the
  kind is tested, a new complete snapshot is needed (D29, D35);
- for every other granted capability (levels, fences, version kind, read guarantees), whether it is
  tested or declared only;
- **what is missing:** for each mode, snapshot kind or restore that cannot be trusted, the exact
  assurance that is missing, by grant path, for example `assurance.capture.after_only: declared`,
  `assurance.snapshots.enumeration: declared`, `assurance.version: declared` (an `enumeration`
  snapshot also needs a tested `store_counter` or `commit_position`), or `assurance.reads.byId:
  declared`;
- per record, whether restores can be planned (trusted state current at the watermark, 04 §3), and
  which earlier steps still require an acknowledgement and which lapse conditions of R10a are not
  yet met;

- whether automatic or one-click retry is available (only with a conformance-tested fence and
  conformance-tested reads, R8);
- for each read guarantee, whether it is conformance-tested; until it is, no restore on that
  resource can be verified, proved not applied or found diverged from a read (D29);
- for each restore outcome, whether it is connector-reported or independently verified;
- the write-attempt limit (R12b) and the reconcile deadline, measured from the first write lease
  (R12c);
- whether stream ranges can be voided (only with conformance-tested `per_event` allocation, D8);
- for `platform_idempotency`, the retention, the absolute not-after enforcement, clock skew and
  processing bound, the in-flight behaviour, and the retry window they imply (R7);
- for the legacy instance, `legacy_unverified` with its fixed explanation
  ([04 §2](04-restore-levels-instructions-verification.md#2-legacy-v1-mapping)).
