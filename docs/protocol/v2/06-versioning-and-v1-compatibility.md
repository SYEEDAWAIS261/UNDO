# 06. Versioning and v1 compatibility

Status: proposed (M0). Governs every milestone.

## 1. Versions

- Protocol versions are `major.minor`: `1.0` (current) and `2.0` (this specification).
- `/api/v1/*` is protocol 1.0 forever, with unchanged semantics. v2 is added at `/api/v2/*`.
- A v2 instance's protocol is pinned at registration and signed on every request
  ([07 §2](07-auth-signatures-canonical-json-errors.md#2-v2-signatures)).
- **2.x minor versions** may only add optional fields, codes or capabilities. Receivers MUST ignore
  unknown optional fields. An unknown capability value is treated as `unsupported`; an unknown
  fence is treated as `none`.

## 2. What stays exactly as it is

- v1 routes, request and response shapes, error envelope and codes.
- `v1=` signatures, headers, the 300-second window and nonce rules.
- The v1 restore instruction (including `accepts`), v1 verification, the v1 ledger, re-lease after
  lease expiry, and `FAILED / NO_RESULT` after an hour of silence.
- v1 `idempotencyKey` and the v1 `canonicalJson` used for v1 payload hashes.
- The v1 JSON parser on v1 routes ([section 4](#4-accepted-differences-between-v1-and-v2), item 2).
- SDK 1.0.0-rc.2 needs no change and keeps talking v1 to `cin_legacy`.

## 3. How v1 and v2 live side by side

- **Signatures.** v1 routes accept only `v1=`; v2 routes accept only `v2=`. Neither can be replayed
  against the other.
- **Keys.** Existing keys are `legacy` mode and cannot call v2 (`403 CREDENTIAL_MODE_NOT_ALLOWED`).
  New v2 keys are `single_instance` or `multi_instance` and cannot authenticate on any v1 route, read
  or write (`403 PROTOCOL_DOWNGRADE_REFUSED`, D28).
- **Legacy instance.** Everything v1 creates belongs to `cin_legacy`. `Project.integrationType`, the
  single webhook endpoint per project and per-project `Integration` uniqueness stay valid for it; v2
  adds per-instance equivalents in M1.
- **Required M1 guard.** v1 `PUT /integrations` deletes SDK-registered resources missing from its
  list (`deleteMany({source: 'sdk', $nin})`). M1 MUST scope that delete to `cin_legacy`, so a v1 SDK
  can never delete v2 resources.
- **Required M1 guard in the signature path.** The v1 signature check MUST refuse credentials whose
  mode is not `legacy` on every v1 route, read or write, with `403 PROTOCOL_DOWNGRADE_REFUSED` (D28).
  That code is new on v1 routes, but only keys created for v2 can receive it; no such key exists
  before M1.
- These two guards are the only changes to v1 code paths that v2 requires. Neither changes anything a
  legacy key or SDK 1.0.0-rc.2 can observe.
- **Policies.** v2 restore policies apply to `cin_legacy` only through `restore.applyToLegacy`
  (default off), which can only block new legacy restores and never changes the v1 runtime
  ([04 §2](04-restore-levels-instructions-verification.md#2-legacy-v1-mapping)).
- **Guarantees.** v1 restores are shown in v2 views as `legacy_unverified`. The v1 dashboard is
  unchanged (D27).

## 4. Accepted differences between v1 and v2

None of these requires changing v1.

1. **Retry after lease expiry.** v1 re-sends a write after a lease expires, the unfenced retry that
   v2 forbids. Kept: legacy is labelled `legacy_unverified`, v2 claims nothing for it, and
   `restore.applyToLegacy` can only block new restores. The risk already exists today.
2. **JSON input.** The v1 route parser (Express `express.json`) accepts invalid UTF-8 (replaced with
   U+FFFD), duplicate keys (last wins), lone surrogates, rounds integers above 2^53−1, and parses
   `1e400` as Infinity. v2 refuses all of these (J1–J6,
   [07 §3](07-auth-signatures-canonical-json-errors.md#3-json-input-rules-j1j6)). The same body can
   therefore be accepted on v1 and refused on v2. Changing v1 would change v1 behaviour, so it is a
   separate decision outside M0 (DF6). Whether later v1 steps refuse an Infinity value was not
   verified.
3. **Deduplication.** v1 (`idempotencyKey` with v1 `canonicalJson`) and v2 (`sourceEventId` with
   RFC 8785) do not deduplicate against each other. A connector that switches routes mid-stream can
   record the same change twice in history, never write twice. Rule: switch at a snapshot boundary.
4. **Paths.** v1 accepts all-digit object keys in paths and normalises them like array indexes. v2
   treats an object with an all-digit key as one value and refuses all-digit path segments (D10).
   v1 diffs are unchanged.
