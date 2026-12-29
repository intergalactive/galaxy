# ADR-0054: One CI gate, phase exits, and scheduled failure reporting

- **Status:** Accepted
- **Date:** 2026-12-19

## Context

Separate product workflows cannot feed a required check in CI. The
[owner-approved decision](https://github.com/intergalactive/galaxy/issues/49)
defines one required check, preserves evidence from exited phases, and separates
toolchain probes and report-only benchmarks from product checks.

## Decision

**2026-12-23:** [ADR-0114](0114-pr-rid-selection.md) makes the product matrix
and its checkpoint evidence selection-aware on PRs. Full runs retain the
three-OS P01 evidence requirement.

- [CI](../../.github/workflows/ci.yml) always reports `gate`, including on
  docs-only PRs. It requires success from the product matrix, OS coverage,
  runner and verdict checks (including structured P00 validation), Schema and
  Wire conformance when applicable. It rejects unexpected skips and cancelled or
  failed dependencies. It also requires Schema's four explicit outcomes and
  passing wire JUnit on Linux, macOS and Windows for the exited P01 checkpoint.
  Release tags preserve the schema-only validation policy.
- [Change classification](../../ci/classify_changes.py) keeps wire conformance
  scoped to non-documentation schema, conformance and SDK changes on PRs and
  pushes to `main`.
  The wire job uses executables from the Linux product build instead of
  rebuilding and rerunning the driver and callback tests. Schema runs the full
  checkpoint steps with the product matrix; its separate label-only entry
  point retains the live compatibility waiver check.
- [Phase exit](../../.github/workflows/phase-exit.yml) dispatches on `main`
  with an explicit phase choice. P00 requires full CI and the report-only
  benchmark matrix; P01 requires full CI, including schema reproducibility
  and three-OS wire reports. Record the commit and evidence in
  [checkpoints](../checkpoints/README.md). Add choices as phase evidence
  becomes available, and keep exited phases' product checks under `gate`.
- [Toolchain checks](../../.github/workflows/toolchain-checks.yml) runs
  affected checks on toolchain PRs, and all retained checks weekly (Monday
  08:23 UTC) or by dispatch. It does not run on push. The shared workflows
  keep the OS scopes, target evidence, verdict validation and S7 sidecar.
  Covered spike sources and historical verdicts stay available, including
  for P00 validation. CI retains its Linux compile-only check.
- Only a failed scheduled or manually dispatched run on `main` can file issues.
  Reporting jobs serialize writes per workflow and inspect the Actions jobs
  API for individual matrix failures. Cancelled runs produce no issues; other
  refs get summaries without issue credentials. Each issue records the job,
  run and log excerpt. The reporter matches the exact hidden SHA-1 marker in
  open `scheduled-failure` issues, using workflow, job and the failure diagnostic
  with volatile numbers removed. The reporter favors marked `galaxy-` errors
  over other error lines and ignores tool counters and runner boilerplate. A repeat
  adds a “Still failing” comment and leaves its existing priority intact. A new
  failure gets `P0` if the same job passed on the workflow's previous completed
  scheduled run on `main`, otherwise `P1`. An unambiguous match may ignore a
  reusable-workflow caller prefix. See the
  [priority rubric](../../CONTRIBUTING.md#bug-priorities).

### Spike coverage

| Spike | Product evidence and disposition |
| --- | --- |
| S1 · Stdio framing and transport | Retired. [Frame codecs](../../src/Galaxy.Base/Protocol/FrameCodec.gs), [framed connection](../../src/Galaxy.Base/Protocol/FramedJsonRpcConnection.gs), and [SDK stdio launch](../../src/Galaxy.Sdk/Connection/SdkStdioLaunch.gs) cover the subject. [Framing tests](../../test/Galaxy.Base.Tests/Protocol/FramingCodecTests.gs) and [connection tests](../../test/Galaxy.Base.Tests/Protocol/FramedJsonRpcConnectionTests.gs) run in CI. |
| S2 · Polymorphic JSON in NativeAOT | Retired. [Generated RPC contracts](../../src/Galaxy.Contracts/Generated/RpcTypes.g.gs) and [event unions](../../src/Galaxy.Contracts/Generated/SessionEvents.g.gs) use source-generated serializers; [generation tests](../../test/Galaxy.SchemaGen.Tests/GenerationTests.gs) compare JIT and fully trimmed NativeAOT results. |
| S3 · Unix PTY and process groups | Keep on Unix. [Containment](../../src/Galaxy.Base/Processes/ContainmentSupervisor.gs) has process groups, but not the [PTY behavior](../../spikes/S3-unix-pty/VERDICT.md). |
| S4 · ConPTY and Job Objects | Keep on Windows. [Windows containment](../../src/Galaxy.Base/Processes/WindowsContainment.gs) uses Job Objects, but does not exercise [ConPTY](../../spikes/S4-conpty-job/VERDICT.md). |
| S5 · OS keychains and no fallback | Keep. No product keychain round-trip replaces the [provisioned tests](../../spikes/S5-keychain/VERDICT.md). |
| S6 · Native C ABI | Keep. The product builds native executables, but has no equivalent [exported C ABI and C harness](../../spikes/S6-cabi/VERDICT.md). |
| S7 · Build form measurements | Keep as an S11 sidecar. Product CI verifies both build forms, but not a [same-runner comparison on the combined native dependencies](../../spikes/S7-build-form/VERDICT.md). |
| S8 · Tree-sitter | Keep. No product code exercises [both native shell grammars](../../spikes/S8-tree-sitter/VERDICT.md). |
| S9 · QuickJS | Keep. No product code exercises the [embedded NativeAOT bridge](../../spikes/S9-quickjs/VERDICT.md). |
| S10 · Kestrel TLS and WebSockets | Keep. [Wrapper options](../../src/galaxy-runtime/WrapperArguments.gs) are not a [Kestrel TLS/WebSocket interoperability test](../../spikes/S10-kestrel-ws/VERDICT.md). |
| S11 · SQLite and YAML | Keep. Product persistence does not exercise the [SQLite/YAML combination in a NativeAOT executable](../../spikes/S11-sqlite-yaml/VERDICT.md). |

## Consequences

There are no new product builds. CI reuses the Linux wire binaries and keeps
the current product matrix. The gate and reporters run lightweight work;
the weekly retained matrix adds a fixed cost offset by retiring two full
matrices and removing spike pushes. The realized savings depend on change
volume. Once `gate` is green on `main`, changing required checks remains the
repository owner's responsibility.

## Amendment — 2026-12-20: P02 phase exit

The `P02` dispatch requires full CI and the hosted, report-only benchmark
matrix on the same `main` commit. When the product matrix runs, `gate` requires
`checkpoint-p02` JUnit from every product RID. The reports extract named
passing cases from the existing product test results: the SDK stdio and
TCP lifecycle checks, the wrapper diagnostics table, and the .NET wire suite.
The runner's JUnit must also show a pass for each required wire scenario ID,
including the SDK error rows. No additional product jobs or test runs are
required. Lightweight PR and release-tag behavior is unchanged.

Hosted startup artifacts are advisory. Pinned nightly enforcement and
baseline provenance remain governed by
[ADR-0063](0063-pinned-startup-benchmarks.md); runner provisioning is tracked
in [#214](https://github.com/intergalactive/galaxy/issues/214). Record the exit
verdict and artifact links in [P02](../checkpoints/P02.md).

## Amendment — 2026-12-23: Product CI nightly

[ADR-0115](0115-nightly-full-matrix-and-p0-reporting.md) adds a nightly full
product matrix on `main`. Its failures are always `P0`, deduplicate by leg and
test or step, and close after verified recovery. This exception does not change
the priority rule for other scheduled workflows or the required CI gate.

## Update (2026-12-24)

`gate` requires the result of the standalone Spike compile job on product
runs and requires it to be skipped on docs-only PRs and release tags.
The job runs in parallel with the product matrix, so it cannot delay the
Linux product leg's evidence uploads. The runner and verdict checks, the
product timeout headroom from [#432](https://github.com/intergalactive/galaxy/pull/432),
and scheduled failure reporting are unchanged.

[ADR-0125](0125-shadow-affected-component-selection.md) compares shadow
proposals against actual CI evidence after the run. Missing or invalid
shadow evidence does not block `gate` and never authorizes a skip.

Scheduled reporting treats an Actions job cancellation as a timeout only
when the runner's job check annotation explicitly reports an execution
limit. A runner queue timeout is tracked separately from an execution
timeout. Elapsed time and log text are not proof. A default-branch
completion watchdog reconciles red or timed-out product nightlies,
benchmarks, and toolchain runs if the primary reporter did not succeed.
It revalidates the repository, workflow, branch, event, and completed
attempt before writing issues. Reporter jobs serialize their writes by
source workflow. Attempt markers are checked before log-derived
fingerprints so a retry cannot open a duplicate when logs become
available. The required `gate` and product timeout ceilings
are unchanged by this reporting update.

## Update (2026-12-26)

The Linux x64 product leg still checks that its shipped NativeAOT wrapper
reaches cold startup before publishing. On the same publish-enabled runs,
the parallel job that compiles spikes builds the separate hook-enabled
Debug NativeAOT wrapper and exercises supervisor inheritance and the warm
cache negative control, even if spike compilation failed after setup.
Both jobs are required by `gate`, and a publish-enabled run must record a
successful hook smoke in the current attempt. Use **Re-run all jobs** if
retrying would reuse that evidence. The hook-enabled binary is never
uploaded. A failed hook fixture fails the required job and remains
reportable on nightlies. See the
[post-stack timing record](../ci-budgets.md#post-stack-sample-2026-12-26).

## Update (2026-12-29)

[ADR-0204](0204-admit-every-main-ci-push.md) prevents pending main
verification from being replaced by later pushes. Required evidence and
failure reporting are unchanged.
