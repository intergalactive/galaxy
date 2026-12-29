# ADR-0201: Opt in to pinned nightly benchmark runners

- **Status:** Accepted
- **Date:** 2026-12-29

## Context

[ADR-0063](0063-pinned-startup-benchmarks.md) uses dedicated Linux and Windows
x64 runners for benchmark enforcement. The repository Actions runner API
returned `total_count: 0`. Rather than skip when no runner matched
`galaxy-bench-pinned`, Actions waited 24 hours and reported runner queue
timeouts. This produced recurring P1 reports in
[intergalactive/galaxy#532](https://github.com/intergalactive/galaxy/issues/532),
[intergalactive/galaxy#577](https://github.com/intergalactive/galaxy/issues/577),
[intergalactive/galaxy#635](https://github.com/intergalactive/galaxy/issues/635),
and [intergalactive/galaxy#636](https://github.com/intergalactive/galaxy/issues/636).

## Decision

Require the repository Actions variable `GALAXY_BENCH_PINNED_RUNNERS` to be
`true` for the pinned job on scheduled `main` runs. The job-level condition
skips the entire matrix before runner assignment when the variable is unset
or disabled. Do not query the runner API from the workflow.

Once enabled, runner selection, workloads, artifacts, and enforcement stay
the same. Hosted benchmarks and report-only PR probes are unchanged. A
skipped job is not a failure; the existing scheduled reporter and completion
watchdog continue to report real job failures, including queue timeouts if
the opt-in is left on without matching runners.

## Consequences

[intergalactive/galaxy#214](https://github.com/intergalactive/galaxy/issues/214)
remains open for runner provisioning and the matching pinned baselines,
including diff and `request_build`. Follow the
[runner instructions](../../ci/runners.md#pinned-benchmark-runners) to enable
the matrix only after both hosts are ready.
