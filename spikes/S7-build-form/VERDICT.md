# S7: Compare NativeAOT and self-contained ReadyToRun

- **Spike:** S7
- **Overall Verdict:** `not-run` in CI; local Linux x64 sanity check only.
- **Recommended Form:** aot
- **Owner Decision:** Open before P09: confirm the build form and choose the
  package names, feeds/channels and platform asset layout (Q-42). P12
  bundling and P25 packaging follow that decision.

Prefer NativeAOT provisionally given the existing feasibility results and the
local sidecar comparison. Keep self-contained ReadyToRun as the fallback if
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
The benchmark runs the S11 apphost directly with `--db :memory:` and sends a
`Content-Length` JSON-RPC `ping`. An exact `pong` response marks connection.
Both builds initialize SQLite; this probe does not exercise query or YAML
throughput. Each form has one discarded warm-up and ten recorded trials.
Process starts are fresh; disk caches and the warmed ReadyToRun bundle
extraction directory are not cleared between trials. Evidence artifacts
`s7-build-form-<rid>` contain per-form reports, layouts, publish/bench logs
and `SHA256SUMS`.

| §14 metric | Measurement and boundary |
| --- | --- |
| Start to first response | Process launch to matching framed reply. |
| Crash recovery | Kill and reap the process, respawn and wait for the first reply. Session resumption is not measured until P04. |
| Transport overhead | Mean round trip over 32 serial stdio exchanges per trial, including harness framing, scheduling and ping handling. Socket and in-process are `unavailable` until P22. |
| Idle and loaded RSS | Resident bytes for the whole sidecar after connection, then during the ping loop. The prototype has no session accounting. |
| Worker threads | Total OS thread count under the ping load, not just managed workers. |
| Shutdown latency | Close stdin and wait for clean exit; 5 s budget is diagnostic only. The harness still bounds I/O and waits with safety timeouts. |

## Local Linux x64 sanity check — non-authoritative

Ubuntu 26.04, .NET SDK 11.0.101, .NET runtime 11.0.1, S11 source at `1462702`.
The files under `out/p00-13-s7/` are local evidence, not CI results. Reproduce
in a fresh output directory from the repository root:

```bash
python3 spikes/S7-build-form/measure.py --rid linux-x64 --output out/p00-13-s7
```

- **AOT binary size:** 4,314,616 bytes for the executable; 5,837,221 bytes
  for the S11 publish tree excluding debug symbols.
- **R2R binary size:** 45,754,367 bytes for the executable; 45,806,148 bytes
  for the S11 publish tree excluding debug symbols.
- **Start:** 8.09 ms AOT / 278.94 ms R2R (median).
- **RSS:** 13.21 MiB idle and 13.31 MiB loaded AOT / 86.44 MiB idle and
  86.56 MiB loaded R2R (medians).
- **Included assets:** S11 apphost and native SQLite. S8–S10 are **not
  included** in the standalone sidecar sizes. No combined publish project or
  per-RID, per-form asset manifest defines what belongs in that measurement.
- **Warnings:** No IL2xxx/IL3xxx trim/AOT diagnostics in either local publish.
  Eight-target diagnostics are pending CI.
- **ICU:** Invariant globalization is off for both forms. Glibc/musl runs
  use the host ICU libraries (installed in Alpine); macOS and Windows use the
  runner's globalization support. This does not certify a stripped host image
  or quantify the size of any ICU payload a release might choose to bundle.
- **Asset layout:** NativeAOT has an executable and a sibling `e_sqlite3`
  library. ReadyToRun uses the product CI's compressed single-file bundle and
  extracts native dependencies at runtime. Inventory totals count deployed
  files before extraction, excluding separate debug symbols.

| Local metric | AOT median | R2R median |
| --- | ---: | ---: |
| Start to first response | 8.09 ms | 278.94 ms |
| Crash to first response | 111.95 ms | 358.23 ms |
| Stdio round trip | 0.291 ms | 0.100 ms |
| Idle RSS | 13.21 MiB | 86.44 MiB |
| Loaded RSS | 13.31 MiB | 86.56 MiB |
| OS threads under load | 8 | 11 |
| Shutdown latency | 1.25 ms | 12.80 ms |

### S8–S10 asset accounting (open)

The existing Linux x64 NativeAOT **standalone** measurements identify what
needs accounting, not additive package costs. S8 recorded 3,989,400 bytes
for its probe with statically linked tree-sitter and grammars; S9 recorded
3,082,440 bytes for its probe with statically linked QuickJS; S10 recorded
11,822,576 bytes for its Kestrel probe. A combined publish and shipping layout
are needed before reporting S7 sizes inclusive of those assets for either
form. Do not sum the spike executable sizes or infer ReadyToRun deltas from
them.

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
