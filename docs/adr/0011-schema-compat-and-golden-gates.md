# ADR-0011: Schema Compatibility and Generated-Code Golden Gates

- **Status:** Accepted
- **Date:** 2026-12-17

## Context

[ADR-0006](0006-contract-schema-bundle-and-lint.md) and
[ADR-0007](0007-generated-contracts.md) established static lint checks,
deterministic bundle digests, and G# contract generation. Static lint alone
cannot prevent backward-incompatible edits to an existing wire contract,
silently lowered stability markers, incompatible changes to persisted session
event logs, or unreviewed drift in generated SDK/runtime code.

## Decision

Extend [`Galaxy.SchemaGen`](../../tools/Galaxy.SchemaGen/) with two automated
gates (`compat` and `golden`) and wire them alongside `lint` in CI.

### 1. Structural Compatibility Gate (`Galaxy.SchemaGen compat`)

`Galaxy.SchemaGen compat --base <git-ref-or-dir> [--candidate <dir>] [--labels <csv>] [--waive-experimental] [--as-of <YYYY-MM-DD>]`
performs a structural JSON Schema diff between the base and candidate schema
sets without running reflection or writing temporary files. When `--base` is a
directory, it reads schemas directly; otherwise it resolves the git commit and
reads base documents in memory via `git -c safe.directory=* show` (ensuring
clean execution in root-in-container environments such as Alpine CI).

The checker composes draft 2019-09 `$ref` targets together with sibling
keywords and `allOf` branches, tracks recursive `$ref` pairs by path-independent
backtracking keys, carries variance direction (`Request` vs `Response` /
`Invariant`), and classifies breaking changes using fixed kind identifiers:

| Scope | Breaking kinds | Waiver policy |
| --- | --- | --- |
| API (`api.schema.json`, `remote.schema.json`, `lifecycle-diagnostics.schema.json`) | `method-removed`, `group-removed`, `params-added-required`, `result-removed`, `field-removed`, `required-field-added`, `field-made-required`, `field-made-optional`, `type-changed`, `enum-narrowed`, `union-narrowed`, `definition-removed`, `pattern-tightened`, `additional-properties-tightened` | Waived by `schema-break-ok` (`--waive-experimental`) **only** when the affected surface has effective stability `experimental`. Never waived on `stable` surfaces. |
| Stability (API and events) | `stability-lowered` | Never waived, even with `schema-break-ok`. |
| Persisted session events (`session-events.schema.json`) | `required-persisted-field-removed`, `event-type-removed`, `event-made-persisted`, `persisted-field-widened`, `persisted-tuple-item-removed` (plus non-waivable persisted `field-removed`, `field-made-required`, `required-field-added`, `pattern-tightened`) | Never waived, even with `schema-break-ok`, a protocol-version bump, or on `experimental` durable events. |

Additional rules:

- **Protocol-version and 2-month deprecation window:** Stable API removals are
  never permitted within the same protocol version. When `protocol-version.json`
  is explicitly bumped (or `remote.schema.json`'s independent version is bumped
  via `x-protocol-version` / `remote.hello` `protocolVersion`), removing a
  stable surface is eligible only if the base surface already carried
  `deprecated: true` with an `x-deprecated-since` date at least two calendar
  months prior to the evaluation clock (`TimeProvider` / `--as-of`). Decreasing
  a protocol version is an error.
- **`remote.schema.json`:** Checked with the same API breaking kinds, root-level
  schema constraints, and stability rules whenever present in the base schema
  set, using its own independent protocol version. When absent from both base
  and candidate, `compat` runs cleanly on the bundle schemas alone.
- **Required persisted-field renames and persisted widening:** A required field
  on a persistable event may transition to optional only as a 1-to-1 distinct,
  shape-compatible dual-write rename (`deprecated: true` on the old field,
  optionally linked with `x-replaced-by`, matched 1-to-1 to a newly added
  shape-compatible field). Removing that deprecated optional field later is
  blocked until its `x-deprecated-since` date is at least two calendar months
  old and is never waived by `schema-break-ok`. Persisted mode also rejects
  widening of `additionalProperties`, `items`, tuple `additionalItems`, numeric,
  length, count, uniqueness, and regex pattern constraints, as well as any
  schema reachable from `SessionEventEnvelope`. Event persistence is determined
  strictly from envelope constraints (`oneOf` branches), never from payload
  properties coincidentally named `data` or `ephemeral`.
- **Directionality, unions, and patterns:** Making a required `result`
  (response) field optional reports `field-made-optional`; adding `params` to a
  parameterless method where every `anyOf`/`oneOf` branch requires fields
  reports `params-added-required`. Union comparisons inspect sibling constraints
  alongside `oneOf`/`anyOf`, flag `anyOf`→`oneOf` tightening when branches can
  overlap, and match unchanged branches by canonical structural fingerprint so
  reordering alternatives produces zero findings. Demonstrable regex relaxations
  (such as `^a$`→`^[ab]$`) do not false-positive as `pattern-tightened` on API
  requests and are reported as `persisted-field-widened` on persisted events.
