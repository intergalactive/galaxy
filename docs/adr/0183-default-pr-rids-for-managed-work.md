# ADR-0183: Default to three PR RIDs with a platform audit

- **Status:** Accepted
- **Date:** 2026-12-28

## Context

[ADR-0114](0114-pr-rid-selection.md) defined three default PR RIDs, but
the exact-file policy kept routine managed changes on all seven. All 25
PR runs in the [timing sample](https://github.com/intergalactive/galaxy/issues/433#issuecomment-8147024358)
used the full plan. The owner accepts the risk that a PR can miss a failure
on an omitted RID: a red main or product nightly run files a deduplicated
P0 that takes precedence over other work. The component shadow remains
advisory and the promotion rules in
[ADR-0125](0125-shadow-affected-component-selection.md) still apply to
future promotions.

## Decision

- Recognized source and data inputs default to `linux-x64`,
  `linux-musl-arm64`, and `win-x64`. This includes new managed files,
  schema, generated contracts, string catalogs, and suppression metadata.
  Known docs-only changes still skip product CI. `ci/` (except the
  generated `ci/project-graph.json`), `.github/`, native and RID asset
  directories, packaging, build configuration, and fixtures that spawn
  processes force all seven RIDs. Unknown file types, nonregular entries,
  and unreadable inputs also force full. `shadow_full` is advisory only.
- The required planner audits the entire changed source file in both
  compared revisions, including renamed and deleted paths. It looks for
  OS and RID facts, native calls and layouts, process, PTY and terminal
  behavior, sockets and TLS, permission and path semantics, and host
  environment or line endings. Ordinary managed HTTP deadlines,
  cancellation, and diagnostic output are not platform signals.
  A file that also owns a socket, TLS handshake, or socket-pool lease
  stays full regardless of which lines changed.
  Audit repository wrappers as well as OS APIs: callers can affect OS
  behavior through process launch and tree control, PTY, socket and TLS,
  or permission-preserving file operations without importing a host API.
- Existing project files can reduce for edits limited to literal
  `PackageReference` pins or plain `Compile Include`/`Link` entries.
  The planner audits linked source targets in both revisions where
  present and requires a regular tracked file where referenced.
  `ProjectReference`, new or deleted projects, imported tooling,
  conditions, package additions, and other build changes stay full.
- The verified base SHA remains the sole PR policy. `ci:full` forces
  seven legs, and `ci:<rid>` adds a leg. Main, merge queue, scheduled,
  manual, and release behavior, the required `gate`, and the deduplicated
  main/nightly issue reporters are unchanged.

## Alternatives Considered

An exact allowlist left 59 of 60 PRs on the full matrix. A changed-hunk
audit missed platform behavior elsewhere in mixed files. Whole-file
auditing preserves the owner’s reduced default without those blind spots.
It is a risk filter, not a proof of portability or a transitive call-graph
analysis; maintainers can opt into specific RIDs or the full matrix.

## Consequences

On the same 60-merge sample (2026-12-26 08:36 through 2026-12-28
09:31 UTC), the deployment baseline was **60 full / 0 reduced**. The
first version of this change gave **54 / 6**; the hunk-guard version gave
**37 / 23**; the exact-path version gave **59 / 1**. The whole-file
audit gives **51 full / 9 reduced**, including **3 of 28** P03-titled
merges. Mixed source and test files that contain platform mechanisms
still drive many full decisions.
[The replay audit](../ci-rid-replay.md) records the exact rule hits,
source paths and decisions. Replay does not reconstruct label history
or show failures on omitted legs.

The omitted four legs consumed 106 native runner-minutes at the median
(90–131) in 14 earlier green full PR runs, before the PR publish-form
change. The replay therefore models about **954 runner-minutes saved**,
not a hosted observation. Use `ci:full` immediately for a suspected
missed signal; revert this policy change to roll back.

The existing [main reporter](../../ci/report_main_failure.py) deduplicates
main CI incidents; the [nightly reporter](../../ci/report_scheduled_failure.py)
deduplicates product failures by fingerprint. Both already file `P0`
issues, including for RIDs omitted from PRs. See the
[main incident](https://github.com/intergalactive/galaxy/issues/626) and
[win-arm64 nightly incident](https://github.com/intergalactive/galaxy/issues/534).
