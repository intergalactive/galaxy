# S7: Compare NativeAOT and self-contained ReadyToRun

- **Spike:** S7
- **Overall Verdict:** `pass` on all eight native RIDs for both builds and
  the measured stdio workload. This is report-only, not a P00 exit decision.
- **Recommended Form:** aot
- **Owner Decision:** Decided 2026-12-22: ship NativeAOT; do not ship ReadyToRun.

On every tested RID NativeAOT shipped a smaller S8–S11
package, reached the first response sooner, and used less resident memory
than self-contained ReadyToRun. ReadyToRun remains an unshipped contingency.
The decision covers `galaxy-runtime`, the CLI, `galaxyd`, and the C ABI
library. Sandboxing uses MXC via `Microsoft.Mxc.Sdk`, with native `mxc_ffi`
beside the executable and no Galaxy backend. See the
[package and platform decisions](../../docs/adr/0038-s7-sidecar-build-form-measurements.md#owner-decisions-2026-12-22)
for the package names, native asset layout, wheel tags, and unsupported
sandbox behavior.

The [S11/S7 run 50228041097, attempt 1][s7-run], is the source for this
comparison. It ran for [PR head `258d3d9`][head] and checked out GitHub's
[PR merge commit `5ae359b`][checkout]. Both commits have the same Git tree
(`69c91bcd468d2acb4268bdd341afc974fb0c1f81`); the reports record the checkout
SHA. [CI run 50228040977, attempt 1][ci-run], passed but did not run S7 or
publish its reports. No standalone bench run was found for this head.

## Target Verdicts

| RID | Verdict | CI Run | S7 evidence artifact |
| --- | --- | --- | --- |
| `linux-x64` | `pass` | [50228041097/1](https://github.com/intergalactive/galaxy/actions/runs/50228041097/attempts/1) | [17196583420](https://github.com/intergalactive/galaxy/actions/runs/50228041097/artifacts/17196583420) |
| `linux-arm64` | `pass` | [50228041097/1](https://github.com/intergalactive/galaxy/actions/runs/50228041097/attempts/1) | [17195883501](https://github.com/intergalactive/galaxy/actions/runs/50228041097/artifacts/17195883501) |
| `linux-musl-x64` | `pass` | [50228041097/1](https://github.com/intergalactive/galaxy/actions/runs/50228041097/attempts/1) | [17196362873](https://github.com/intergalactive/galaxy/actions/runs/50228041097/artifacts/17196362873) |
| `linux-musl-arm64` | `pass` | [50228041097/1](https://github.com/intergalactive/galaxy/actions/runs/50228041097/attempts/1) | [17196921646](https://github.com/intergalactive/galaxy/actions/runs/50228041097/artifacts/17196921646) |
| `osx-x64` | `pass` | [50228041097/1](https://github.com/intergalactive/galaxy/actions/runs/50228041097/attempts/1) | [17198111006](https://github.com/intergalactive/galaxy/actions/runs/50228041097/artifacts/17198111006) |
| `osx-arm64` | `pass` | [50228041097/1](https://github.com/intergalactive/galaxy/actions/runs/50228041097/attempts/1) | [17197930753](https://github.com/intergalactive/galaxy/actions/runs/50228041097/artifacts/17197930753) |
| `win-x64` | `pass` | [50228041097/1](https://github.com/intergalactive/galaxy/actions/runs/50228041097/attempts/1) | [17196856645](https://github.com/intergalactive/galaxy/actions/runs/50228041097/artifacts/17196856645) |
| `win-arm64` | `pass` | [50228041097/1](https://github.com/intergalactive/galaxy/actions/runs/50228041097/attempts/1) | [17195688975](https://github.com/intergalactive/galaxy/actions/runs/50228041097/artifacts/17195688975) |

## Authoritative CI results

Each cell is the median of ten trials except the combined size, which is the
exact deployed byte count excluding separate debug symbols. Idle and loaded
RSS are two readings of the same §14 metric. Compare forms within the same
RID; runner hardware and OS differ across rows.

### NativeAOT

| RID | Start (ms) | Crash recovery (ms) | Stdio round trip (ms) | Idle RSS (MiB) | Loaded RSS (MiB) | OS threads | Shutdown (ms) | S8–S11 bytes |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| `linux-x64` | 7.10 | 33.32 | 0.091 | 19.45 | 19.55 | 7 | 0.76 | 18,141,525 |
| `linux-arm64` | 5.30 | 17.77 | 0.083 | 18.44 | 18.53 | 7.5 | 0.59 | 18,549,021 |
| `linux-musl-x64` | 5.67 | 7.12 | 0.080 | 19.11 | 19.21 | 8 | 0.71 | 18,177,229 |
| `linux-musl-arm64` | 8.41 | 12.64 | 0.141 | 20.16 | 20.26 | 8 | 1.30 | 18,530,661 |
| `osx-x64` | 17.88 | 35.68 | 0.322 | 9.51 | 9.59 | 8 | 1.28 | 16,568,221 |
| `osx-arm64` | 14.19 | 25.50 | 0.104 | 12.95 | 13.05 | 7 | 0.56 | 15,982,317 |
| `win-x64` | 12.73 | 16.65 | 0.109 | 12.00 | 12.13 | 8 | 2.42 | 17,547,261 |
| `win-arm64` | 18.54 | 24.09 | 0.132 | 14.00 | 14.16 | 9 | 3.79 | 17,633,749 |

### Self-contained ReadyToRun

| RID | Start (ms) | Crash recovery (ms) | Stdio round trip (ms) | Idle RSS (MiB) | Loaded RSS (MiB) | OS threads | Shutdown (ms) | S8–S11 bytes |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| `linux-x64` | 325.63 | 359.92 | 0.107 | 113.96 | 114.05 | 12 | 11.90 | 66,456,022 |
| `linux-arm64` | 250.81 | 268.55 | 0.097 | 128.15 | 128.27 | 12 | 8.53 | 62,620,956 |
| `linux-musl-x64` | 331.53 | 338.31 | 0.103 | 113.99 | 114.15 | 12 | 7.60 | 66,505,841 |
| `linux-musl-arm64` | 322.31 | 336.17 | 0.177 | 130.25 | 130.42 | 12 | 14.44 | 62,670,366 |
| `osx-x64` | 427.13 | 463.06 | 0.366 | 105.79 | 105.87 | 13 | 11.73 | 67,121,631 |
| `osx-arm64` | 462.12 | 496.51 | 0.339 | 124.14 | 124.30 | 12 | 4.47 | 62,534,231 |
| `win-x64` | 339.66 | 349.03 | 0.141 | 115.72 | 115.86 | 14 | 11.13 | 67,098,523 |
| `win-arm64` | 359.17 | 372.40 | 0.166 | 135.16 | 135.32 | 14 | 14.98 | 65,191,541 |

- **AOT binary size:** 15,982,317–18,549,021 bytes for the combined deployment.
- **R2R binary size:** 62,534,231–67,121,631 bytes for the combined deployment.
- **Start:** 5.30–18.54 ms AOT / 250.81–462.12 ms R2R (range of RID medians).
- **RSS:** 9.51–20.16 MiB idle and 9.59–20.26 MiB loaded AOT /
  105.79–135.16 MiB idle and 105.87–135.32 MiB loaded R2R (range of RID medians).
- **Included assets:** S8–S10 and S11. S8 tree-sitter core, bash and PowerShell grammars;
  S9 QuickJS, shim and sandbox; S10 Kestrel slim with TLS/WebSocket and its
  runtime dependencies; S11 SQLite/YAML. Both forms include license and
  notice files.
- **Warnings:** No IL2xxx/IL3xxx trim/AOT diagnostic codes were reported in
  the 16 CI publish logs.
- **ICU:** Invariant globalization is off for both forms. Glibc/musl runs
  use host ICU (installed in Alpine); macOS and Windows use runner-provided
  globalization support. This does not certify a stripped host image or
  quantify the size of ICU data a release might bundle.
- **Asset layout:** NativeAOT links S8, S9 and S10 and keeps SQLite as a sibling
  library. ReadyToRun bundles S10, SQLite and the framework and ships native
  S8/S9 libraries beside it. Size is measured before bundle extraction.

### Gaps and limits

No RID was missing a combined package, a required asset, or a stdio-workload
reading. Socket and in-process round trips are explicitly `unavailable` on
**all eight RIDs in both forms** until P22. Crash recovery measures relaunch
to first reply, not session resumption (P04). The report does not measure
production query, YAML, or session throughput.

## Method

Use the S11 entry in [Toolchain checks](../../.github/workflows/toolchain-checks.yml) and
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
For this verdict, the downloaded artifacts' checksums, report schemas and
trial statistics, run/commit/RID/form metadata, required files and smoke
receipts, and inventory byte totals were cross-checked on all eight RIDs.
For NativeAOT, the non-debug files in the provenance manifest match the
deployment inventory, including the executable digest. The artifacts
contain records and logs, not the binaries; the runner performed the
physical file checks. GitHub retains the S7 artifacts for 14 days.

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
python3 spikes/S7-build-form/measure.py --rid linux-x64 --output out/p00-13-s7/local-rerun
```

- **AOT binary size:** 18,239,781 bytes for the verified combined publish tree
  excluding debug symbols (16,710,416 bytes for the executable alone).
- **R2R binary size:** 66,549,272 bytes for the verified combined publish tree
  excluding debug symbols (62,712,083 bytes for the executable alone).
- **Start:** 6.12 ms AOT / 287.06 ms R2R (median).
- **RSS:** 20.21 MiB idle and 20.31 MiB loaded AOT / 114.65 MiB idle and
  114.79 MiB loaded R2R (medians).

| Local metric | AOT median | R2R median |
| --- | ---: | ---: |
| Start to first response | 6.12 ms | 287.06 ms |
| Crash to first response | 69.03 ms | 341.88 ms |
| Stdio round trip | 0.049 ms | 0.058 ms |
| Idle RSS | 20.21 MiB | 114.65 MiB |
| Loaded RSS | 20.31 MiB | 114.79 MiB |
| OS threads under load | 8 | 11.5 |
| Shutdown latency | 0.25 ms | 13.57 ms |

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

[s7-run]: https://github.com/intergalactive/galaxy/actions/runs/50228041097/attempts/1
[ci-run]: https://github.com/intergalactive/galaxy/actions/runs/50228040977/attempts/1
[head]: https://github.com/intergalactive/galaxy/commit/258d3d94e47deba0447812d22a131b741754a69c
[checkout]: https://github.com/intergalactive/galaxy/commit/5ae359b9cfab50e24a4425fbafb11638e7e00c4d
