# ADR-0211: Windows x64 ReadyToRun CI headroom

- **Status:** Accepted
- **Date:** 2026-12-29

## Context

In [intergalactive/galaxy#726](https://github.com/intergalactive/galaxy/issues/726),
the first attempt of the [main `win-x64 (native)` job](https://github.com/intergalactive/galaxy/actions/runs/52671800126/job/163004705628)
for `95c40442` reached its 55-minute ceiling. It ran from 03:32:59 to
04:28:07 UTC on 2026-12-30. The build took about 15.6 minutes
(03:33:31 to 03:49:09) and all ten test suites passed by 04:17:08, about
28 minutes later. NativeAOT and ReadyToRun publishes then completed for
`galaxy-runtime` and `galaxy`, and the NativeAOT publish for
`IdentityProbe`. The job was cancelled during the `IdentityProbe`
ReadyToRun publish, before publish verification. The log shows where time
ran out, not a test, ReadyToRun or crossgen2 failure.

The four preceding successful main push jobs for `win-x64` show that main
already runs at the ceiling:

| Head | Job | Duration |
| --- | --- | --- |
| `df4c1e77` | [162993180983](https://github.com/intergalactive/galaxy/actions/runs/52668314190/job/162993180983) | 31:13 |
| `ee3f96ed` | [162986410724](https://github.com/intergalactive/galaxy/actions/runs/52666210548/job/162986410724) | 51:21 |
| `ca6fb6f8` | [162942654206](https://github.com/intergalactive/galaxy/actions/runs/52653012432/job/162942654206) | 52:12 |
| `2e8f63b3` | [162933406607](https://github.com/intergalactive/galaxy/actions/runs/52650205633/job/162933406607) | 54:11 |

The 54:11 job used 98.5% of 55 minutes. PRs omit ReadyToRun under
[ADR-0180](0180-nativeaot-only-pr-product-publishing.md), so PR jobs are
shorter and are not affected. [ADR-0200](0200-windows-arm64-readytorun-ci-headroom.md)
made the same kind of change for `win-arm64` when ReadyToRun is selected.

## Decision

Use a 70-minute product job budget for `win-x64` only when ReadyToRun is
selected outside PRs (`inputs.run_publish_r2r && github.event_name !=
'pull_request'`). Main pushes, merge groups, manual CI and scheduled product
CI select ReadyToRun. `timeout-minutes` and `CI_JOB_TIMEOUT_MINUTES` use the
same expression. The advisory startup-probe and metrics cutoffs derive from
`CI_JOB_TIMEOUT_MINUTES`, so they move to 63 and 67 minutes for these jobs.

Keep 55 minutes for `win-x64` PR jobs and for `win-x64` jobs without
ReadyToRun. Leave every other target's budget unchanged: 55 minutes for
`linux-x64`, `linux-musl-x64`, non-PR `osx-arm64` and non-PR ReadyToRun
`win-arm64`, and 45 minutes otherwise.

Seventy minutes puts the slowest observed successful job (54:11) at 77% of
the budget. That is below the 80% p90 ceiling fraction in
`ci/ci-budgets.json` and the [85% reference in ADR-0081](0081-ci-publish-matrix-and-time-budget.md#update-2026-12-27-headroom-for-four-product-legs).
Sixty or 65 minutes would put it at 90% or 83%, and the cancelled job
still needed part of a ReadyToRun publish plus verification and uploads.

This change keeps every test and publish form: the same test projects,
both selected publish forms for `galaxy-runtime`, `galaxy` and
`IdentityProbe`, their verification, and all existing gate evidence. It does
not move, skip or overlap work. It only lets the job finish.

## Consequences

This adds 15 minutes of headroom to a capped job; it does not speed it up.
A hung `win-x64` main job can occupy a runner for up to 15 more minutes;
existing test hang limits still apply. Subsequent main runs must show
whether 70 minutes is sufficient. Reducing the job's time is tracked in
[intergalactive/galaxy#433](https://github.com/intergalactive/galaxy/issues/433).
