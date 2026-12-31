# 01. Identity, registration and credentials

Status: proposed (M0). Implemented by M1 (identity, credentials) and M5 (negotiation).

## 1. Connector and instance identity

| Concept | [v1] | [v2] |
|---|---|---|
| Connector type | none. The SDK user-agent is sent but not stored. | `connector.id`: a publisher-chosen reverse-DNS name such as `org.example.shopcart`. Stored; the server never branches on it. |
| Connector version | none | `connector.version` (semver) and `connector.runtime` `{language, name, version}` |
| Running installation | the project itself | an **instance** `cin_<24 lowercase letters or digits>`, assigned by the server at registration |
| Stable install key | none | `instanceKey`: generated once by the connector and persisted. An **identifier, not a secret**: it grants nothing. |
| Resource name | unique per project | unique per (project, instance, resource) |

**Legacy instance.** Every project has one implicit instance, `cin_legacy`. It owns everything
created through v1: `PUT /integrations`, v1 events, v1 restores and v1 webhooks. v1 code paths only
ever touch it. It never appears as a v2 instance and cannot be registered.

The instance of a request always comes from the signed `x-undo-instance` header and must belong to
the project of the credential. The project always comes from the credential, as in v1.

## 2. Registration bootstrap

`x-undo-instance` has two forms. Each is valid on exactly one kind of route; anything else is
refused with `400 INSTANCE_FORM_INVALID`.

| Form | Valid on | Signed instance line |
|---|---|---|
| `register:<instanceKey>` | `POST /api/v2/connectors/register` only | the same text |
| `cin_<id>` | every other v2 route | the same text |

