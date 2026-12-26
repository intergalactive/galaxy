# CI timing and advisory budgets

Measure first. Nothing in this report changes the required `gate`, launch
conditions, job ceilings, test inventory, or publish coverage.

| Cohort | Advisory target |
| --- | --- |
| Three-RID publish PRs | p90 ≤25 min from run creation to `gate`; p50 ≤70 native runner-minutes |
| Full matrix | Per-RID p90 runner duration ≤80% of that leg's ceiling (24 min at a 30-min ceiling) |

These are starting targets after tuning, not measured promises. The
[machine-readable budgets](../ci/ci-budgets.json) require 30 comparable
first-attempt successes before reporting `within` or `over`. Review every
aborted attempt separately. Review a sustained regression of more than 10%
over three windows or any ceiling hit; when making an exception, record its
owner and expiry. Do not interpret hosted queue variance as a code regression.

## What is measured

- Both product scripts emit the same `ci-phase` markers and append timestamped
  events. The timing report covers identity, build (including implicit restore),
  catalog, tests, evidence collection, the connection probe where applicable,
  each executable/form publish, and verification/packaging. SDK setup and
  runner provisioning are outside the script; use Actions step timestamps
  for those, including the combined Alpine step. No additional restore runs.
- `cold` and `warm` mean the NuGet global packages directory is empty/missing
  or contains entries, respectively, before the script starts. They do not
  imply a measured cache hit or that every output was rebuilt. A missing
  journal means cache state is unknown.
- TRX counts and durations come from individual test results, including
  theory rows. Slow methods are sorted by summed case duration, not elapsed
  wall time, and their argument values are not copied into the report.
  Malformed and missing inputs are not treated as passing evidence.
- The report runs on test failures as well as successes and uses already-staged TRX files; no
  diagnostics upload is replaced. An unfinished phase has no duration, and
  an interval spanning a missing marker is not assigned to either phase.
  Reporting is skipped near the product deadline. Cancellation or a hard job timeout can prevent the reporting step itself;
  recover the last `ci-phase` marker from the log when available.
- The history collector joins the selected CI or nightly runs to their
  attempt-specific job records. Queue is job creation to start, native time
  is execution start to finish, and gate wall time is first-attempt run
  creation to gate completion. Failed-step completion estimates first
  observed failure; verify suspected timeouts from Actions annotations.
  Reused job intervals are not counted as new retry work. Never count an
  unstarted cancellation as elapsed runner time.

## Collect and retain history

From the repository root with an authenticated `gh`, download `ci-timing`
artifacts for a reviewed sample and pass the same run IDs to the read-only
collector. Here `RUN_ID` is a completed CI or Product CI nightly run:

```bash
gh run download RUN_ID --repo intergalactive/galaxy \
  --pattern 'ci-timing-*' --dir artifacts/ci-history/RUN_ID
python3 ci/ci_history.py --repo intergalactive/galaxy \
  --reports artifacts/ci-history --observations RUN_ID
```

Batch up to 30 explicit run IDs per call. Reports are optional for inspecting
API timing and are not required for budget samples. The collector gets the
plan, job ceiling and publish-form selection from the Actions cohort
step name, and confirms publishing with the required upload steps.
Older successful combined uploads imply both forms. For older jobs without that
metadata, it uses the event and historical ceilings explicitly recorded in
the budget file. Missing publish, ceiling or timestamp metadata is listed
under `unclassifiable_attempts`; available elapsed time remains visible
without treating unknown metadata as a match for a known budget.
Compare gate wall time by the entire executed matrix, including retired
targets in historical runs, and the Wire job selection. A skipped Wire
job and a missing Wire record are separate cohorts. Supported
runner-minute totals still exclude retired targets. Compare runs by
event, plan, exact RID and per-RID publish-form sets; per-RID phase
detail additionally separates measured cache states. Budget percentiles
do not split missing artifacts into a separate cache cohort. The collector
warns about malformed timing files and continues without them.
Percentiles use nearest rank. Record the UTC
window, run IDs, exclusions, sample sizes, p50/p90/p95, and any budget or
abort findings here through review before artifacts expire. Retain the
aggregates, not raw test logs or case arguments.

## Reviewed baseline

| UTC period | Cohort | Evidence and aggregate |
| --- | --- | --- |
| 2026-12-24, 05:49–18:37 | Historical CI research, 100 runs; timing excludes Intel Mac | [Research and methodology](https://github.com/intergalactive/galaxy/issues/433#issuecomment-8043188721). 41 confirmed ceiling hits across 33 runs; do not combine cancellations or retries with successful baseline samples. |
| 2026-12-24 | One main run, seven supported legs | [Run 51620675936](https://github.com/intergalactive/galaxy/actions/runs/51620675936): 170.5 native runner-minutes; tests 85.0, build/catalog 35.4 after initial restore, ReadyToRun 27.6, NativeAOT 13.7, other 8.8. This single historical run does not establish a percentile or a budget outcome. |
