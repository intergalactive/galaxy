# SDK stdio startup and hot-path baselines

A baseline is an unmodified [v1 report](../report.schema.json) collected with
`--runtime`, `--diff true`, `--request-build true`, `--image-stage true`,
`--size-recovery true`, named `<rid>.json`. The nightly pinned run additionally
measures `--tool-result-ownership true` and enforces it only once the
matching pinned baseline includes the workload.
Keeping the whole report preserves the source
commit, runner label, build form, sampling settings and individual samples.
The Linux x64 measurement in `advisory/` includes image staging and size
recovery. Hosted matrix snapshots are also kept in `advisory/`. The nightly
gate never compares against advisory reports. Record the first suitable
pinned CI artifacts using the [baseline procedure](../README.md#record-baselines-and-compare).

| OS | Baseline files to record | Source |
| --- | --- | --- |
| Linux | `linux-x64.json` | Pinned nightly |
| Linux | `linux-arm64.json`, `linux-musl-x64.json`, `linux-musl-arm64.json` | Hosted matrix (advisory) |
| macOS | `osx-arm64.json` | Hosted matrix (advisory) |
| Windows | `win-x64.json` | Pinned nightly |
| Windows | `win-arm64.json` | Hosted matrix (advisory) |

## Recorded advisory snapshots

These hosted snapshots are report-only. `compare-startup --mode report` falls
back to `advisory/<rid>.json` when no top-level baseline exists;
`--mode enforce` never reads them.

They come from the `bench-<rid>` artifacts of the P02 phase-exit run
[50686749352](https://github.com/intergalactive/galaxy/actions/runs/50686749352)
(Phase exit, `workflow_dispatch` on `main`, attempt 1, conclusion `success`)
at commit `0200e46431acb4301ff7a4023b5c35c4ef5899bc`. The artifacts were
uploaded on 2026-12-20 between 22:12 and 22:20 UTC and recorded on 2026-12-29
with `record-startup-baseline`. Each file matches the artifact's
`report.json` byte for byte, except that the repository stores JSON with LF
line endings; the `win-arm64` artifact used CRLF.

| File | Artifact | Runner label |
| --- | --- | --- |
| `advisory/linux-arm64.json` | `bench-linux-arm64` | `ubuntu-24.04-arm` |
| `advisory/linux-musl-x64.json` | `bench-linux-musl-x64` | `ubuntu-24.04` (Alpine 3.21 container) |
| `advisory/linux-musl-arm64.json` | `bench-linux-musl-arm64` | `ubuntu-24.04-arm` (Alpine 3.21 container) |
| `advisory/osx-arm64.json` | `bench-osx-arm64` | `macos-15` |
| `advisory/win-arm64.json` | `bench-win-arm64` | `windows-11-arm` |

Every report is a JIT `sdk-stdio` report with warmup 1 and n 30. Both startup
metrics have 30 finite, nonnegative samples whose percentiles match the
summaries. The jobs reported only the hosted Node.js 20 deprecation warning.
These reports predate the hot-path workloads, so they carry startup metrics
only. Hot paths are reported without comparison until a later reviewed
snapshot includes them.

Artifacts from the same run that were not recorded:

| Artifact | Reason |
| --- | --- |
| `bench-linux-x64`, `bench-win-x64` | Enforced x64 baselines must come from reviewed pinned nightly artifacts ([#214](https://github.com/intergalactive/galaxy/issues/214)); hosted x64 reports are not substitutes. The existing `advisory/linux-x64.json` is unchanged. |
| `bench-osx-x64` | Not in the inventory; Intel Mac was retired ([ADR-0063 update](../../docs/adr/0063-pinned-startup-benchmarks.md#update-2026-12-24)), and the current tool rejects the RID. |
