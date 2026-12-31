# UNDO Universal Connector Protocol v2

**Status: proposed specification (milestone M0).** Nothing in this folder is implemented. Protocol
v1, its routes and SDK 1.0.0-rc.2 behave exactly as they do today; v2 is added beside them and
replaces nothing. Values marked *normative* in the test vectors describe the current v1 code;
everything about v2 is a proposal until the milestone that implements it reproduces its vectors.

Written against commit `62ab95e` of `feature/phase-1-foundation`.

## Notation

- **[v1]** current behaviour, read from the code at `62ab95e`.
- **[v2]** proposed behaviour.
- MUST, MUST NOT, SHOULD and MAY are used as in RFC 2119.
- Rule identifiers (R1–R12, J1–J6) and decision identifiers (D1–D36) are stable and are cited
  across files.

## Principles

1. **Platform-neutral.** The protocol speaks of resources, records, fields and order keys. It names
   no database, ORM, CMS or vendor. Any platform appears only as a test target.
2. **v1 is frozen.** `/api/v1/*`, `v1=` signatures, the v1 restore instruction, v1 retry behaviour
   and SDK 1.0.0-rc.2 do not change.
3. **Policy caps declared capability.** What a connector may do is the lower of what it declares
   and what the project allows. No connector can raise its own ceiling, and no policy can create a
   guarantee a mechanism does not provide.
4. **Verify by value.** The server trusts a connector only for facts it cannot observe, and names
   each one ([04 §8](04-restore-levels-instructions-verification.md#8-what-the-server-trusts-and-what-it-verifies)).
5. **No assumed atomicity, no assumed fence.** Every restore declares its level and its retry
   fence. A write that may have happened is never repeated without proof that a second attempt
   cannot also commit ([04 §6](04-restore-levels-instructions-verification.md#6-retry-fences-r1r7)).
6. **Privacy only tightens.** Manifests and connectors can add exclusions, never remove them. The
   server redacts on every ingest. As in Phase 1, only codes and fixed texts are stored, never free
   text from a connector.
7. **Connectors never compute digests.** The server computes every digest and the connector echoes
   it, so implementations in different languages cannot disagree.

## Documents

| File | Contents |
|---|---|
| [01-identity-registration-credentials.md](01-identity-registration-credentials.md) | connector and instance identity, registration bootstrap, capability negotiation, credential modes and lifecycle |
| [02-capture-dedup-ordering.md](02-capture-dedup-ordering.md) | full, after-only and ID-only capture, source event identity, deduplication, stream and record ordering |
| [03-baselines-snapshots-stream-reconciliation.md](03-baselines-snapshots-stream-reconciliation.md) | record knowledge, resumable snapshots, admission, instance stream reconciliation |
| [04-restore-levels-instructions-verification.md](04-restore-levels-instructions-verification.md) | restore levels, legacy mapping, instructions, results, obligations, authoritative verification, retry fences, retry rules |
| [05-restore-groups.md](05-restore-groups.md) | group lifecycle, dependencies, partial outcomes, cross-instance groups |
| [06-versioning-and-v1-compatibility.md](06-versioning-and-v1-compatibility.md) | protocol versions, v1 preservation, accepted differences |
| [07-auth-signatures-canonical-json-errors.md](07-auth-signatures-canonical-json-errors.md) | signatures, replay protection, JSON input rules, number profile, canonical JSON, digests, errors |
| [08-health-and-capabilities.md](08-health-and-capabilities.md) | heartbeats, health states, capability drift |
| [09-threat-model-and-failures.md](09-threat-model-and-failures.md) | threats, mitigations, failure scenarios |
| [10-roadmap-and-open-questions.md](10-roadmap-and-open-questions.md) | M1–M9 dependency map, decision register, open questions |

## Machine-readable files

- [`schemas/`](schemas/) JSON Schema (2020-12) for every v2 body: manifest, capture event,
  snapshot start and page, stream reconcile, restore instruction, restore result, verify result,
  restore group, credential, heartbeat and error. The schemas use only keywords that draft-07
  also defines, so draft-07 validators can check them.
- [`examples/`](examples/) worked payloads. Files that contain protocol payloads list in
  `validates` which of their parts must pass (or must fail) which schema;
  `write-fence-timelines.json` holds timelines only.
- [`../../../tests/conformance/vectors/`](../../../tests/conformance/vectors/) language-neutral
  golden test vectors, described in their own [README](../../../tests/conformance/vectors/README.md).
