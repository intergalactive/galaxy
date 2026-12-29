# CI timing and advisory budgets

Measure first. Advisory targets do not change the required `gate`,
launch conditions, test inventory, job ceilings, or publish coverage.
Policy decisions and their supporting measurements are recorded separately below.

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
- For the OS coverage job on a product PR, compare verifier download plus
  verification against the source-build fallback step. The
  [reuse decision](adr/0181-reuse-the-pr-os-coverage-verifier.md) does not
  change the evidence checked by `gate`.
- The history collector joins the selected CI or nightly runs to their
  attempt-specific job records. Queue is job creation to start, native time
  is execution start to finish, and gate wall time is first-attempt run
  creation to gate completion. Failed-step completion estimates first
  observed failure; verify suspected timeouts from Actions annotations.
  Reused job intervals are not counted as new retry work. Never count an
  unstarted cancellation as elapsed runner time.

### Build detail (2026-12-29)

The existing advisory `ci-timing` report records the resolved SDK, runner
image (or Alpine release when containerized), RID, commit and attempt, initial
NuGet state, publish forms, connection probe selection and clean-build tier.
Missing metadata is unknown. Each suite records distinct TRX test IDs, result
rows and skips, not discovery inventory or case arguments.

The initial solution restore proxy starts at the first restore banner and
ends at the last restore result in that initial output block. Nested
restores stay in their parent phase; there is no separate restore invocation.
The same build/test/publish runs sample their descendant processes about
every two seconds and write only the timestamp and matching activity classes:

| Class | Observation |
| --- | --- |
| `clock_fixture` | Nested Debug builds of `TestChildFixture` or `galaxy-runtime` |
| `jit_fixture`, `aot_fixture` | Other nested `dotnet build`/`publish` in build or test; `PublishAot=true` or `IlcCompile` identifies AOT |
| `generator` | SchemaGen or SettingsGen command host |
| `ilc`, `crossgen` | ILC or crossgen2 process, in fixture tests, the connection probe or a product publish |

These are sampled wall intervals, not CPU time or MSBuild target totals.
Short processes can be missed; identical simultaneous workers do not add
another runner-second. Each sample represents the neighboring half gaps,
clipped to a closed outer phase. Gaps longer than four seconds and unfinished
phases are not estimated. The report gives sample coverage, a union of
classified time, overlapping time, and individual classes. Do not sum
classes or add any of them (including restore) to their outer phase. History
subtracts only closed outer phases from job time; the remainder includes
setup, uploads and unclosed time. It groups build detail by cache, SDK, image,
test tier and probe selection within the existing per-RID publish cohorts.
Absent samples and unobserved classes are not evidence of zero cost. Use the
attempt conclusion and last available phase for aborts.

Calibrate against matched local MSBuild binlogs before proposing a build
optimization. Use the same SHA, host/RID, SDK, properties and starting
output/cache state; append `-bl:artifacts/<name>.binlog;ProjectImports=None`
as one argument to the exact measured build, fixture or publish command in
the local trace. Compare restore and the corresponding generator, ILC and
crossgen target/task intervals against the sampled wall spans, retaining
overlap. A parent binlog does not include work inside separate MSBuild child
processes; trace those invocations explicitly on a local reproduction.
Keep raw binlogs local. Neither the telemetry nor calibration changes `gate`
or credits a runner-minute saving.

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

## Post-stack sample (2026-12-26)

