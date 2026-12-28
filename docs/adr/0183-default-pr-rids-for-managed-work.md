# ADR-0183: Default to three PR RIDs for reviewed managed inputs

- **Status:** Accepted
- **Date:** 2026-12-28

## Context

[ADR-0114](0114-pr-rid-selection.md) defined three default PR RIDs, but
the exact-file policy kept routine managed changes on all seven. All 25
PR runs in the [timing sample](https://github.com/intergalactive/galaxy/issues/433#issuecomment-8147024358)
used the full plan. This decision permits a limited set of reviewed paths;
the component shadow remains advisory and the promotion rules in
[ADR-0125](0125-shadow-affected-component-selection.md) still apply to
future promotions.

## Decision

- Reduced risk requires an exact path in `ci/rid-change-map.json`. The
  entries are reviewed managed files, generated contracts, schema and
  conformance data, fixtures, or catalogs. A new neighbor does not inherit
  approval. Known docs-only paths still skip the product matrix.
  `ci/project-graph.json` is the only CI data exception; CI scripts and
  workflows stay full. `shadow_full` is advisory policy only.
- Existing product project files can reduce only for an upward bump of
  an existing unconditional, pinned `PackageReference` version (including
  the `VersionOverride` attribute), or edits to plain `Compile Include`
  items with basename `Link` metadata and a separately approved exact
  `src/Shared` target. The target must be a regular tracked file in both
  compared commits. `ProjectReference`, conditions, targets, imports,
  dependency additions, central package/build files, and native items stay full.
- Required RID selection reads no product source text. In the candidate
  checkout, the required Python checks rerun `ci/audit_rid_allowlist.py`
  against each approved file in full, not just changed hunks. Host API,
  native interop, OS and RID facts, process and I/O, path and permission,
  and host environment or newline markers fail the audit. Remove a path
  from the allowlist if it acquires host-sensitive behavior; changing
  the map then forces a full plan. The audit is a regression tripwire,
  not a substitute for reviewing transitive behavior or inert data.
- Unknown paths, nonregular inputs, native code, direct socket and TLS
  mechanisms, process/PTY, packaging, and host-sensitive code or tests
  stay full.
- The verified base SHA remains the sole PR policy. `ci:full` forces
  seven legs, and `ci:<rid>` adds a leg. Main, merge queue, scheduled,
  manual, and release behavior, the required `gate`, and the deduplicated
  main/nightly issue reporters are unchanged.

## Alternatives Considered

Defaulting every path to three RIDs would lose protection for new build
inputs and unmapped platform surfaces. Activating component shadow would
broaden the change to a different planner. Keep both fail-safe path
classification and independent shadow evidence.

## Consequences

On the same 60-merge sample (2026-12-26 08:36 through 2026-12-28
09:31 UTC), the deployment baseline was **60 full / 0 reduced**. The
first version of this change gave **54 / 6**; the hunk-guard version gave
**37 / 23**. The reviewed exact-path policy gives **59 / 1**. Of the
59 full runs, 58 touch at least one path outside the allowed scope and one
has `ci:full`. Correctness takes precedence over the earlier savings.
[The replay audit](../ci-rid-replay.md) records the exact rule hits,
source paths and decisions. Replay does not reconstruct label history
or show failures on omitted legs.

The omitted four legs consumed 106 native runner-minutes at the median
(90–131) in 14 earlier green full PR runs, before the PR publish-form
change. That is the historical saving per eligible PR at the same job
durations, not a hosted post-change guarantee. Use `ci:full` immediately
for a suspected missed signal; revert this policy change to roll back.
