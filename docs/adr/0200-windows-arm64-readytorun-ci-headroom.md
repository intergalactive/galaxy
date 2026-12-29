# ADR-0200: Windows ARM64 ReadyToRun CI headroom

- **Status:** Accepted
- **Date:** 2026-12-29

## Context

In [intergalactive/galaxy#679](https://github.com/intergalactive/galaxy/issues/679),
the [main Windows ARM64 job](https://github.com/intergalactive/galaxy/actions/runs/52549611661/job/162588279574)
reached its 45-minute ceiling. The build took 14:23 and the ten test suites
passed in 24:54. Only the `galaxy-runtime` NativeAOT publish completed.
Its ReadyToRun publish began at 15:56:04 UTC and was cancelled at
15:57:56 UTC, before either publish form for `galaxy` or `IdentityProbe`
and before subsequent verification. The log shows where time ran out, not
a ReadyToRun or crossgen2 regression.

The same ceiling was reached in [intergalactive/galaxy#677](https://github.com/intergalactive/galaxy/issues/677)
and [intergalactive/galaxy#670](https://github.com/intergalactive/galaxy/issues/670).
The [successful same-head retry for #677](https://github.com/intergalactive/galaxy/actions/runs/52505327732/job/162468658850)
took 44:00 from job start to completion. That is 88% of a 50-minute budget,
above the [85% reference in ADR-0081](0081-ci-publish-matrix-and-time-budget.md#update-2026-12-27-headroom-for-four-product-legs),
but 80% of 55 minutes. Neither retry success nor a cancelled job establishes
the upper tail.

## Decision

Use the existing 55-minute product job budget for `win-arm64` only when
ReadyToRun is selected. Use the same budget for the advisory cutoffs. Main
pushes, merge groups, manual CI and scheduled product CI already select
ReadyToRun; PRs still omit it under [ADR-0180](0180-nativeaot-only-pr-product-publishing.md).
Keep 45 minutes for Windows ARM64 without ReadyToRun and leave all other
jobs' budgets unchanged.

Keep the measured workload intact: serial Windows ARM64 test projects,
both selected publish forms and their verification, and all existing
test, Spike and gate evidence. Do not move or overlap work or change
benchmark scheduling.

## Consequences

This adds ten minutes of headroom to a capped job; it does not speed it
up. Subsequent native full-CI attempts must establish whether the new
ceiling is sufficient. Track successful and capped durations separately
and continue the workload-cost investigation in
[intergalactive/galaxy#433](https://github.com/intergalactive/galaxy/issues/433).
