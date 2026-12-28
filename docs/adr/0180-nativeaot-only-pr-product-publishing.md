# ADR-0180: NativeAOT-only pull request product publishing

- **Status:** Accepted
- **Date:** 2026-12-28

## Context

NativeAOT is the selected distribution form. ReadyToRun is an unshipped
contingency. In [intergalactive/galaxy#504](https://github.com/intergalactive/galaxy/issues/504),
crossgen2 exhausted the original macOS ARM64 job ceiling. Raising ceilings
avoided discarding more work, but did not reduce runner time.
[intergalactive/galaxy#459](https://github.com/intergalactive/galaxy/pull/459)
split the publish controls, and [ADR-0081](0081-ci-publish-matrix-and-time-budget.md)
introduced an optional macOS deferral limited to verified reduced PRs.

## Decision

- On `pull_request`, do not publish ReadyToRun on any RID, including full
  (`ci:full`) and unclassified fallback plans. Reuse the independent
  ReadyToRun input and retire the `CI_DEFER_MACOS_R2R` override.
- Keep all required RID selections, tests, clean-build and smoke evidence,
  and NativeAOT and connection-token probe selections unchanged.
  `gate` still requires the expected successful jobs and evidence in the
  current attempt. PR publish artifacts contain only the selected NativeAOT
  form, and their names are unchanged.
- Keep ReadyToRun on main pushes, merge groups, scheduled product CI, and
  manual CI wherever it was selected before. Main/nightly product CI
  retains both forms on the full matrix. Release tags retain their existing
  [schema-only validation](0054-ci-gate-phase-exit-and-scheduled-failures.md).
- Use a 45-minute PR Mac ceiling, derived from the paired p95 and headroom
  in [CI budgets](../ci-budgets.md#macos-arm64-pr-ceiling-2026-12-28). Keep
  55 minutes for non-PR Mac jobs and leave other RID ceilings unchanged.

## Consequences

PRs no longer detect ReadyToRun-only regressions. Main pushes, nightly CI,
and manual dispatch keep that contingency exercised. If PR coverage is
restored, rerun CI on affected open PR heads before relying on their gates;
checks from this policy do not attest to ReadyToRun coverage.
