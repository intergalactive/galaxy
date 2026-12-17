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

`Galaxy.SchemaGen compat --base <git-ref-or-dir> [--candidate <dir>] [--labels <csv>]`
performs a structural JSON Schema diff between the base and candidate schema
sets without running reflection or writing temporary files. When `--base` is a
directory, it reads schemas directly; otherwise it resolves the git commit and
reads base documents in memory via `git show`.

The checker classifies breaking changes using fixed kind identifiers:

| Scope | Breaking kinds | Waiver policy |
| --- | --- | --- |
| API (`api.schema.json`, `remote.schema.json`, `lifecycle-diagnostics.schema.json`) | `method-removed`, `group-removed`, `params-added-required`, `result-removed`, `field-removed`, `required-field-added`, `field-made-required`, `type-changed`, `enum-narrowed`, `union-narrowed`, `definition-removed`, `pattern-tightened`, `additional-properties-tightened` | Waived by `schema-break-ok` **only** when the affected surface has effective stability `experimental`. Never waived on `stable` surfaces. |
| Stability (API and events) | `stability-lowered` | Never waived, even with `schema-break-ok`. |
| Persisted session events (`session-events.schema.json`) | `required-persisted-field-removed`, `event-type-removed`, `event-made-persisted`, `persisted-field-widened`, `persisted-tuple-item-removed` | Never waived, even with `schema-break-ok` or on `experimental` durable events. |

Additional rules:

- **`remote.schema.json`:** Checked with the same API breaking kinds and
  stability rules whenever present in the base schema set. When absent from both
  base and candidate, `compat` runs cleanly on the bundle schemas alone.
- **Required persisted-field renames:** A required field on a persistable event
  may transition to optional only as a dual-write rename: the old field stays
  present as optional with `deprecated: true` alongside a replacement field.
  Removing the old field, leaving it required while deprecating it, omitting
  `deprecated: true`, or dropping it without a replacement fails with
  `required-persisted-field-removed`.
- **Additive changes:** New optional parameters, optional result fields, new
  `x-extensible-enum` values, new event types, new optional event fields,
  nested-to-dotted key refactors, and `experimental` to `stable` promotions
  report zero findings.
- **Label input:** Waiver labels are read from `--labels` (taking precedence) or
  `GITHUB_PR_LABELS` when `--labels` is omitted.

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
  it runs `lint`, `compat --base <merge-base>` with PR labels passed via
  `GITHUB_PR_LABELS`, and `golden --check`.
- On `push` to `main`, release tags (`v*`), and `workflow_dispatch`,
  `schema-gates` runs unconditionally (using `HEAD` as the compat base where no
  PR label context exists).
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
