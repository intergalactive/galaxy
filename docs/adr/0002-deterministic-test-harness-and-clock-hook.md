# ADR-0002: Deterministic Test Harness, Controllable Clock, and Release-Stripped Clock Hook

- **Status:** Accepted
- **Date:** 2026-12-16

## Context

Tests across Galaxy must execute deterministically across Linux, macOS, and
Windows without wall-clock sleeps, flaky process leaks, line-ending drift,
unsafe shared temp directories, silently skipped OS tests, or accidentally empty
test assemblies passing CI. At the same time, test hooks that override a child
executable's clock must never ship in Release binaries.

## Decision

1. **In-Process Controllable Clock (`Galaxy.Base.Time.ManualTimeProvider`):**
   - Provide a zero-dependency, trim/AOT-safe `ManualTimeProvider : TimeProvider`
     in `Galaxy.Base`.
   - `Advance(TimeSpan)` and `AdvanceTo(DateTimeOffset)` fire due timers in
     strict chronological and registration order, updating `GetUtcNow()` to each
     timer's due time before invoking its callback outside the internal lock.
   - Standard .NET APIs such as `Task.Delay(TimeSpan, TimeProvider)` and
     `TimeProvider.CreateTimer` operate deterministically against it.
   - In-process concurrency tests use explicit signals to establish ordering
     (for example, reservation before disposal, or enqueue before unlock).
     Only the test driver uses a real-time hang guard. It releases gates in
     `finally`; a gated worker must not advance itself when a timeout expires.
     When a test expects a product timeout, the hang guard wraps the
     assertion so it cannot substitute for the product's timeout.

2. **Test-Build-Only Child Clock Hook (`GalaxyTestHooks`):**
   - Gate the out-of-process clock hook behind the MSBuild property
     `GalaxyTestHooks` (default `false`).
   - Implement compile-time file selection in `Galaxy.Base.gsproj`:
     `Time/TestClockHook.Enabled.gs` is compiled **only** when
     `GalaxyTestHooks=true` and `Configuration != Release`; otherwise
     `Time/TestClockHook.Disabled.gs` is compiled and `TestClockHookClient` does
     not exist in the emitted assembly.
   - `Directory.Build.targets` enforces a hard MSBuild error if
     `Configuration=Release` and `GalaxyTestHooks=true` are ever combined.
   - When `GALAXY_TEST_CLOCK` is passed to a build without `GalaxyTestHooks`
     (including all Release builds), `RuntimeClock.CreateForProcess()` rejects
     it immediately with `NotSupportedException`.
   - When enabled, the runner binds an ephemeral loopback TCP listener
     (`127.0.0.1:0`) authenticated with a per-run random token and passes
     `GALAXY_TEST_CLOCK=127.0.0.1:<port>;<token>` to the child. Advancing the
     runner's `ManualTimeProvider` synchronously broadcasts `SET <utcTicks>` and
     awaits `ACK` from connected children without touching child stdio streams.

3. **Child-Process Runner (`Galaxy.Testing.Common.ChildProcessRunner`):**
   - Captures exact raw `stdout` and `stderr` bytes (`[]uint8`) without text
     transcoding or newline mangling, while optionally streaming decoded lines
     to callbacks for deterministic readiness handshakes.
   - Drives timeouts from the injected `TimeProvider`; advancing the clock past
     the timeout triggers `Process.Kill(entireProcessTree: true)` to terminate
     the child and all descendant processes.

4. **Golden Assertions, Per-Test Temp Directories, and OS-Gated Attributes:**
   - `GoldenAssert` normalizes CRLF/CR to LF on both reads and writes (always
     writing pure UTF-8 LF bytes even on Windows), supports re-blessing via
     `GALAXY_REBLESS_GOLDENS=1`, and fails mismatches with a line-numbered diff.
   - `TestTempDirectory` creates an isolated per-test directory with explicit
     Unix mode `0700` on Linux and macOS and deletes it on `Dispose()`.
   - `OsFactAttribute` and `OsTheoryAttribute` expose only a two-argument
     constructor `(TestOs platforms, string skipReason)` so omitting a skip
     reason fails compilation. Non-matching platforms set `Skip` with a
     machine-parseable `[os-gated:<platforms>] <reason>` prefix for CI coverage
     verification.

5. **Zero-Test Discovery Failure (`test.runsettings`):**
   - Wire repository-wide `test.runsettings` via `Directory.Build.props` with
     `<TreatNoTestsAsError>true</TreatNoTestsAsError>`, causing `dotnet test` to
     fail whenever a test assembly discovers zero tests.

## Alternatives Considered

- **Runtime environment flag only (no compile-out) for `GalaxyTestHooks`:**
  Rejected because shipping test-only clock manipulation code in Release
  binaries expands attack surface and violates the release-stripped invariant.
- **Unix domain sockets or named pipes for the child clock channel:** Rejected
  in favor of loopback TCP with a per-run token to avoid macOS 104-byte socket
  path limits and cross-platform named-pipe differences while leaving child
  stdio completely untouched.
- **Optional named `SkipReason` property on OS attributes:** Rejected because
  omitting a named property still compiles; a required positional constructor
  parameter turns missing skip reasons into compile-time errors.

## Consequences

- Time-dependent child-process tests (such as 60-second waits and process-tree
  timeouts) complete in milliseconds deterministically on all operating systems.
- Release builds contain zero clock-hook client code and fail closed if
  `GALAXY_TEST_CLOCK` is set in their environment.
- Every future test project under `test/` automatically inherits zero-test
  failure enforcement through `Directory.Build.props`.
