# 07. Authentication, signatures, canonical JSON and errors

Status: proposed (M0) for v2; section 1 describes current v1 behaviour. Implemented by M1 (input
rules, signatures) and M2 (digests).

## 1. [v1] Signatures

HMAC-SHA256, lower-case hex, prefix `v1=`, over lines joined by `\n`:

- request: `undo-request-v1`, METHOD in upper case, path with the query exactly as sent, timestamp
  (seconds), nonce, `sha256hex(body)`;
- webhook: `undo-webhook-v1`, deliveryId, timestamp, `sha256hex(body)`;
- webhook response: `undo-webhook-response-v1`, deliveryId, timestamp, `sha256hex(body)`.

Headers `x-undo-key`, `x-undo-timestamp`, `x-undo-nonce`, `x-undo-signature`, `x-undo-delivery`. The
timestamp must match `^\d{1,12}$` and be within ±300 seconds inclusive. The nonce must match
`^[\w-]{16,64}$` and is stored, unique per (credential, nonce), only after the signature is valid.
An empty body hashes as `sha256("")`. Comparison is timing-safe. The server hashes the raw request
bytes. Vectors: `tests/conformance/vectors/signing.v1.json`.

## 2. v2 signatures

Two headers are added and signed: `x-undo-protocol` and `x-undo-instance`.

```
request:          undo-request-v2 \n METHOD \n path+query \n timestamp \n nonce \n protocol \n instance line \n sha256hex(body)
webhook:          undo-webhook-v2 \n deliveryId \n timestamp \n protocol \n projectId \n instanceId \n sha256hex(body)
webhook response: undo-webhook-response-v2 \n deliveryId \n timestamp \n protocol \n instanceId \n sha256hex(body)
```

