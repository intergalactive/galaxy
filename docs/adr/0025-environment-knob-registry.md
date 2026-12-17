# ADR-0025: Environment Knob Registry

- **Status:** Accepted
- **Date:** 2026-12-17

## Context

Runtime configuration comes from explicit launch options, not the environment
([ADR-0020](0020-launch-configuration-and-feature-flags.md)). P02.11 implements
the runtime side of 01 §11.1 and 13 §3.13/§7.1: admit only operational knobs
with a consumer in the current slice or phase, and make their reads observable
for P02.29 lazy-startup checks.

## Decision

[EnvironmentKnobRegistry](../../src/Galaxy.Base/Configuration/EnvironmentKnobRegistry.gs)
in `Galaxy.Base` owns runtime environment access. A static, immutable catalog
defines exact spellings, classification, defaults, and effects. Each consumer
calls a typed accessor on `EnvironmentKnobRegistry.Process`; building
`LaunchConfiguration` or resolving feature flags does not consult the registry.
Entries are added with the slice that consumes them. Unknown names fail before
any lookup, in all build configurations.

| Knob (preferred name first) | Qualifier | Default | Typed behavior |
| --- | --- | --- | --- |
| `GALAXY_CONNECTION_TOKEN` | `LaunchSecret` | Unset/empty = no gate | Optional token; `TakeConnectionToken` reads and removes it before runtime startup |
| `GALAXY_RUNTIME_PROCESS_FILE_LOGGING` | — | Unset | Only exact `1` enables process file logging |
| `GALAXY_PROCESS_LOG_FILE` | — | Unset | Raw optional path; log-path safety validation belongs to the logger |
| `DEBUG` | — | Off | Exact `1` or `true` forces debug in the file logger |
| `GALAXY_AGENT_DEBUG` | — | Off | Same rule as `DEBUG` |
| `https_proxy` / `HTTPS_PROXY` | `StandardNetwork` | Unset | Optional normalized HTTPS proxy setting |
| `http_proxy` / `HTTP_PROXY` | `StandardNetwork` | Unset | Optional normalized HTTP proxy setting |
| `TMPDIR` | — | Unset | Raw optional path |

Both proxy readers try the lowercase spelling first, consult uppercase only
when the first value is absent or blank, and trim the selected value before
preserving an explicit scheme or prefixing `http://`. The underlying OS may treat
environment names case-insensitively. The registry does not choose routes or
interpret `ALL_PROXY`. Variables classified `CLI → option`, `CLI`, and `Set`
are not runtime startup knobs and are not registered or read.

The test seam injects an environment source and a `TimeProvider` into a
registry instance without modifying the parent process environment. An
audit record contains the exact spelling, presence (even for an empty value),
sequence, UTC timestamp, and a fixed accessor tag. Attempted proxy fallbacks
count as separate lookups. The registry retains the first 4,096 entries by
default; `SnapshotReads()` returns that immutable startup prefix together with
`Overflowed` and `DroppedCount`. A lazy-startup check must reject an overflowed
snapshot as incomplete. The trail contains no values, even for tokens or
credential-bearing proxy URLs, and is not emitted to logs.

Token consumption is serialized with other registry reads. On Unix it copies
the native value from `getenv` and calls `unsetenv` (libc on Linux, libSystem
on macOS), then looks up only the token with the managed getter. In the
pinned .NET 11.0.1 Unix NativeAOT implementation
(`Environment.Variables.Unix.cs`), the getter does not initialize a cold cache,
but the setter would copy every inherited variable. CoreCLR (JIT/ReadyToRun)
instead copies the native environment into its PAL during initialization, before
Galaxy can run. After successful native removal, a non-null managed result
identifies an existing copy of the token in either implementation; only then
does the registry call the setter. The registry does not trigger a bulk read.
This does not prevent CoreCLR's own pre-entry copy.

If both copies were present, the native value wins; a managed-only value is
also consumed. On Windows the managed API clears the native process
environment directly. A failed native scrub aborts the take.

This is the standalone executable's single-threaded startup step, before
starting runtime work or spawning children. An in-process host does not consume
the executable token or mutate the caller's environment. The registry lock
does not coordinate independent native environment access. A hermetic probe
uses only synthetic variables to verify cold and already-cached behavior and
that a shell descendant cannot inherit the token.

### Reconciliation with ADR-0020 and ADR-0002

This supersedes only the environment-access decision in ADR-0020. The
P01.13 22-name accessor is replaced, not wrapped; its future names (including
`USE_TGREP_MANAGED`) fail until their owning slices register them. The unused
ambient credential refresh and one-way sink registration are removed because
they read CLI-only variables. Redaction should ingest secrets explicitly
supplied to the runtime, not read them from its environment. Launch
configuration, engine ownership, and feature-flag behavior are unchanged.

The existing ADR-0002 `GALAXY_TEST_CLOCK` check is registered separately as
`Knob` (`TestHook`) in the same catalog; it is not a P02 operational knob.
`RuntimeClock` reads it through the registry. The clock client is still
compiled out and setting the hook is still rejected in Release builds.

### Enforcement

[ExplicitConfigurationGuard](../../test/Galaxy.Architecture.Tests/ExplicitConfigurationGuard.gs)
scans compiled IL from every runtime project discovered under `src/`, not
just projects listed in the solution. A separate inventory check rejects built
runtime assemblies missing from that scan, using the test output and `bin/`
directories of current source projects. This includes runtime leaves built
through project references. The scan covers async state machines and closure
bodies. Only the exact private source methods
in `Galaxy.Base` may make the single-name `Environment.GetEnvironmentVariable`
call and remove the launch token via `Environment.SetEnvironmentVariable` or
native `getenv` and `unsetenv` imports.
Bulk reads, expansion, OS special folders, and both `ProcessStartInfo`
environment getters are forbidden throughout the runtime. Calls, method
pointers (including delegate captures), and method tokens are checked.
Negative fixtures exercise direct calls, overloads, delegates, lambdas, and a
spoofed accessor. No Core exposure or async-discipline exceptions are needed.

## Alternatives considered

- **Keep the P01.13 accessor for future knobs:** Rejected; it would authorize
  reads before their slices can specify semantics, and create two entry points.
- **Snapshot or enumerate the whole environment:** Rejected; it would read
  unrelated credentials and violate lazy startup.

## Consequences

Startup can retrieve operational settings without inheriting launcher policy.
Later consumers register only their own names and use the same audit path.
