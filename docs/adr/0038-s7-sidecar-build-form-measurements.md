# ADR-0038: Measure both S11 build forms on the same runner

- **Status:** Accepted
- **Date:** 2026-12-17

## Context

P00 needs evidence for the build-form decision. The nightly JIT echo benchmark
checks the harness, not the SQLite/YAML sidecar. S11 already publishes and tests
a Release NativeAOT sidecar across the eight native RIDs.

## Decision

The S11 entry in [Toolchain checks](../../.github/workflows/toolchain-checks.yml) opts into S7 on its
existing matrix. Each job uses one composed Release NativeAOT publish for
both S11 RPC tests and S7 and adds one composed Release self-contained
ReadyToRun publish. The musl jobs do both inside the existing Alpine container.
S7 has no nightly trigger;
the shared caller is path-filtered and supports manual dispatch. This follows
[ADR-0004](0004-ci-minute-discipline-and-pr-gating.md) and avoids a second
matrix and a second NativeAOT publish. The existing S8–S10 workflow artifacts
contain result JSON, not reusable packages. S7 imports their build inputs and
does not run their test suites. The two forms share the pinned tree-sitter
source archives and QuickJS's native build, which produces both link forms.
The S11 fixture records the commit, RID, form and the relative path, byte count
and SHA-256 of every published file. S7 verifies the entire directory before
reusing it, including debug files that do not count toward deployment size.
Both inventory scans reject symlinks and reparse points (including junctions)
before hashing, rather than following them out of the publish tree.

[Galaxy.Bench](../../bench/README.md) supports `Content-Length` frames in
addition to lines, so it can time the actual executable without a proxy or a
benchmark-only S11 protocol. Both forms use the same `ping` request after
opening an in-memory SQLite database. Two separate startup paths make the
other capabilities reachable without starting them during the stdio benchmark.

Use the product CI's compressed single-file ReadyToRun settings and S11's
full-trim NativeAOT settings. Use default globalization (not invariant mode).
The warm-up includes ReadyToRun bundle extraction; timing the first install
with no extraction cache is a separate measurement.

### What counts

The [composition project](../../spikes/S7-build-form/Spike.S7.Combined/Spike.S7.Combined.gsproj)
publishes one apphost per form, not a collection of separate spike apps.
Inventory all published files before extraction except separate debug symbols.

| Component | NativeAOT | ReadyToRun | Selection |
| --- | --- | --- | --- |
| S8 tree-sitter | Statically linked core and both grammars | Native shared sidecar | Include actual bash and PowerShell parsers and upstream licenses; exclude test helpers, source archives and intermediate libraries. |
| S9 QuickJS | Statically linked engine and shim | Native shared sidecar | Include the managed interpreter, embedded `sandbox.js`, license and notice; exclude compiler inputs and test programs. |
| S10 Kestrel | Full-trim link of the reachable Kestrel slim TLS/WebSocket implementation | Same managed implementation and ASP.NET Core runtime in the self-contained publish | Include code and runtime dependencies, not test PEM files, client or a second apphost. |
| S11 SQLite/YAML | RPC and YAML in the executable with a sibling SQLite library | RPC and YAML in the single-file apphost with bundled SQLite | Preserve the stdio benchmark and count SQLite in both forms. |

The completion check runs both grammars and QuickJS, verifies an HTTPS
WebSocket upgrade, requires the shipping sidecars and licenses, and checks
every file's length and hash against the publish tree. It recomputes the
combined total from that tree. Each run requires a new or empty evidence
directory. It publishes `completion.json` by atomic rename only after both
forms verify and their reports and `SHA256SUMS` are ready. The timed metrics
are still report-only. A missing asset, failed smoke or wrong size is an
evidence error.

## Alternatives considered

- Run S7 as a separate matrix every night. This repeats the S11 publish and
  setup and adds cost without making this one-time decision more reproducible.
- Wrap stdio or add an echo mode to S11. Both would measure a path different
  from the shipped framing and process lifetime.
- Sum complete S8, S9, S10 and S11 executables as if they were one package.
  That double-counts runtime code, misses shared assets and makes the result
  depend on the layout chosen for unrelated spike executables.

## Consequences

The [S7 verdict](../../spikes/S7-build-form/VERDICT.md) must link the exact
native run that supplied each completed inventory and record any target gap.
This composition is a P00 measurement fixture, not the final product package.
The prototype cannot measure session resumption, per-session memory, sockets
or in-process calls.

## Owner decisions (2026-12-22)

Ship `galaxy-runtime`, the CLI, `galaxyd`, and the C ABI library as NativeAOT.
Self-contained ReadyToRun remains an unshipped contingency.

| Feed | Packages and layout |
| --- | --- |
| PyPI | `galaxy-sdk` and `galaxy-sdk-testing`; platform wheels use `py3-none-<platform>`. |
| npm | `@intergalactive/galaxy-sdk`, `@intergalactive/galaxy-sdk-testing`, and `@intergalactive/galaxy-runtime-<rid>`. |
| NuGet | `Galaxy.Sdk`, `Galaxy.Sdk.Testing`, and `Galaxy.Runtime.<rid>`. Each RID package puts the executable, C ABI library, and sibling native libraries under `runtimes/<rid>/native/`. `Galaxy.Runtime` is the meta-package over all eight RIDs. `Galaxy.Runtime.Library` is for in-process embedders. `Galaxy.Sdk` requires neither runtime package. |

Use MXC through `Microsoft.Mxc.Sdk` for sandboxing. Ship its native `mxc_ffi`
beside the executable. Galaxy does not implement a sandbox backend; if MXC
cannot serve a host, report that sandboxing is unsupported there.