Prefix `v2=`. The instance line is `cin_<id>`, or `register:<instanceKey>` on the registration route
only ([01 §2](01-identity-registration-credentials.md#2-registration-bootstrap)). Signing the
protocol and the instance stops header-stripping downgrades and cross-instance replay. Timestamp and
nonce rules are those of v1; nonces are kept at least twice the clock window. The v1 webhook
protections carry over unchanged: private-address guard, 1 MB response cap, total timeout, signed
response required. Vectors: `tests/conformance/vectors/signing.v2.proposed.json`.

## 3. JSON input rules (J1–J6)

**Enforcement point: the server.** v2 routes MUST NOT use Express `express.json`, which accepts
invalid UTF-8, duplicate keys, lone surrogates, rounded integers and Infinity
([06 §4](06-versioning-and-v1-compatibility.md#4-accepted-differences-between-v1-and-v2)). They
read the raw body, verify the signature over the raw bytes first (as v1 does), then run one strict
scanning pass written for `packages/shared` with no new dependency (M1). A failure after a valid
signature still uses up the nonce.

| Rule | Check | Error (`400`) |
|---|---|---|
| J1 | bytes decoded as UTF-8 with a fatal decoder (`TextDecoder('utf-8', {fatal: true, ignoreBOM: true})`); a byte-order mark is refused; a charset other than UTF-8 is refused; a `Content-Encoding` other than `identity` is refused before the body is read, because a body is never decompressed (the signature covers the bytes as sent) | `INVALID_JSON` |
| J2 | RFC 8259 grammar; one top-level **object**; nothing after it; no comments, trailing commas or raw control characters in strings | `INVALID_JSON` |
| J3 | strings and keys, after unescaping, contain no lone surrogate (escaped or raw) | `LONE_SURROGATE` |
| J4 | no duplicate key in an object, compared after unescaping (`"a"` and `"\u0061"` are the same key) | `DUPLICATE_KEY` |
| J5 | every number token passes UNDO-NUM-1 (section 4), checked on the token text | `INVALID_NUMBER`, `NUMBER_OUT_OF_RANGE` |
| J6 | nesting depth of the whole body at most 40, counting every object and array, with the body itself at depth 1; keys `__proto__`, `constructor` and `prototype` refused anywhere | `TOO_DEEP`, `FORBIDDEN_KEY` |

Record values (`before`, `after`, snapshot `state`, `record`, change `value` and `expected`) must
also pass v1 `serialize`, which accepts at most 33 nested objects or arrays (a record nested
deeper is refused with `TOO_DEEP`). **Counting convention:** a value's depth is the number of
objects and arrays that contain it, the body itself counting as 1; a record of 33 containers inside
an envelope that puts the record at depth k + 1 reaches depth k + 33. The envelope offsets k are:

| Body | Where the record sits | k | Deepest depth with a 33-container record |
|---|---|---|---|
| capture event | `events[] > event > before / after` | 3 | 36 |
| snapshot page | `records[] > record > state` | 3 | 36 |
| restore instruction | `record` / `changes[] > change > value` / `changes[] > change > expected > value` | 1 / 3 / 4 | 34 / 36 / 37 |
| restore result | `result > record` / `result > before, after > {field} > value` | 2 / 4 | 35 / 37 |
| verify result | `reads[] > read > record` / `reads[] > read > entries > {field} > value` | 3 / 5 | 36 / 38 |

Every case stays within the body limit of 40. Vectors: `depth-40`, `depth-41` (objects only),
`depth-40-mixed-objects-and-arrays`, `depth-41-mixed-objects-and-arrays`,
`capture-record-33-levels-accepted` and `capture-record-34-levels-refused` in
`tests/conformance/vectors/json-input.v2.proposed.json`.

`details` gives only the JSON pointer of the failure, never the value. Node's JSON reviver
`context.source` exposes a number's token text but cannot see duplicates or surrogates, so it is not
sufficient on its own. J1–J4 are the I-JSON (RFC 7493) input requirements that RFC 8785 relies on;
J5 and J6 are UNDO rules. Vectors: `tests/conformance/vectors/json-input.v2.proposed.json`.

## 4. Number profile (UNDO-NUM-1)

**RFC 8785 itself** requires I-JSON input and converts every number to an IEEE-754 double, written
with the ECMAScript number-to-string rules. It accepts `1e30` (written `1e+30`) and
`9007199254740992`. I-JSON only *recommends* avoiding integers outside ±(2^53−1). That limit is
**not** an RFC 8785 requirement.

**UNDO-NUM-1** is UNDO's stricter profile, applied to every v2 body and every stored value:

1. The token follows the RFC 8259 grammar; `01`, `1.`, `+1`, `.5`, `0x10` and `NaN` are refused
   (`INVALID_NUMBER`).
2. The value is the token rounded to the nearest double.
3. Refused with `NUMBER_OUT_OF_RANGE`: a value that is not finite; a non-zero token that rounds to 0;
   |value| > 9007199254740991. Above 2^53 every double is a whole number, so this one rule covers
   integer and exponent forms alike (`9007199254740992`, `1e20`, `1E30`).
4. `-0` is accepted, and canonicalised and stored as `0`. Decimal and exponent forms are accepted;
   decimals are rounded as doubles (`9007199254740991.4` becomes `9007199254740991`).

**Money and identifiers.** Money is a decimal string with a fixed scale per field (`"19.90"`) plus a
separate currency field, or an integer of minor units within range; never a float. UNDO compares
strings exactly, so `"19.9"` and `"19.90"` differ. A field may declare
`fields.types: {"price": {"type": "decimal", "scale": 2}}`, which the server then enforces
(`422 VALUE_FORMAT_INVALID`, D9). Large identifiers are strings. A restore writes back exactly the
stored representation; converting it to the platform's type is the connector's job.

Vectors: `tests/conformance/vectors/numbers.v2.proposed.json`.

## 5. Digests

**Connectors never compute digests.** The server computes them and returns them; connectors store
and echo them unchanged.

### 5.1 Canonical JSON

RFC 8785 applied to a value that passed J1–J6: keys sorted by UTF-16 code units, recursively; array
order kept; numbers in ECMAScript form; strings escaped only for `"`, `\` and U+0000–U+001F (using
`\b \f \n \r \t` where they exist, otherwise `\u00xx`); `/`, U+2028 and non-ASCII written as
themselves; no Unicode normalisation. This is not v1 `canonicalJson`, which lists integer-like keys
first; v1 keeps its own function for its own hashes. Vectors:
`tests/conformance/vectors/canonical-json.v2.proposed.json`.

### 5.2 Formula and inputs

```
digest(type, value) = "sha256:" + lowercase hex( SHA-256( UTF-8( "undo-digest-v2\n" + type + "\n" + JCS(value) ) ) )
```

The type name keeps digests of different kinds apart.

| Type | Value hashed | Excluded |
|---|---|---|
| `event` | `{instanceId, resource, resourceId, operation, capture, order, before?, after?, changedFields?, actor?, occurredAt, status, redactedFields?, resourceLabel?}` after schema defaults (`status` `PENDING` when omitted) and after server redaction | `sourceEventId`, `idempotencyKey`, `metadata` (D12) |
| `instruction` | the instruction | `digest`, `lease`, `deadline`, `requestedBy`, `approvedBy` |
| `group` | `{groupId, failurePolicy, steps: [{step, instanceId, dependsOn (sorted), instructionDigest}] sorted by step}` | status and leases |
| `manifest` | the validated manifest, `x-*` keys included | none |
| `grant` | one resource's granted capability set and its assurance | labels, `x-*` keys |
| `snapshot-page` | `{snapshotId, seq, cursorIn, cursorOut, records (after redaction, in the order sent), last}` | none |
| `snapshot-chain` | `{prev, page}`, starting from `prev: "sha256:"` | none |

## 6. Connector encoding contract

The server enforces J1–J6; connectors must not send anything else. Connectors decode only UNDO's
own signed output, which already conforms.

**Node.** Encode with `JSON.stringify` of plain data that already passed v1 `serialize`, which
refuses NaN, Infinity, binary values and forbidden keys and turns bigints into strings. Send
integers above 2^53−1 as strings. Verify signatures over the raw body before parsing.

**PHP.** Observed with PHP 8.3.6: `json_decode` refuses invalid UTF-8, lone surrogates and a BOM, but
accepts duplicate keys (last wins), turns `1e400` into INF and `1e-400` into 0.0, and keeps
integers above 2^53−1. So PHP decoding is not validation, and the server is the only enforcement
point.

- Inbound: verify the signature first, then `json_decode($body, false, 512, JSON_THROW_ON_ERROR)`, so
  objects stay `stdClass`. `assoc = true` is forbidden for protocol data: it turns `{}` into `[]`
  and `{"0":…,"1":…}` into a list when encoded again. `JSON_BIGINT_AS_STRING` is forbidden: it
  silently turns numbers into strings.
- Outbound: `json_encode` with `JSON_THROW_ON_ERROR`; never `JSON_INVALID_UTF8_IGNORE` or
  `JSON_INVALID_UTF8_SUBSTITUTE`; objects as `stdClass`, including empty ones (`(object)[]`);
  integers above 2^53−1 as strings; finite floats only; `serialize_precision = -1` checked at
  start-up, because a value such as 14 encodes `0.1 + 0.2` as `0.3`. Never depend on the int/float
  distinction: `1E3` decodes as a float and `3.0` may arrive as `3`.

## 7. Errors

The v1 envelope is unchanged: `{success: false, error: {code, message, details?, requestId}}`, with
fixed messages chosen by code. [`schemas/error.schema.json`](schemas/error.schema.json) lists every
code a connector can receive on signed v1 and v2 connector routes, with its HTTP status, retry class
and the protocol version that introduced it, in `x-undo-errors`:

| Class | What the client does |
|---|---|
| `same` | send the identical request again after `Retry-After` (same ids; a new nonce and timestamp) |
| `fix` | correct the request, then send it with a new nonce |
| `resume` | call `GET` and continue from what it returns |
| `restart` | start a new snapshot; nothing from the old one was trusted |
| `stop` | do not retry |

A write that may have happened is never an error to retry. It is reported as result status
`indeterminate` and handled by verify
([04 §9](04-restore-levels-instructions-verification.md#9-step-state-machine)).

v1 codes a connector can receive on signed connector routes, unchanged: `VALIDATION_ERROR`,
`INVALID_JSON`, `PAYLOAD_TOO_LARGE`, `TOO_MANY_FIELDS`, `INVALID_FIELD_NAME`, `INVALID_RECORD`,
`INVALID_CURSOR`, `SIGNATURE_REQUIRED`, `INVALID_NONCE`, `TIMESTAMP_OUT_OF_RANGE`, `REPLAY_DETECTED`,
`INVALID_CREDENTIALS`, `INVALID_SIGNATURE`, `CREDENTIAL_REVOKED`, `CREDENTIAL_EXPIRED`,
`PROJECT_DELETED`, `PROJECT_SUSPENDED`, `INSUFFICIENT_SCOPE`, `NOT_FOUND`, `IDEMPOTENCY_KEY_REUSED`,
`LEASE_LOST`, `NOT_EXECUTING`, `USAGE_LIMIT_EXCEEDED`, `PLAN_LIMIT_REACHED`, `PLAN_FEATURE_REQUIRED`,
`RATE_LIMITED`, `SERVER_BUSY`, `DATABASE_UNAVAILABLE`, `WRITE_NOT_CONFIRMED`, `SECRET_UNAVAILABLE`,
`INTERNAL_ERROR`. Account and dashboard routes are out of scope. v1 `VALIDATION_ERROR` is a 400 whose
`details` is an array.

Codes added by v2: `PROTOCOL_UNSUPPORTED`, `PROTOCOL_DOWNGRADE_REFUSED`, `INSTANCE_FORM_INVALID`,
`INSTANCE_KEY_MISMATCH`, `INSTANCE_UNKNOWN`, `INSTANCE_MISMATCH`, `INSTANCE_REVOKED`,
`INSTANCE_KEY_CONFLICT`, `INSTANCE_LIMIT_REACHED`, `CREDENTIAL_MODE_NOT_ALLOWED`,
`CAPABILITY_NOT_GRANTED`, `POLICY_VIOLATION`, `MANIFEST_INVALID`, `DUPLICATE_KEY`, `LONE_SURROGATE`,
`INVALID_NUMBER`, `NUMBER_OUT_OF_RANGE`, `FORBIDDEN_KEY`, `TOO_DEEP`, `VALUE_FORMAT_INVALID`,
`SOURCE_EVENT_CONFLICT`, `ORDER_KEY_MISSING`, `ORDER_KEY_INVALID`, `SNAPSHOT_SEQUENCE_GAP`,
`SNAPSHOT_CURSOR_MISMATCH`, `SNAPSHOT_PAGE_CONFLICT`, `SNAPSHOT_INCOMPLETE`, `SNAPSHOT_EXPIRED`,
`STREAM_VOID_UNSUPPORTED`, `BASELINE_MISSING`, `RESTORE_UNSUPPORTED`, `LEGACY_NOT_GROUPABLE`,
`GROUP_CYCLE`, `ACKNOWLEDGEMENT_REQUIRED`, `LEASE_SUPERSEDED`, `RESULT_DIGEST_MISMATCH`,
`EVIDENCE_INVALID`. On v2 routes `INVALID_JSON` (already a v1 code) also covers rules J1 and J2.

Notices and step codes (not HTTP errors): `ORDER_KEY_JUMP`, `SEQUENCE_REUSED`,
`ORDER_KEY_COLLISION`, `COUNT_MISMATCH`, `CONCURRENT_CHANGE_SUSPECTED`, `VERIFIED_BY_RECONCILIATION`,
`RECONCILE_DIVERGED`, `PARTIALLY_APPLIED`, `CALCULATED_FIELD_STORED`, `VERIFICATION_FAILED` (as in
v1, the failure code recorded on a step), `NOTHING_RESTORED`, `FENCE_REQUIRES_ATOMIC_LEVEL` and the
other downgrade reasons of [01 §3](01-identity-registration-credentials.md#3-capability-negotiation),
`CONNECTOR_REPORTED` (an outcome taken from the connector's report, not independently verified),
`REPORTED_NOT_VERIFIED`, `REPORT_CONTRADICTED`, `DEADLINE_PASSED`, `VERIFY_INCONCLUSIVE`,
`RETRY_LIMIT_REACHED`, and the v1 conflict and failure codes.

**Definitive refusals** (R12a) are result status `unsupported` with any code, and status `failed`
with one of `NO_HANDLER`, `RECREATE_UNSUPPORTED`, `UNSAFE_PATH`, `PRIVACY_NEEDS_NEWER_SERVER`,
`PROTECTED_FIELD` or `CALCULATED_STORED` (all existing v1 handler codes). The conflict codes
`LIVE_VALUE_CHANGED`, `CHANGED_DURING_RESTORE`, `RECORD_MISSING`, `RECORD_EXISTS` and
`UNIQUE_CONFLICT`, and `HANDLER_EXCEPTION`, are not definitive.
