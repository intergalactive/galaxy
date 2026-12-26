# ADR-0042: Spike workflows run on toolchain changes, not product changes

- **Status:** Accepted; superseded in part by [ADR-0054](0054-ci-gate-phase-exit-and-scheduled-failures.md)
- **Date:** 2026-12-18

## Context

Each spike under `spikes/` proved one capability on the eight CI targets
and recorded a verdict. A spike's CI job keeps running until the product
slice that covers the same capability deletes the spike. Until then, the
job also guards toolchain changes: a .NET SDK, G# compiler or package bump
must pass the spike jobs.

Several spike projects reference `src/Galaxy.Base`. Their workflows
therefore also triggered on `src/Galaxy.Base/**` and
`test/Galaxy.Testing.Common/**`. Almost every protocol and contract PR
touches `Galaxy.Base`, so one push started five spike workflows, each with
its own eight-target matrix: about 47 jobs, against 9 for the product
matrix. The spike runs filled the runner queue and delayed product CI.

A change to `Galaxy.Base` cannot change a spike verdict. Each verdict
depends on the toolchain, the packages and the platform. A product change
can only break a spike's build.

## Decision

- Spike workflows (`spike-s*.yml`) trigger on pull requests only for their
  own paths, the shared spike workflows, SpikeCheck, `ci/runners.md`, and
  the toolchain inputs `global.json`, `Directory.Build.*` and
  `Directory.Packages.props`. Push triggers on `main` keep the paths they
  already had, without product paths. Manual dispatch is still available.
  No spike workflow triggers on `src/**` or `test/**`.
- The `linux-x64` leg of [CI](../../.github/workflows/ci.yml) runs
  [`ci/build-spikes.sh`](../../ci/build-spikes.sh). The script compiles
  every spike project, including the spike test projects, in one solution
  build. It runs no spike tests, and `GalaxySpikeCompileOnly=true` skips
  post-build publishing such as the S10 server publish. It catches a product
  or shared test-helper change that breaks a spike's compile.
- Spikes are still deleted by the product slices that replace them.

## Alternatives Considered

- **Keep the product-path triggers on pushes to `main` only.** Each merge
  would still run about 47 spike jobs to detect build breaks, which the
  compile-only step detects in one job.
- **Run the spike matrices on a weekly schedule.** This spends runner time
  when nothing relevant has changed, and it reports breaks late.
- **Delete all spike workflows now and keep only the verdicts.** Toolchain
  bumps would lose the cross-target evidence that the spikes provide until
  the product slices replace them.

## Consequences

- Product PRs no longer start spike matrices. A product change that alters
  runtime behavior a spike depends on, but still compiles, is not detected
  until the next toolchain change or manual dispatch. This is acceptable
  because the spikes test toolchain and platform capabilities, not product
  behavior.
- A toolchain PR still runs every affected spike matrix.
- PRs that change only lightweight paths skip the product matrix
  ([ADR-0004](0004-ci-minute-discipline-and-pr-gating.md)), so they also
  skip the compile-only step. Those PRs run the matching spike workflow.

## Amendment — 2026-12-19

[ADR-0054](0054-ci-gate-phase-exit-and-scheduled-failures.md) consolidates the
remaining probes into Toolchain checks, removes push triggers, adds a weekly
run, and retires the S1/S2 workflows without deleting their sources or evidence.
The compile-only step and the exclusion of product paths are unchanged.

## Update (2026-12-24)

The [CI workflow](../../.github/workflows/ci.yml) runs `ci/build-spikes.sh`
in a parallel Ubuntu job instead of at the end of the Linux x64 product
leg. The fresh job has its own budget for native setup and restore, without
changing the runner and verdict checks' five-minute budget. A local build
with empty project outputs took about four minutes before runner setup.
The separate job can repeat restore and compilation of shared references,
but it doesn't reuse or wait on product artifacts. The project selection
and compile-only flags are unchanged. The `gate` requires the job whenever
the product matrix runs; docs-only PRs and release tags skip it. Only
Markdown in known documentation paths can qualify for that skip; package
inputs, native inputs, and notices are not exempt. The separate toolchain
workflows and their triggers are unchanged.
