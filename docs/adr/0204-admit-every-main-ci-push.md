# ADR-0204: Admit Every Main CI Push

- **Status:** Accepted
- **Date:** 2026-12-29

## Context

The [CI usage review](https://github.com/intergalactive/galaxy/issues/433#issuecomment-8195524008)
found two main runs ([52434714307](https://github.com/intergalactive/galaxy/actions/runs/52434714307)
and [52436060452](https://github.com/intergalactive/galaxy/actions/runs/52436060452))
cancelled before any job started. Setting `cancel-in-progress` to false
protects the running member of a concurrency group, not its pending member.

## Decision

In [CI](../../.github/workflows/ci.yml), append `github.run_id` to the group
only for a `push` to `refs/heads/main`. Different pushes, even for the same
SHA, cannot replace or cancel each other's CI. A rerun still belongs to the
same main push. Leave PR supersession, PR retry isolation, tags, dispatch,
merge groups and the scheduled caller unchanged.

[GitHub's concurrency documentation](https://docs.github.com/en/actions/how-tos/write-workflows/choose-when-workflows-run/control-workflow-concurrency#example-queueing-multiple-pending-runs)
describes `queue: max`, which the [nightly caller](../../.github/workflows/nightly-ci.yml)
already uses (the installed actionlint flags the key). A shared group with
that setting still serializes its runs and cancels overflow past 100 pending;
it cannot supply concurrent, non-coalescing admission. Separate groups
leave scheduling to normal runner capacity.

## Consequences

The same attempt still runs all seven native targets with both publish and
verification forms, plus Spike compile. The required, always-evaluated
`gate` and main/nightly P0 reporting remain unchanged. The review budgets
an additional 513.1 runner-minutes for the two previously dropped runs, not
a saving. Audit the next 30 main pushes for dropped runs and observe queue
pressure; pace landings if concurrent runs contend.