`instanceKey` matches `^[A-Za-z0-9_-]{22,64}$` (a UUID qualifies). The key in the header MUST equal
`body.instanceKey`, otherwise `400 INSTANCE_KEY_MISMATCH`; the body is covered by the signature
through its hash. The signed string is the v2 request string of
[07 §2](07-auth-signatures-canonical-json-errors.md#2-v2-signatures), with the register form as
the instance line. Vectors: `register-bootstrap-form`, `register-body-signed-with-cin-form` and
`register-other-instance-key` in `tests/conformance/vectors/signing.v2.proposed.json` show that a
registration signature cannot be reused on a normal route.

Server checks, in this order:

1. Timestamp freshness (±300 s) and nonce format, as in v1.
2. Credential lookup and HMAC.
3. Nonce stored: unique per (credential, nonce), majority write, only after a valid signature.
4. Credential mode allows v2 (section 4), and the key has scope `connector:register`.
5. Binding rules (section 4.2).

A replayed registration within the 300-second window fails on its nonce. A fresh, valid repeat is
idempotent and returns the same `instanceId`. The same (project, instanceKey) with a different
`connector.id` is refused with `409 INSTANCE_KEY_CONFLICT`.

After registration every request uses `x-undo-instance: cin_…`. Re-registration, for example after
a manifest change, again uses the register form and returns the same `instanceId`.

## 3. Capability negotiation

Request body: `{protocol: {supported: ["2.0"]}, instanceKey, manifest}`; the manifest follows
[`schemas/manifest.schema.json`](schemas/manifest.schema.json). Response:
`{instanceId, protocol, manifestDigest, policyRevision, granted, grantDigests, downgrades, credential, policy, server}`.

- **`policyRevision`.** The project's connector policy revision that the grants were computed
  under. Every policy change raises it and recomputes the grants of every instance of the project,
  revoked ones included. A grant stored under an older revision is never enforced
  ([04 §10](04-restore-levels-instructions-verification.md#10-policy-and-manifest-changes-during-a-restore)).
- **`server`.** `server.features` lists only the features this server implements at the time of
  the response; a connector never uses a feature that is not listed. `server.limits` is optional and
  present only when the server states limits. The `server` block of
  [`negotiation-granted.json`](examples/negotiation-granted.json) is illustrative of a fully
  implemented v2 server.

- **Protocol.** The server picks the highest common version. With none, `400 PROTOCOL_UNSUPPORTED`
  with `details.supported`. The chosen version is pinned to the instance and signed on every
  request.
- **Grant.** For each resource, granted = declared ∩ policy. The server never grants a capability
  that was not declared. Each downgrade carries a fixed reason: `POLICY_MAX_RESTORE_LEVEL`,
  `POLICY_CHECKED_WRITE_DISALLOWED`, `POLICY_RECREATE_DISALLOWED`, `POLICY_CAPTURE_MODE`,
  `RECREATE_IDENTITY_UNVERIFIABLE` or `FENCE_REQUIRES_ATOMIC_LEVEL` (a `version_cas` fence whose
  level was lowered below `atomic_cas`). A declared retry fence that loses its level is downgraded to
  `none` in its own downgrade entry (`restore.retryFence.fields` or `restore.retryFence.recreate`):
  a `version_cas` fence with `FENCE_REQUIRES_ATOMIC_LEVEL`; any other fields fence with the reason of
  the `restore.fields` downgrade that made the level `unsupported` (`POLICY_MAX_RESTORE_LEVEL` or
  `POLICY_CHECKED_WRITE_DISALLOWED`); a recreate fence with the reason of the `restore.recreate`
  downgrade (`POLICY_RECREATE_DISALLOWED` or `RECREATE_IDENTITY_UNVERIFIABLE`)
  ([04 §6](04-restore-levels-instructions-verification.md#6-retry-fences-r1r7)). A fence on a level the
  manifest itself declares `unsupported` is refused instead (D36).
- **Assurance.** Every granted level and fence (for fields and for recreate), the version kind,
  every read guarantee, every capture mode and every snapshot kind also carry an assurance: `declared` or `conformance_tested` (M6). The grant
  shape is [`schemas/manifest.schema.json#/$defs/grant`](schemas/manifest.schema.json). A declared
  fence never allows automatic or one-click retry, a declared read guarantee never supports
  `verified`, `not_applied`, `diverged` or `retry_ready`, and a declared capture mode or snapshot
  kind never supplies trusted record state or restore targets (D29, D32,
  [04 §7](04-restore-levels-instructions-verification.md#7-retry-rules-r8r12)).
- **Digests.** `manifestDigest` covers the whole manifest; `grantDigests` cover each resource's
  granted capability set ([07 §5](07-auth-signatures-canonical-json-errors.md#5-digests)).
  Approvals bind to the grant digest, so a cosmetic manifest change does not invalidate them
  ([04 §10](04-restore-levels-instructions-verification.md#10-policy-and-manifest-changes-during-a-restore)).
- **Invalid manifests** are refused with `422 MANIFEST_INVALID`, for example `value_cas` declared as
  a retry fence, `platform_idempotency` without the platform contract of
  [04 §6](04-restore-levels-instructions-verification.md#6-retry-fences-r1r7), or a retry fence
  declared on a level the manifest declares `unsupported`, for fields or for recreate (D36). The
  error names the fence's JSON pointer.

Examples: [`negotiation-granted.json`](examples/negotiation-granted.json),
[`negotiation-downgraded.json`](examples/negotiation-downgraded.json),
[`negotiation-refused.json`](examples/negotiation-refused.json).

## 4. Credentials

### 4.1 Modes

Every credential has a **mode, fixed at creation** ([`schemas/credential.schema.json`](schemas/credential.schema.json)).
Mode limits *which instances* a key may act for; scopes limit *what* it may do there.

| Mode | Applies to | Instances |
|---|---|---|
| `legacy` | every existing v1 key, and keys created through v1 paths | `cin_legacy` only. Any v2 route: `403 CREDENTIAL_MODE_NOT_ALLOWED`. Cannot hold `connector:register` or `snapshots:write`. Never changes mode. |
| `single_instance` | default for new v2 keys | states `pending` → `bound` → `revoked`; exactly one instance |
| `multi_instance` | hosted runtimes (M8) | up to `instanceLimit` (1–100) instances it registered, each with a `connector.id` from the required `connectorIds` allowlist. Needs project policy `credentials.allowMultiInstance` (default off), the plan feature flag, and an owner or admin with step-up to create it (D16). |

Keys in `single_instance` or `multi_instance` mode authenticate only on v2 routes. On every v1
route, read or write, they are refused with `403 PROTOCOL_DOWNGRADE_REFUSED` (D28). Legacy keys keep
their v1 behaviour unchanged.

New scopes: `connector:register` (register and re-register instances) and `snapshots:write`
(snapshots and stream reconciliation). The v1 scopes keep their meaning.

A key's instance set grows only through registration, which needs `connector:register` and is capped
by the mode. Every request checks that the named instance is in the key's set.

### 4.2 Lifecycle

| Event | Rule |
|---|---|
| Create | `single_instance` starts `pending`, or is created by an admin already bound with `bindTo: cin_x`. |
| First registration | binds through a conditional update on `state = pending`. A racing second registration gets `403 INSTANCE_MISMATCH`. |
| Re-registration | the same `instanceKey` returns the same instance, for any key whose set contains it. |
| Rotation | as in v1: a **replacement** credential with a new id and `rotatedFrom`, with the same or fewer scopes. It copies mode, state, instance set and `bindTo`. The old key works until the end of the v1 grace window (0–10080 minutes, `expiresAt`), then stops. |
| Credential revoked | the instance stays, with health `no_credential`. Its leases expire into the unresolved flow of [04 §9](04-restore-levels-instructions-verification.md#9-step-state-machine). |
| Instance revoked | removed from every key's set. Its `instanceKey` gets `403 INSTANCE_REVOKED` until an admin restores it. |
| Lost `instanceKey` | an owner or admin with step-up creates a `single_instance` key with `bindTo: cin_x, rekey: true`. Its first registration may present a new `instanceKey`, which replaces the old one on `cin_x`. The flag is cleared after that one use, and the change is audited (D26). |
| `multi_instance` at its limit | `403 INSTANCE_LIMIT_REACHED` |

Secrets are shown once, at creation or rotation, and are stored encrypted, as in v1. Example:
[`credential-lifecycle.json`](examples/credential-lifecycle.json).
