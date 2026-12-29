# ADR-0063: Pinned startup benchmarks

- **Status:** Accepted
- **Date:** 2026-12-20

## Context

Echo fixtures catch harness and transport problems but do not measure product
startup. Hosted machines vary enough that a timing gate there could block
unrelated changes. Dedicated runners are not yet available
([#214](https://github.com/intergalactive/galaxy/issues/214)).

## Decision

- Launch the Release JIT runtime via the .NET stdio client. Take monotonic
  timestamps at the start of child launch, receipt of the `connect` response
  and receipt of the first post-connect `ping` response. Keep setup and
  teardown out of the samples and use a fresh data directory for each trial.
  Internal SDK observers mark the boundaries. A separate test-only runtime
  fixture exercises the delay through the benchmark CLI.
- Keep fixture results for the existing smoke metrics. Mark product startup
  reports as `sdk-stdio` so echo-only measurements cannot become startup
  baselines. Do not mix OSes, CPU architectures or libc variants in a baseline.
- On pull requests that run the existing product matrix, run a small advisory
  startup-only probe from its built outputs, under the same PR cancellation
  policy. Manual runs collect the full advisory matrix. Run the enforcing job
  on a dedicated x64 runner per OS, selected by `galaxy-bench-pinned` plus the OS label. Only
  scheduled runs from `main` can use those runners.
- Gate only cold-to-connect: fail when p50 is more than 10% or p95 more than
  15% above its baseline. First response remains advisory. Revisit these
  tolerances once later network and recovery baselines exist.
- Take baseline snapshots from reviewed CI artifacts, not local measurements
  or automatic refreshes. Verify both startup metrics against their raw
  samples before comparing, even when no baseline exists. Missing baselines
  publish valid measurements without failing. Reuse the scheduled failure
  reporter to open issues with the standard priority rules or comment on the
  matching open issue.

## Alternatives considered

Gating on hosted measurements risks noisy failures. A single portable
baseline hides meaningful platform differences. Automatically replacing
baselines can ratchet accepted latency upward and obscure regressions.

## Consequences

The nightly matrix requires the explicit opt-in in
[ADR-0201](0201-opt-in-pinned-benchmark-runners.md). Its first successful run
can supply the missing pinned baselines without
enforcing an invented threshold. Additional architectures and musl have
advisory coverage. See the [benchmark runbook](../../bench/README.md) for
artifact capture and re-recording.

## Update (2026-12-24)

With the retirement of Intel Mac support in
[ADR-0003](0003-build-identity-and-ci-matrix.md#update-2026-12-24), pinned
nightly benchmark enforcement covers Linux and Windows x64 only. Apple
Silicon retains hosted advisory coverage.
