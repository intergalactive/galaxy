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
  Internal SDK observers mark the boundaries; the artificial startup delay
  can only be injected by benchmark tests.
- Keep fixture results for the existing smoke metrics. Mark product startup
  reports as `sdk-stdio` so fixture-only measurements cannot become startup
  baselines. Do not mix OSes, CPU architectures or libc variants in a baseline.
- Benchmark every hosted matrix target for pull requests and manual runs.
  These comparisons are advisory. Run the enforcing job on a dedicated x64
  runner per OS, selected by `galaxy-bench-pinned` plus the OS label. Only
  scheduled runs from `main` can use those runners.
- Gate only cold-to-connect: fail when p50 is more than 10% or p95 more than
  15% above its baseline. First response remains advisory. Revisit these
  tolerances once later network and recovery baselines exist.
- Take baseline snapshots from reviewed CI artifacts, not local measurements
  or automatic refreshes. Missing baselines publish measurements without
  failing. Reuse the scheduled failure reporter so red jobs open a P1 issue
  or comment on the matching open issue.

## Alternatives considered

Gating on hosted measurements risks noisy failures. A single portable
baseline hides meaningful platform differences. Automatically replacing
baselines can ratchet accepted latency upward and obscure regressions.

## Consequences

The nightly matrix queues until the pinned runners are registered. Its
first successful run can supply the missing pinned baselines without
enforcing an invented threshold. Additional architectures and musl have
advisory coverage. See the [benchmark runbook](../../bench/README.md) for
artifact capture and re-recording.
