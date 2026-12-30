# Galaxy benchmarks

`galaxy-bench` measures both the real runtime through the .NET stdio SDK and
the JIT echo fixture. Pull requests that already run the
[product matrix](../.github/workflows/ci.yml) publish advisory
`startup-probe-<rid>` startup, diff, request-build, image-stage and size-recovery reports
from its existing Release outputs. There is no
separate PR benchmark matrix. Probes run after required uploads, have a
90-second process deadline, and skip when the product job is near its deadline.
At the deadline, `ci/startup-probe-deadline.py` kills the whole probe tree,
including runtimes launched late or orphaned: a Job Object on Windows, and on
Unix a process group plus a stop-then-kill loop (with a subreaper on Linux).
Manual runs (including the P02 phase exit) publish full advisory `bench-<rid>`
reports and validated `startup-baseline/<rid>.json` snapshots for all seven
native [targets](../ci/runners.md).
When enabled, the [nightly workflow](../.github/workflows/bench.yml) runs the
full suite on pinned Linux and Windows x64 hosts and enforces startup, diff,
request-build, image-stage and size-recovery tolerances when a matching
baseline exists. Hosted Apple Silicon results are advisory.

## Run and compare

From the repository root with the [pinned SDKs](../global.json):

```bash
dotnet build Galaxy.slnx -c Release
bench=bench/Galaxy.Bench/bin/Release/net11.0/galaxy-bench.dll
runtime=src/galaxy-runtime/bin/Release/net11.0/galaxy-runtime # add .exe on Windows
dotnet run --project bench/Galaxy.Bench/Galaxy.Bench.gsproj -c Release --no-build -- \
  run bench/echo.json report.json --runtime "$runtime" --diff true --request-build true \
  --image-stage true --size-recovery true --n 30 --commit "$(git rev-parse HEAD)"
dotnet "$bench" compare-startup report.json bench/baselines bench/tolerances.json --mode report

# Lightweight PR-style measurement (no echo fixture)
dotnet run --project bench/Galaxy.Bench/Galaxy.Bench.gsproj -c Release --no-build -- \
  startup "$runtime" startup.json --diff true --request-build true \
  --image-stage true --size-recovery true --n 3 --commit "$(git rev-parse HEAD)"

# Standalone fixture comparison (unchanged, never gates)
dotnet "$bench" run bench/echo.json baseline.json --commit "$(git rev-parse HEAD)"
dotnet "$bench" run bench/echo.json candidate.json --warmup 1 --n 10 --commit "$(git rev-parse HEAD)"
dotnet "$bench" compare baseline.json candidate.json --ms 200 --percent 10
```

Adapt [echo.json](echo.json) to point `path` and `argv` at a trusted, disposable
target. The harness deliberately kills the cold target and its descendants
once per trial. `workingDirectory` is relative to the invoking directory.
`env` overrides inherited environment
variables. By default the adapter sends `probeFrame` as a UTF-8 line with LF,
skipping stdout lines until one equals `replyPredicate` (default: the probe
itself). Set `"framing": "content-length"` to send and match UTF-8 bodies with
byte-counted `Content-Length` headers and a CRLF blank line.
Use a repeatable request. A `null` or omitted `shutdownTrigger` closes stdin;
otherwise the harness sends the trigger using the selected framing. The library accepts a
`Func[string, bool]` for replies that need parsing rather than exact equality.

Set `--form jit|aot|r2r`, `--rid`, `--runner-label` and `--commit` to describe
the **target**. Defaults are `jit`, host RID, `local` and `GITHUB_SHA` or
`unknown`. Use matching workloads and machines when comparing. `compare` flags
an increase in median of at least 200 ms **or** 10% by default. The absolute
threshold only applies to `ms`. Missing, unavailable or differently measured
values are not compared. Diagnostics, including comparison input errors, never
change its zero exit code. This command is separate from `compare-startup`.

## Measurements

One warmup trial and ten measured trials are the defaults. The PR probe
measures three startup trials; manual and nightly runs measure thirty.
Each SDK trial starts a fresh runtime with a private data directory, responds
to `connect` and then `ping`, and stops through the SDK. It does not clear the
OS disk cache. Harness/SDK setup, fixture traffic, builds and teardown are
outside the SDK timing samples.

| Metric | Measurement |
| --- | --- |
| `startup.cold_to_connect` | With `--runtime`: SDK child launch to receipt of the `connect` response. Legacy fixture-only reports use this key for launch to first matching echo. |
| `startup.time_to_first_response` | With `--runtime`: the same launch to the response to the first post-connect request (`ping`). Advisory only. |
| `recovery.crash_to_first_response` | Terminate the cold process tree, wait for the root to exit, relaunch and await the first matching reply. This includes tree enumeration and simulates recovery until P04. |
| `transport.per_frame_overhead.stdio` | Mean round trip over 32 serial probe/reply exchanges on the replacement process. Includes target handling; use an echo probe to minimize it. `socket` and `inprocess` are unavailable until P22. |
| `memory.rss_idle`, `memory.rss_load` | Resident bytes after connection without outstanding requests, then while a separate loop continuously exchanges probes. |
| `threads.worker_count` | Total OS threads in the target during load, not just managed thread-pool workers. |
| `shutdown.latency` | Trigger or stdin close to exit. Exceeding the 5 s budget prints a diagnostic; a 15 s safety timeout bounds individual probes and exit waits. |

