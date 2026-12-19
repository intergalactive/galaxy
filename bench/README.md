# Galaxy benchmarks

`galaxy-bench` is a G# executable and referenceable library. The
[nightly/manual workflow](../.github/workflows/bench.yml) runs a **JIT echo
fixture**, not the product, on the eight native [runners](../ci/runners.md).
Each `bench-<rid>` artifact contains `report.json`. These are smoke measurements,
not S7 evidence or performance gates.

## Run and compare

From the repository root with the [pinned SDKs](../global.json):

```bash
dotnet build Galaxy.slnx -c Release
bench=bench/Galaxy.Bench/bin/Release/net11.0/galaxy-bench.dll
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
change its zero exit code. Performance gates start in P02.

## Measurements

One warmup trial and ten measured trials are the defaults. Each trial starts
two fresh processes; it does not clear the OS disk cache.

| Metric | Measurement |
| --- | --- |
| `startup.cold_to_connect` | Start of process launch to first matching reply. |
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

## Hot paths

Pass a [HotPathSuite](Galaxy.Bench/HotPathSuite.gs) to `BenchmarkRunner.Run`:

```gsharp
let suite = HotPathSuite()
suite.Register("diff", () -> RunDiffFixture())
let json = BenchmarkRunner.Run(target, options, suite).ToJson()
```

The host accepts the eleven exact, case-sensitive 00 §7.1 IDs and two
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
Gsharp.NET.Sdk 0.6.85, BenchmarkDotNet 0.15.8 rejected a default sealed G#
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

The [S11 workflow](../.github/workflows/spike-s11.yml) collects S7 evidence on
the same native RIDs, separate from the nightly echo fixture. See the
[verdict](../spikes/S7-build-form/VERDICT.md) for reproduction, limitations,
current evidence and the open build-form and packaging decision.
Use the S7 artifact's `completion.json` for combined S8–S11 deployment sizes;
the v1 benchmark report records timings and memory, not package bytes.

The [draft P00 exit workflow](../.github/workflows/p00-exit.yml) runs
`galaxy-spikecheck --p00-exit` before the full CI and smoke benchmark matrices
on the same `main` commit. It uses the
[JSON verdict files](../spikes/README.md) to check acceptance and blockers
and cross-checks target coverage against the verdict tables.

The draft is manual-only and is not configured as a required check. It does
not collect S7 measurements or verify that linked upstream issues are fixed;
confirm those separately before recording exit.
