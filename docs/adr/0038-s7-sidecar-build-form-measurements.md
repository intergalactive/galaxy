# ADR-0038: Measure both S11 build forms on the same runner

- **Status:** Accepted (measurement design only)
- **Date:** 2026-12-17

## Context

P00 needs evidence for the build-form decision. The nightly JIT echo benchmark
checks the harness, not the SQLite/YAML sidecar. S11 already publishes and tests
a Release NativeAOT sidecar across the eight native RIDs.

## Decision

The [S11 caller](../../.github/workflows/spike-s11.yml) opts into S7 on its
existing matrix. Each job keeps the exact Release NativeAOT output from the S11
fixture and publishes one Release self-contained ReadyToRun sidecar. The musl
jobs do both inside the existing Alpine container. S7 has no nightly trigger;
the shared caller is path-filtered and supports manual dispatch. This follows
[ADR-0004](0004-ci-minute-discipline-and-pr-gating.md) and avoids a second
matrix, a second NativeAOT publish, and cross-run artifact selection.

[Galaxy.Bench](../../bench/README.md) supports `Content-Length` frames in
addition to lines, so it can time the actual executable without a proxy or a
benchmark-only S11 protocol. Both forms use the same `ping` request after
opening an in-memory SQLite database. Each RID produces two v1 reports, two
deployment-file inventories (excluding debug symbols), publish/run logs and
checksums. Metric values do not gate P00; inability to publish, start, measure
or cleanly stop a sidecar is an execution error, not a regression threshold.

Use the product CI's compressed single-file ReadyToRun settings and S11's
full-trim NativeAOT settings. Use default globalization (not invariant mode).
The warm-up includes ReadyToRun bundle extraction; timing the first install
with no extraction cache is a separate measurement.

## Alternatives considered

- Run S7 as a separate matrix every night. This repeats the S11 publish and
  setup and adds cost without making this one-time decision more reproducible.
- Wrap stdio or add an echo mode to S11. Both would measure a path different
  from the shipped framing and process lifetime.
- Sum complete S8, S9, S10 and S11 executables as if they were one package.
  That double-counts runtime code, misses shared assets and makes the result
  depend on the layout chosen for unrelated spike executables.

## Consequences

The [S7 verdict](../../spikes/S7-build-form/VERDICT.md) distinguishes standalone
sidecar results from a combined deployment size. The latter requires a
composition and asset manifest for S8–S10 in each form. The prototype cannot
measure session resumption, per-session memory, sockets, or in-process calls.
Neither this ADR nor the recommendation fixes the owner’s build-form or
package decision.