Snapshot: 05:41:24–07:04 UTC, starting at `986da0e7`. The matched PR
sample is four first-attempt green runs with seven legs and four
publishing RIDs:
[51908952608](https://github.com/intergalactive/galaxy/actions/runs/51908952608),
[51908735101](https://github.com/intergalactive/galaxy/actions/runs/51908735101),
[51906938694](https://github.com/intergalactive/galaxy/actions/runs/51906938694),
and [51906871964](https://github.com/intergalactive/galaxy/actions/runs/51906871964).
The main columns are from the first runs at
[`986da0e7`](https://github.com/intergalactive/galaxy/actions/runs/51904381907)
and [`ec3b5f11` (#526)](https://github.com/intergalactive/galaxy/actions/runs/51907762026).
Use job start-to-end for wall time, job creation-to-start for queue, and
matched `ci-timing-*-attempt-1` reports for phases. Build includes catalog
and may include restore; publish is the sum of per-form build phases
before verification. Dashes mean the form did not run or telemetry was
missing, not zero duration. Durations below are seconds.

| RID | Baseline PR wall | Post-stack PR wall / max | Queue median | Baseline test / build / AOT / R2R | Post-stack test / build / AOT / R2R |
| --- | ---: | ---: | ---: | ---: | ---: |
| linux-x64 | 1,256 | 1,690 / 1,845 | 2 | 609 / 229 / 95 / 189 | 766 / 410 / 119 / 220 |
| linux-arm64 | 1,063 | 1,139 / 1,415 | 4 | 722 / 306 / — / — | 695 / 411 / — / — |
| linux-musl-x64 | 1,065 | 1,492 / 1,942 | 2 | 694 / 315 / — / — | 958 / 470 / — / — |
| linux-musl-arm64 | 1,749 | 1,980 / 2,082 | 4 | 824 / 399 / 156 / 307 | 941 / 520 / 166 / 307 |
| osx-arm64 | 1,273 | 1,904 / 2,059 | 3 | 693 / 300 / 106 / 199 | 910 / 486 / 138 / 249 |
| win-x64 | 1,552 | 1,875 / 2,068 | 2 | 806 / 323 / 116 / 239 | 931 / 490 / 140 / 262 |
| win-arm64 | 1,208 | 1,582 / 1,684 | 2 | 806 / 348 / — / — | 986 / 527 / — / — |

PR native runner time was 195.8 minutes median (baseline 154.7),
while native wall was 34.5 minutes median (baseline 41.8) and the gate
tail was 33–45 seconds. The longest PR legs were musl ARM64 (34:42),
Windows x64 (34:28) and Mac ARM64 (34:19). Mac queue was 3 seconds
median versus 17.7 minutes in the original sample; no matched job waited
more than 7 seconds. This is a queue-load difference, not proof of a
code-speed improvement. Tests were the largest phase throughout. The
older build timings exclude an approximate initial restore, so the
build columns are directional comparisons only.

| RID | Stack: wall / queue | Stack: test / build / AOT / R2R | #526: wall / queue | #526: test / build / AOT / R2R |
| --- | ---: | ---: | ---: | ---: |
| linux-x64 | 1,752 / 1 | 810 / 409 / 125 / 243 | 1,590 / 2 | 729 / 361 / 112 / 214 |
| linux-arm64 | 1,735 / 4 | 857 / 447 / 142 / 251 | 1,764 / 4 | 868 / 455 / 144 / 260 |
| linux-musl-x64 | 1,323 / 1 | 647 / 303 / 98 / 220 | 1,549 / 1 | 740 / 395 / 122 / 232 |
| linux-musl-arm64 | 1,925 / 4 | 892 / 542 / 157 / 290 | 1,985 / 4 | 967 / 519 / 156 / 298 |
| osx-arm64 | 1,940 / 2 | 976 / 506 / 141 / 252 | 2,107 / 4 | 1,058 / 525 / 154 / 294 |
| win-x64 | 1,381 / 1 | 704 / 340 / 101 / 201 | 2,489 / 2 | 1,204 / 722 / 179 / 338 |
| win-arm64 | 1,808 timeout / 1 | — | 1,808 timeout / 2 | — |

Linux ARM64 main timings come from the same phase markers in job logs
because timing artifacts were absent. Main consumed 197.7 and 221.5
native runner-minutes respectively,
including two annotation-confirmed Windows ARM64 timeouts, versus the
historical single green run's 170.5. At #526, Windows x64 was longest
(41:29); Linux x64 went from 29:12 to 26:30, with test time falling
81 seconds, but other legs rose. The [#526 PR run](https://github.com/intergalactive/galaxy/actions/runs/51904433700)
used no product publishing and consumed 161.8 native runner-minutes;
its longest leg was Windows x64 (30:57). Do not infer a causal #526
speedup from these unmatched executions. The PR queue, running-only
durations, and successful timing artifacts all exclude unrelated
superseded attempts. These small cohorts are not budget verdicts.

The existing Linux x64 hook-enabled startup fixture spent 89–107 seconds
(103 median) between its start log and its negative-control success in
the six publishing runs above. Moving it to the existing parallel
compile job removes that serial work from the product leg while keeping
the shipped-binary check immediately before upload. In a replay of
those timestamps, the compile job took 108–168 seconds before the move,
had at least 29:33 of slack to the last native job, and Linux x64 was
never last. Charging the full observed fixture span to the compile job
puts its modeled wall time at no more than 275 seconds, below its
600-second ceiling. Expect roughly 1.7 minutes earlier Linux evidence,
not a faster overall gate for this sample or a reduction in total
compute. The replay is not a post-change CI measurement. Alpine
provisioning took only 12–22 seconds in three sampled musl ARM64 logs,
making a cache trial less compelling than this measured serial tail.

## macOS ARM64 PR ceiling (2026-12-28)

For [intergalactive/galaxy#504](https://github.com/intergalactive/galaxy/issues/504),
sampled the latest 35 completed PR CI runs created from 01:32:32 to
08:40:47 UTC on December 28. Included the 16 successful first-attempt native
`osx-arm64` jobs that selected both forms, regardless of the parent run's
conclusion. Excluded eight failed and five cancelled Mac jobs, one retry,
and five successful Mac jobs that published neither form.

| macOS ARM64 PR timing | n | p50 | p90 | p95 |
| --- | ---: | ---: | ---: | ---: |
| Observed job wall time (both forms) | 16 | 34:03 | 40:34 | 40:43 |
| ReadyToRun build/staging intervals | 16 | 4:23 | 4:50 | 4:55 |
| Paired estimate without ReadyToRun | 16 | 29:39 | 35:39 | 36:20 |

Nearest-rank percentiles are in minutes:seconds, excluding runner queue.
Use `gh run list --workflow ci.yml --event pull_request --status completed`
to select the runs and `gh run view RUN_ID --json jobs,attempt` for the
job, combined native step, and cohort timestamps. The API exposes build,
test and publish as a single step, so use the job log's `ci-phase` markers
inside that step to sum each `r2r:*` start to the next phase marker.
Subtract that sum from the same job's wall time before taking percentiles.
This estimate keeps all verification and packaging overhead in the wall
time; it is not a post-change AOT-only measurement or a budget verdict.

Set the PR ceiling to **45 minutes**: the estimated p95 of 36:20 is
80.7% of that ceiling, leaving **8:40** of headroom. This uses the
[85% headroom reference](adr/0081-ci-publish-matrix-and-time-budget.md#update-2026-12-27-headroom-for-four-product-legs)
and rounds up to a five-minute ceiling. Non-PR Mac jobs retain 55 minutes
and other RID ceilings are unchanged. See [ADR-0180](adr/0180-nativeaot-only-pr-product-publishing.md).

Included run IDs:
`52258754097`, `52253799813`, `52253057708`, `52250986210`, `52249002612`,
`52239912742`, `52234129920`, `52228406008`, `52221917898`, `52215499435`,
`52213271920`, `52213259308`, `52211233055`, `52208450901`, `52207364240`,
`52203923543`.

## Ubuntu prerequisite bound (2026-12-29)

The [CI usage review](https://github.com/intergalactive/galaxy/issues/433#issuecomment-8195524008)
found a 54:59 Ubuntu apt stall before any build; 85 successful PR steps
had a median of 12 seconds and a maximum of 24 seconds. The product Ubuntu
step now has a three-minute ceiling, 15-second HTTP/HTTPS connection and
data timeouts, and a package status check for `clang` and `zlib1g-dev`.
Apt keeps its default fetch retries and can still use existing indexes
after a transient refresh warning. Feed handling, package selection,
Alpine provisioning and product job budgets are unchanged. Expect about
52 runner-minutes saved if the stall recurs, zero if it does not. Track
provisioning failures over the next 30 full attempts before claiming a
measured saving.
