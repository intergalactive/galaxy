# SDK stdio startup and diff baselines

A baseline is an unmodified [v1 report](../report.schema.json) collected with
`--runtime` and `--diff true`, named `<rid>.json`. Keeping the whole report preserves the source
commit, runner label, build form, sampling settings and individual samples.
There are no seed measurements. Record the first suitable CI artifacts using
the [baseline procedure](../README.md#record-baselines-and-compare).

| OS | Baseline files to record | Source |
| --- | --- | --- |
| Linux | `linux-x64.json` | Pinned nightly |
| Linux | `linux-arm64.json`, `linux-musl-x64.json`, `linux-musl-arm64.json` | Hosted matrix (advisory) |
| macOS | `osx-x64.json` | Pinned nightly |
| macOS | `osx-arm64.json` | Hosted matrix (advisory) |
| Windows | `win-x64.json` | Pinned nightly |
| Windows | `win-arm64.json` | Hosted matrix (advisory) |
