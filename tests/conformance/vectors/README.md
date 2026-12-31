# UNDO protocol conformance vectors

Language-neutral golden test vectors for the UNDO Universal Connector Protocol. They are data
only: nothing in this folder is run by the repository's test suites (vitest collects only
`tests/api/**/*.test.js` and `tests/sdk/**/*.test.js`). The conformance runner that uses them
is milestone M6.

## Status

| File | Protocol | Status | Cases |
|---|---|---|---|
| `canonical-json.v2.proposed.json` | 2.0 | proposed | 15 |
| `diff.v1.json` | 1.0 | normative | 20 |
| `json-input.v2.proposed.json` | 2.0 | proposed | 32 |
| `numbers.v2.proposed.json` | 2.0 | proposed | 27 |
| `obligations.v1.json` | 1.0 | normative | 6 |
| `paths.v1.json` | 1.0 | normative | 32 |
| `redaction.v1.json` | 1.0 | normative | 20 |
| `serialization.v1.json` | 1.0 | normative | 15 |
| `signing.v1.json` | 1.0 | normative | 15 |
| `signing.v2.proposed.json` | 2.0 | proposed | 8 |
| `verification-rules.v2.proposed.json` | 2.0 | proposed | 53 |

- **normative**: computed by running the real v1 functions in `packages/shared` at commit
  `62ab95e`. An implementation of protocol v1 in any language must produce the same results.
- **proposed**: computed from the protocol v2 definitions in `docs/protocol/v2/` with a
  reference implementation that is not part of the repository. No v2 code exists yet. These
  values become normative when the matching milestone implements them and reproduces them.

## Format

Every `.json` file has the same top-level shape:

```json
{ "suite": "…", "protocol": "1.0 | 2.0", "status": "normative | proposed", "source": "…",
  "description": "…", "cases": [ { "id": "…", "fn": "…", "input": {}, "expect": null } ] }
```

- `id` is unique within its file.
- `fn` names the function under test. Files that test a rule rather than a function use
  `rule` (`json-input`), `token` (`numbers`) or a structured `input` for the decision
  function (`verification-rules`) instead. Its inputs, including the read, marker and key-lookup
  assurances, the phase and the attempt counters, are described in that file's `description`.
- `{"repeat": "x", "count": 512}` as an input value means that character repeated that many times.
- `expectError: "ERROR"` means the v1 function throws a plain `Error` without a code.
- Exactly one of `expect` (the result) or `expectError` (an error code) is present.
- `inputJson` or `input.text` / `input.hex` carry raw text or bytes where the parsing step
  itself is under test.
- `secrets` (signing files only) holds fake test secrets; `secretRef` names one of them.
- `observed` sections record behaviour of specific runtimes on a specific date. They are
  informative, not requirements.

Typed inputs in `serialization.v1.json`: values JSON cannot carry are written as
`{"@type": "date" | "bigint" | "undefined" | "number" | "bytes" | "set" | "map", …}` and must be
converted to the language's native value before the call.

## Rules for implementers

- Compare results by value (deep equality), except where `expect` is a string produced by a
  canonical serializer, which must match byte for byte.
- Do not edit expected values to make an implementation pass. A disagreement is either a bug in
  the implementation or a protocol change, which needs a new protocol version.
- Never put real secrets, customer data or personal data in a vector.
