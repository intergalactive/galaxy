# S7: Compare NativeAOT and self-contained ReadyToRun

- **Spike:** S7
- **Overall Verdict:** `not-run` in CI; local Linux x64 sanity check only.
- **Recommended Form:** aot
- **Owner Decision:** Open before P09: confirm the build form and choose the
  package names, feeds/channels and platform asset layout (Q-42). P12
  bundling and P25 packaging follow that decision.

Prefer NativeAOT provisionally given the existing feasibility results and the
local composed-package comparison. Keep self-contained ReadyToRun as the fallback if
the native matrix or the composed package exposes an incompatibility. This
is a recommendation, not an accepted packaging decision or a P00 exit.

## Target Verdicts

| RID | Verdict | CI Run | Notes |
| --- | --- | --- | --- |
| `linux-x64` | `not-run` | — | CI pending; local smoke below. |
| `linux-arm64` | `not-run` | — | Both forms pending CI. |
| `linux-musl-x64` | `not-run` | — | Both forms pending CI. |
| `linux-musl-arm64` | `not-run` | — | Both forms pending CI. |
| `osx-x64` | `not-run` | — | Both forms pending CI. |
| `osx-arm64` | `not-run` | — | Both forms pending CI. |
| `win-x64` | `not-run` | — | Both forms pending CI. |
| `win-arm64` | `not-run` | — | Both forms pending CI. |

After a native run, link its exact attempt and record both reports and layouts
for every RID. The `not-run` rows in this scaffold are not exit evidence.

## Method

Use the [S11 runner matrix](../../.github/workflows/spike-s11.yml) and
[ADR-0038](../../docs/adr/0038-s7-sidecar-build-form-measurements.md).
The benchmark runs the combined apphost in S11 mode with `--db :memory:` and sends a
`Content-Length` JSON-RPC `ping`. An exact `pong` response marks connection.
Both builds initialize SQLite; this probe does not exercise query or YAML
throughput. Each form has one discarded warm-up and ten recorded trials.
Process starts are fresh; disk caches and the warmed ReadyToRun bundle
extraction directory are not cleared between trials. Evidence artifacts
`s7-build-form-<rid>` contain per-form reports, layouts, publish/bench logs,
`completion.json` and `SHA256SUMS`. When the S11 NativeAOT publish is reused,
the artifact also includes its verified `aot-manifest.json`. Use
`verifiedCombinedBytes` from the exact run's completion record, not entry-point
bytes or names in this document.
The [package check](package_assets.py) verifies the deployed inventory, the
required assets and the combined size before the record is written.

| §14 metric | Measurement and boundary |
| --- | --- |
| Start to first response | Process launch to matching framed reply. |
| Crash recovery | Kill and reap the process, respawn and wait for the first reply. Session resumption is not measured until P04. |
| Transport overhead | Mean round trip over 32 serial stdio exchanges per trial, including harness framing, scheduling and ping handling. Socket and in-process are `unavailable` until P22. |
| Idle and loaded RSS | Resident bytes for the whole sidecar after connection, then during the ping loop. The prototype has no session accounting. |
| Worker threads | Total OS thread count under the ping load, not just managed workers. |
| Shutdown latency | Close stdin and wait for clean exit; 5 s budget is diagnostic only. The harness still bounds I/O and waits with safety timeouts. |

## Local Linux x64 sanity check — non-authoritative

Ubuntu 26.04, .NET SDK 11.0.101, .NET runtime 11.0.1. The files under
`out/p00-13-s7/` are local evidence from the composition worktree based on
`19bd18d`, not CI results. Reproduce in a fresh output directory from the
repository root:

```bash
python3 spikes/S7-build-form/measure.py --rid linux-x64 --output out/p00-13-s7
```

- **AOT binary size:** 18,239,781 bytes for the verified combined publish tree
  excluding debug symbols (16,710,416 bytes for the executable alone).
- **R2R binary size:** 66,549,272 bytes for the verified combined publish tree
  excluding debug symbols (62,712,083 bytes for the executable alone).
- **Start:** 6.12 ms AOT / 287.06 ms R2R (median).
- **RSS:** 20.21 MiB idle and 20.31 MiB loaded AOT / 114.65 MiB idle and
  114.79 MiB loaded R2R (medians).
- **Included assets:** S8–S10 plus S11. S8 tree-sitter core, bash and
  PowerShell grammars; S9 QuickJS, shim and sandbox; S10 Kestrel slim with
  TLS/WebSocket and its runtime dependencies; S11 SQLite/YAML. Includes
  parser/engine licenses and notice files in both publishes.
- **Warnings:** No IL2xxx/IL3xxx trim/AOT diagnostics in either local publish.
  Eight-target diagnostics are pending CI.
- **ICU:** Invariant globalization is off for both forms. Glibc/musl runs
  use the host ICU libraries (installed in Alpine); macOS and Windows use the
  runner's globalization support. This does not certify a stripped host image
  or quantify the size of any ICU payload a release might choose to bundle.
- **Asset layout:** NativeAOT links S8, S9 and S10 and keeps SQLite as a sibling
  library. ReadyToRun bundles S10, SQLite and the framework and ships native
  S8/S9 libraries beside it. Inventory totals count deployed files before
  extraction, excluding separate debug symbols.

| Local metric | AOT median | R2R median |
| --- | ---: | ---: |
| Start to first response | 6.12 ms | 287.06 ms |
| Crash to first response | 69.03 ms | 341.88 ms |
| Stdio round trip | 0.049 ms | 0.058 ms |
| Idle RSS | 20.21 MiB | 114.65 MiB |
| Loaded RSS | 20.31 MiB | 114.79 MiB |
| OS threads under load | 8 | 11.5 |
| Shutdown latency | 0.25 ms | 13.57 ms |

### Target asset gaps

No asset gap was observed locally on Linux x64. No CI target has been verified
yet. If a form cannot build or verify an asset, record the RID, form, missing
component, and exact run in its row. Use `<form>-gap.json` or the failed AOT
publish diagnostics to identify the gap. A partial layout without
`completion.json` is not a pass and must not supply a combined size.

## Prior AOT feasibility evidence

- **S1 AOT verdict:** pass-with-workaround
- **S2 AOT verdict:** pass
- **S11 AOT verdict:** pass
- **S8 AOT verdict:** pass
- **S9 AOT verdict:** pass
- **S10 AOT verdict:** pass

See the linked verdicts for the [S1 transport workaround](../S1-transport/VERDICT.md),
[S2 JSON](../S2-json/VERDICT.md), [S11 SQLite/YAML](../S11-sqlite-yaml/VERDICT.md),
[S8 tree-sitter](../S8-tree-sitter/VERDICT.md), [S9 QuickJS](../S9-quickjs/VERDICT.md)
and [S10 Kestrel](../S10-kestrel-ws/VERDICT.md).
These support feasibility, not matrix results for this comparison. The S6 C
ABI build is separate from the executable build-form choice.