[ProcessProbe](Galaxy.Bench/ProcessProbe.gs) uses Linux `/proc/<pid>/status`
(`VmRSS`, `Threads`), macOS `proc_pidinfo(PROC_PIDTASKINFO)` and Windows
`WorkingSet64`/`Threads.Count`. The [acceptance tests](../test/Galaxy.Bench.Tests/BenchmarkTests.gs)
measure a child before and after adding eight sleeping threads and touching
64 MiB, then check for at least eight more threads and 48 MiB more resident.
Run them with `dotnet test test/Galaxy.Bench.Tests/Galaxy.Bench.Tests.gsproj -c Release --logger "console;verbosity=detailed"`
to see the actual deltas.

[Report v1](report.schema.json) records sample order, minimum, median (mean of
the middle pair for even counts) and nearest-rank p95. The executable uses
`Utf8JsonWriter` and `JsonDocument`. Only the tests depend on JsonSchema.Net;
they validate CLI and library reports against the checked-in Draft 2020-12
schema and reject deliberately corrupted examples.

## Record baselines and compare

[Baseline inventory](baselines/README.md) lists the expected RIDs. Enforced
baselines are reviewed snapshots of pinned CI `report.json` artifacts, not
automatically refreshed. Download from the run you intend to use (for example
`gh run download RUN_ID -n bench-pinned-linux-x64 -D downloaded`), then run:

```bash
dotnet "$bench" record-startup-baseline downloaded/report.json bench/baselines
git status --short -- bench/baselines
```

The command takes the RID from the report and writes `<rid>.json`. Review
and commit that file. Keep baseline and candidate build form and warmup count
identical, and use the same sample count for enforcement. Use the
`bench-pinned-<rid>` artifacts for the
enforced x64 baselines; the other targets can use their hosted artifacts for
advisory comparison. Do not mix hosts for enforcement. Re-record after a
deliberate change of hardware, runner image or methodology.

