# SDK stdio startup and hot-path baselines

A baseline is an unmodified [v1 report](../report.schema.json) collected with
`--runtime`, `--diff true`, `--request-build true`, `--image-stage true`,
`--size-recovery true`, named `<rid>.json`. The nightly pinned run additionally
measures `--tool-result-ownership true` and enforces it only once the
matching pinned baseline includes the workload.
Keeping the whole report preserves the source
commit, runner label, build form, sampling settings and individual samples.
The Linux x64 measurement in `advisory/` includes image staging and size
recovery. The nightly gate never compares against advisory reports. Record the first suitable
pinned CI artifacts using the [baseline procedure](../README.md#record-baselines-and-compare).

| OS | Baseline files to record | Source |
| --- | --- | --- |
| Linux | `linux-x64.json` | Pinned nightly |
| Linux | `linux-arm64.json`, `linux-musl-x64.json`, `linux-musl-arm64.json` | Hosted matrix (advisory) |
| macOS | `osx-arm64.json` | Hosted matrix (advisory) |
| Windows | `win-x64.json` | Pinned nightly |
| Windows | `win-arm64.json` | Hosted matrix (advisory) |
