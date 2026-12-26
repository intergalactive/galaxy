# ADR-0114: Select PR CI RID legs by risk

- **Status:** Accepted
- **Date:** 2026-12-23

## Context

The product CI catalog has eight native runtime identifiers (RIDs). In a
sample of 210 PR runs on December 22–23 UTC, macOS runner queue times accounted
for most of the delay: `osx-arm64` waited 3.9 minutes at the median and 53
minutes at p90; `osx-x64` waited 8 and 84 minutes. The other RIDs started
almost immediately. Requiring both macOS checks on changes that do not touch
platform behavior delays feedback and spends runner minutes unnecessarily.

## Decision

- Use `linux-x64`, `linux-musl-arm64`, and `win-x64` by default for PRs whose
  product changes are covered by the reviewed reduced-risk entries in the
  [path map](../../ci/rid-change-map.json). Retain the docs/ADR exception
  unless a maintainer requests a product run.
- Run all eight when a change touches native interop, paths, sockets,
  processes, TLS, packaging, build tooling, or OS-specific code or tests.
  The [classifier](../../ci/classify_changes.py) considers both sides of
  renames. A path not covered by the map or the docs exception, missing
  change data, or any classification error selects all eight. CI checks out
  the classifier and map from the PR's base SHA and passes changed paths as
  data. It records that SHA in the plan and falls back to all eight if the
  base lacks a compatible classifier. Changes to `ci/` or workflow files
  select all eight under the base policy.
- Maintainers can add `ci:full` to select all eight, or `ci:<rid>` for any
  RID in the [runner catalog](../../ci/runners.md) to add that leg. CI
  reruns on label changes and reads the current label set on a new commit.
- Pushes to `main`, merge-queue checks, manual dispatches, and scheduled
  runs use all eight. Wire is mandatory on merge-queue checks, even when
  there are no Wire-related changes. Release tags retain their existing
  policy. This decision does not enable a merge queue or add a scheduled trigger.
- Keep `gate` always on and required. The reusable product job checks its
  selection before allocating a runner. The gate checks a successful Actions
  job conclusion and separately checks passing P02 evidence for every expected
  RID. **Re-run failed jobs** may inherit successful jobs from an earlier
  attempt of the same workflow run and commit SHA. The gate accepts those
  successes by design to avoid rerunning checks that already passed. It also
  checks P01 evidence from the selected intersection of `linux-x64`,
  `osx-arm64`, and `win-x64`. OS coverage remains strict for every selected OS
  family; a reduced run alone may defer tests eligible only on an absent family.

## Consequences

Reduced-risk PRs get earlier feedback but are not evidence of full native
coverage. Full runs still enforce all native legs. Maintainers should keep
the reduced-risk map narrow and review changes to it; unknown paths default
to full coverage. The merge-queue trigger makes a full pre-merge pilot
possible without changing the existing ruleset.

The base policy makes any PR that edits `ci.yml` a full-matrix change. Since
GitHub still executes the PR's workflow definition, a change to that workflow
can bypass its own enforcement and must be reviewed before merging.

## Update (2026-12-24)

The full matrix, including the fallback and `ci:full`, covers the seven RIDs
in [ADR-0003](0003-build-identity-and-ci-matrix.md#update-2026-12-24).
`ci:osx-x64` no longer selects a target. The three default PR RIDs, the
base-policy safety checks, and the required `gate` check are unchanged.

[ADR-0125](0125-shadow-affected-component-selection.md) adds advisory
component-graph reporting to PR classification. Its plan is not a CI
output used to choose RIDs or jobs. The verified base RID policy, labels,
and full-mode fallback remain authoritative.