The comparison reports p50 (the report's `median`) and p95 in each metric's unit.
[Both startup metrics](report.schema.json) must have exactly `n` finite,
nonnegative samples and summaries that agree with the recomputed percentiles.
[Tolerances](tolerances.json) allow up to +10% p50 and +15% p95 on each OS
for cold SDK startup and all three measurements of each hot path.
Exceeding either is a regression. The default `--mode report` prints findings
and exits successfully; `--mode enforce` exits `1` for regressions and `2` for
invalid comparison inputs. A missing baseline is report-only for a valid
candidate. Advisory probes compare both percentiles even when sample counts
differ, but mark p95 as low confidence when the candidate has fewer samples:
with three trials, nearest-rank p95 is just the slowest trial. Different
build forms or warmup counts still prevent comparison.
The pinned runners are pending [intergalactive/galaxy#214](https://github.com/intergalactive/galaxy/issues/214).
Follow the [runner setup and opt-in instructions](../ci/runners.md#pinned-benchmark-runners)
after provisioning both hosts. Each runner needs Bash (Git Bash on Windows)
and access to the pinned .NET SDK and build dependencies.

## Hot paths

The `--diff true` flag runs the shared unified diff on 1,024 lines with
32 separated edits. The `diff` metric times generation in process; input
construction is outside the warm samples. `diff.allocated_bytes` measures
managed bytes allocated on that thread during the same invocation.
`diff.cold_start` measures fresh benchmark process launch through fixture
construction, first diff, and exit, without clearing the OS cache. The CI
reports and baseline snapshots carry all three. A startup-only baseline
continues to compare startup while reporting diff without enforcement until
a pinned diff snapshot is recorded.

The `--request-build true` flag builds an Anthropic request with 32 prior
exchanges and one tool. `request_build` times route and client setup, history,
tools, options, headers, conversion and serialization, without sending the
request. `request_build.allocated_bytes` measures managed allocation on the
same thread. `request_build.cold_start` includes fresh process launch,
fixture setup, the first build and exit. PR reports include all three.

The `--size-recovery true` flag builds an oversized Messages request, finds
a fitting copy by omitting historical images, then rebuilds it for retry
without sending it. The fixture uses a 192 KiB cap to keep sampling cheap;
it measures the actual serialized bodies. `oversized_request_recovery` is
elapsed time, `.allocated_bytes` counts same-thread managed allocations, and
`.cold_start` measures fresh process launch through first recovery and exit.
PR reports include all three. The pinned workflow records all three in its
baseline artifact and enforces them against a reviewed pinned baseline.

The `--image-stage true` flag stages a one-pixel PNG through the runtime's
attachment preparation with an authorized in-memory workspace seam and an
in-memory asset sink. `image_stage` measures stat, stream reading, encoding
and construction of the recorded attachment; disk I/O and provider traffic
are outside the sample. `image_stage.allocated_bytes` counts managed bytes
on the measuring thread, and `image_stage.cold_start` includes fresh
process launch, fixture construction, the first staging and exit. This
does not measure image validation or resizing.

The `--tool-result-ownership true` flag measures delivery of an accepted tool
result to the internal message sink and durable completion-event sink. It
records steady-state time, managed allocations, and the first delivery in a
fresh process. The nightly pinned workflow records all three in its baseline
artifact. The workload runs only on the pinned nightly job, not on PRs.
That job enforces its tolerances once a matching reproducible pinned
baseline is reviewed and committed; before then it reports measurements only.

Pass a [HotPathSuite](Galaxy.Bench/HotPathSuite.gs) to `BenchmarkRunner.Run`:

```text
let suite = HotPathSuite()
suite.Register("image_stage", () -> StageImageFixture())
let json = BenchmarkRunner.Run(target, options, suite).ToJson()
```

The host accepts eleven exact, case-sensitive hot-path IDs and two
report-only redaction baselines. Each action runs `warmup` times and
then once per sample. Only measured invocations appear under `hotPath`;
passing `nil` omits the section.

Opt in to the in-process redaction benchmarks by adding `--redaction true`
to `run`. Neither runs in PR CI:

- `redaction_1mib_100` filters 1 MiB of ASCII log output containing all 100
  synthetic registered values once each.
- `redaction_1mib_shared_prefix_1024` registers 1,024 distinct client values
  with a 200-character common prefix. The 1 MiB input repeats that prefix
  without completing any value, stressing failure-link traversal.

Setup and index compilation are outside the samples. The report
includes milliseconds and `medianMiBPerSecond` (1,000 divided by median ms).
This measures the benchmark host, independent of the child target's build form.

**BenchmarkDotNet probe (Linux x64, 2026-12-17):** With .NET SDK 11.0.101 and
compiler version 0.6.85, BenchmarkDotNet 0.15.8 rejected a default sealed
benchmark class. An `open` class with one `@Benchmark` method completed one
`Job.Dry.WithToolchain(InProcessNoEmitToolchain.Instance)` benchmark on .NET
11.0.1 despite a non-fatal priority warning. The isolated Release output was
33 MiB versus about 420 KiB for the harness. To avoid that dependency and
keep the run counts explicit, the host uses `Stopwatch` with fixed warmup and
sample counts.

## S7 build-form record

When measurements are available, `galaxy-spikecheck` requires the normal
target verdict table plus these named `Field: value` entries outside code
fences in `spikes/S7-build-form/VERDICT.md`:

- `AOT binary size` and `R2R binary size`: numeric sizes with units. Specify
  S8, S9 and S10 (or `S8–S10`) assets in each size value or in one common
  `Included assets` field.
- `Start` (cold latency with units), `RSS` (resident size with units),
  `Warnings` (trim/AOT), `ICU`, `Asset layout`.
  Use `none` for no warnings or no ICU requirement, not a placeholder.
- One `<spike> AOT verdict` for each of S1, S2, S11, S8, S9 and S10, using
  `pass`, `pass-with-workaround`, `fail` or `not-run`. S6 concerns the C ABI
  and is excluded. An AOT `fail` requires both `Owner Decision` and
  `Blocked Phases` [under ADR 0003](../docs/adr/0003-build-identity-and-ci-matrix.md),
  even when no target row fails.
- `Recommended Form`: exactly `aot` or `r2r`.

The S11 entry in [Toolchain checks](../.github/workflows/toolchain-checks.yml)
collects S7 evidence on the same native RIDs, separate from the startup benchmark. See the
[verdict](../spikes/S7-build-form/VERDICT.md) for reproduction, limitations
and evidence. NativeAOT is the shipping form; ReadyToRun is an unshipped
contingency. See the [recorded release decisions](../docs/adr/0038-s7-sidecar-build-form-measurements.md#owner-decisions-2026-12-22)
for package names, native asset layout, wheel tags, and MXC sandbox deployment.
Use the S7 artifact's `completion.json` for combined S8–S11 deployment sizes;
the v1 benchmark report records timings and memory, not package bytes.

Dispatch [Phase exit](../.github/workflows/phase-exit.yml) with `phase=P00`
to collect the full CI and smoke benchmark evidence on one `main` commit.
CI uses the [JSON verdict files](../spikes/README.md) to check acceptance and
blockers and cross-checks target coverage against the verdict tables. This
dispatch does not collect S7 measurements or check linked upstream issues.
