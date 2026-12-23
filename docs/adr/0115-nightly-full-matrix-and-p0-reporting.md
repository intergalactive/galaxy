# ADR-0115: Nightly full product matrix and P0 reporting

- **Status:** Accepted
- **Date:** 2026-12-23

## Context

Running fewer RIDs on pull requests reduces queue time, but makes it easier
for target-specific regressions to reach `main`. The product needs a regular
full-matrix check and a clear signal for failures outside the PR matrix.

## Decision

- Run [Product CI nightly](../../.github/workflows/nightly-ci.yml) at 06:17 UTC,
  before the 07:00 UTC benchmark. Reuse [CI](../../.github/workflows/ci.yml) with
  all eight [RID legs](../../ci/runners.md#target-matrix), publishing and Wire
  conformance. Only trusted schedules and explicit dispatches on `main` report.
  Serialize nightly runs without cancelling a run in progress.
- Run the reporter after the CI call, whether it passes or fails. Only the
  reporter has issue-write permission. File `P0` by workflow, RID or job, and
  failed test (from TRX or VSTest logs), falling back to the failing step.
  Suppress aggregate failures explained by an upstream failure.
- Preserve the first bad SHA, link the failing job and logs, and compare the
  bad SHA with the last observed green SHA of the same nightly leg, if
  available. Comment once per run attempt and reopen the same issue on
  recurrence.
- Close an issue only after that leg completes successfully in a newer
  nightly or equivalent dispatch. For `flaky` issues, require two
  consecutive clean runs after the last failure. Missing, skipped and
  cancelled legs do not count as clean.
- `P0` takes precedence over all other work. The owner enforces stop-the-line.
  The nightly does not change required statuses, automatically block merges or
  revert commits. Other scheduled reporters retain the
  [ADR-0054 policy](0054-ci-gate-phase-exit-and-scheduled-failures.md).

## Consequences

The full matrix consumes runner time once a night instead of being required on
every PR. Repeated failures do not create an issue every night. Failures with no
test identity available group by step, so distinct causes in the same step
can share an issue.
