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
  failed test (qualified method and case ID from TRX, or a qualified test
  from VSTest logs), falling back to the failing step. Suppress aggregate
  failures explained by an upstream failure. Hang diagnostics alone do not
  count as TRX evidence for OS coverage.
- Preserve the first bad SHA and link the failing job and logs. Compare the
  bad SHA with the last observed green SHA of the same nightly leg, including
  executions not repeated in a partial rerun. Report the failure even if that
  history is unavailable. Comment once per product attempt and reopen the
  same issue on recurrence. A reporter-only rerun retries the original
  failure report without contributing recovery evidence. For any historical
  failure report, including a product rerun, if newer runs prove recovery
  after the latest observed failure, record the old failure and the verifying
  run attempt without leaving a P0 open.
- Close an issue only after that leg completes successfully in a newer
  nightly or equivalent dispatch after the latest failure observed in
  Actions. For `flaky` issues, require two consecutive clean runs after the
  last failure. Missing, skipped and cancelled legs do not count as clean.
  A reporter-only retry can finish a close backed by the original attempt's
  recorded clean marker without counting another run.
- `P0` takes precedence over all other work. The owner enforces stop-the-line.
  The nightly does not change required statuses, automatically block merges or
  revert commits. Other scheduled reporters retain the
  [ADR-0054 policy](0054-ci-gate-phase-exit-and-scheduled-failures.md).

## Consequences

The full matrix consumes runner time once a night instead of being required on
every PR. Repeated failures do not create an issue every night. Failures with no
test identity available group by step, so distinct causes in the same step
can share an issue.

## Update (2026-12-24)

Full nightlies cover the seven supported RIDs in
[ADR-0003](0003-build-identity-and-ci-matrix.md#update-2026-12-24).
The reporter reconciles issues for supported RID legs and still reports
other required nightly jobs. It does not file new Intel Mac issues or treat
retirement as recovery. The P0 and deduplication policies are unchanged.

A runner-confirmed job timeout is a P0 and deduplicates by leg and timed
out step, even when Actions records the job as cancelled or no TRX was
uploaded. Manual cancellation is not a failure or a recovery signal.
An annotated runner queue timeout is a separate infrastructure failure.
A cancelled run may report a proven timeout, but its successful sibling
jobs cannot close issues.
When no underlying job explains a red product gate, report the gate
failure instead of suppressing it. A failed reporter with a green product
gate is a reporting bug (P1), even when it timed out or the watchdog also
records a recovery. The watchdog files that P1 before planning or writing
product recovery. It is not a product P0. Nightly failure writes persist
the chosen fingerprints for each run, attempt and job. On replay, the
reporter retries missing writes without changing fingerprints when new
logs become available. Before closing an issue, it treats annotated
timeouts in newer historical attempts as red, even if Actions recorded
those attempts' jobs as cancelled.

Store one retry plan per job attempt. When it cannot fit inline, publish
one job-level P0 with the number of omitted failure details, then store the
full plan in bounded, numbered comments on that issue. A failed comment
write does not suppress the alert; a retry checks which chunks arrived.
If a job's retry plan cannot be recovered, report the other jobs and mark
the reporter unsuccessful so the missing plan can be retried.

## Update (2026-12-26): Report failures on pushes to main

[Main CI reporter](../../.github/workflows/main-ci-reporter.yml) checks
completed `CI` pushes to `main` in this repository. It runs the reporter
from the trusted default-branch checkout. It never checks out the source
run's SHA or executes artifact contents. The issue-writer has only read access to
Actions, Checks, commits and PR metadata, and write access to issues.

One open `bug` / `P0` issue tracks main CI. The reporter comments once per
failed attempt using the same bot-owned event receipts as nightly reporting.
Closed incidents also suppress exact replays but are never updated.
The reporter records the failing jobs, the commit and its associated PR when available,
and collects qualified test names from TRX or job logs within a shared
deadline. It does not copy raw logs or test arguments. An Actions timeout
annotation on a cancelled job makes that job red, as for nightly runs.
Ordinary cancellations do not file, and cancellations never signal recovery.

Do not report a failure superseded by a newer successful main push or a
successful retry of the same push. Order by CI run number and then by
attempt, not by webhook delivery time. A later cancelled or in-progress
retry does not erase an intervening success.
If newer green evidence is unavailable, report the failure rather than
silently dropping it. The first newer green attempt after the latest
reported failure leaves a recovery comment unless a newer failed attempt
is visible, including a confirmed timeout or a failure followed by a
cancelled retry. It does not close the issue; a human or the fix PR does
that. This does not change required checks.

## Update (2026-12-29): Partial reruns and unrecorded history

For a non-`flaky` issue, recovery uses each leg's latest execution in a
newer nightly, even when a partial rerun did not repeat that leg. The clean
marker records the attempt in which the leg passed. A red execution in any
attempt of a newer run still rules out recovery. `flaky` issues still
require two consecutive clean runs, judged by each run's latest attempt.

A failure report skips only attempts already recorded on the issue. An
unrecorded failure older than the issue's latest recorded event is
appended as history without reopening a recovered issue.
