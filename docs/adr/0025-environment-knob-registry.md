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
when the first value is absent or blank, and prefix scheme-less values with
`http://`. An explicit scheme is preserved. The underlying OS may treat
environment names case-insensitively. The registry does not choose routes or
interpret `ALL_PROXY`. Variables classified `CLI → option`, `CLI`, and `Set`
are not runtime startup knobs and are not registered or read.

The test seam injects an environment source and a `TimeProvider` into a
registry instance without modifying the parent process environment. Each
actual lookup records the exact spelling, presence (even for an empty value),
sequence, UTC timestamp, and a fixed registry accessor tag. For a proxy pair,
an attempted fallback produces its own entry; skipped fallbacks produce none.
An immutable snapshot of the in-memory audit trail contains no values, even
for tokens or credential-bearing proxy URLs, and is not emitted to logs.
Access and audit insertion are serialized. Token consumption is atomic
relative to registry reads and other consumers; take the token before starting
concurrent runtime work or spawning children. The lock cannot coordinate
external/native code that independently mutates the process environment.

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
continues scanning compiled IL for every runtime product assembly, including
async state machines and closure bodies. Only the exact private source methods
in `Galaxy.Base` may make the single-name `Environment.GetEnvironmentVariable`
call and remove the launch token via `Environment.SetEnvironmentVariable`.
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
The trail retains one small record per lookup for the registry's lifetime;
callers should not repeatedly read startup settings on hot paths.