- **Additive changes:** New optional parameters, optional result fields, new
  `x-extensible-enum` values, new event types, new optional event fields,
  nested-to-dotted key refactors, and `experimental` to `stable` promotions
  report zero findings.
- **Label input:** CI evaluates exact PR label array membership via
  `contains(github.event.pull_request.labels.*.name, 'schema-break-ok')` and
  passes `--waive-experimental` (preventing CSV label spoofing); `--labels` and
  `GITHUB_PR_LABELS` remain supported for CLI use.

### 2. Generated-Code Golden Gate (`Galaxy.SchemaGen golden`)

Commit the canonical generated G# contract files under
[`src/Galaxy.Contracts/Generated/`](../../src/Galaxy.Contracts/Generated/) with
UTF-8 (no BOM) and LF line endings (enforced by [`.gitattributes`](../../.gitattributes)).

- `Galaxy.SchemaGen golden --check` runs the contract generator in memory and
  compares every generated file byte-for-byte against the committed golden
  directory, reporting missing files, unexpected extra files, line-ending
  differences, and the first differing line on mismatch.
- `Galaxy.SchemaGen golden --update` refreshes the committed golden directory
  and removes stale `.g.gs` files.
- [`Galaxy.Contracts.gsproj`](../../src/Galaxy.Contracts/Galaxy.Contracts.gsproj)
  continues to exclude `Generated/**/*.gs` from direct compilation and compiles
  per-build generated inputs under `obj/`, preventing duplicate-type errors and
  parallel RID build races while keeping committed goldens strictly in sync.

### 3. CI Workflow Integration

[`.github/workflows/ci.yml`](../../.github/workflows/ci.yml) adds a dedicated
lightweight `schema-gates` job on `ubuntu-24.04`:

- On pull requests (including `labeled` and `unlabeled` events so adding or
  removing `schema-break-ok` re-evaluates compatibility), `schema-gates` checks
  whether `schema/`, `tools/Galaxy.SchemaGen/`, or
  `src/Galaxy.Contracts/Generated/` changed since `git merge-base`. When touched,
  it runs `lint`, `compat --base <merge-base>` (passing `--waive-experimental`
  only when `contains(github.event.pull_request.labels.*.name, 'schema-break-ok')`
  is true), and `golden --check`.
- On `push` to `main`, `schema-gates` compares against `github.event.before`
  (falling back to `HEAD^` when `before` is zeroed or unavailable); on release
  tags (`v*`), it compares against the previous reachable `v*` tag (falling back
  to `HEAD^`); on `workflow_dispatch`, it compares against `HEAD^`. Non-PR runs
  pass `--waive-experimental` so persisted-event breaks, `stability-lowered`,
  and stable API breaks remain strictly blocking across commits and releases
  while previously reviewed experimental breaks merged to `main` do not falsely
  break post-merge builds.
- The Alpine container legs configure `git config --global --add safe.directory /work`
  alongside `SchemaCompat`'s `-c safe.directory=*` invocation.
- `build-and-test` and `spikecheck` skip `labeled`/`unlabeled` PR events and
  `refs/tags/*` pushes so label edits and tag checks do not incur redundant
  eight-RID matrix builds.

## Alternatives Considered

- **Compiling `src/Galaxy.Contracts/Generated/*.g.gs` directly during builds:**
  Rejected because parallel RID builds could race against source-tree writes and
  would couple build-time generation to checked-in files. Checking committed
  goldens byte-for-byte against the same generator gives identical review
  visibility without build races.
- **Extracting git base schemas to a temporary directory:** Rejected in favor of
  in-memory `git show` reads, avoiding temporary filesystem cleanup and
  platform-specific temp-path issues.
- **Running `compat` inside `SchemaLint`:** Rejected because compatibility
  fixtures and breaking-change diagnostics must still report exact breaking
  kinds (such as `stability-lowered` or `group-removed`) even when a candidate
  simultaneously violates static v1 lint invariants.

## Consequences

- Every pull request touching contract schemas or the generator must pass
  `lint`, `compat`, and `golden --check` before merge, and every generated API
  change is explicitly visible in code review.
- Future language generators (such as Python and TypeScript) can plug into the
  same `golden` gate alongside G#.
- [`CompatTests`](../../test/Galaxy.SchemaGen.Tests/CompatTests.gs),
  [`GoldenGateTests`](../../test/Galaxy.SchemaGen.Tests/GoldenGateTests.gs), and
  [`WorkflowGateTests`](../../test/Galaxy.SchemaGen.Tests/WorkflowGateTests.gs)
  cover every breaking kind, additive change, waiver rule, dual-write rename
  path, golden mismatch mode, and CI trigger invariant.
