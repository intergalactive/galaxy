# Phase checkpoints

These records identify the commit and evidence used to close a phase, along
with accepted exceptions and outstanding decisions.

| Phase | Result | Tested commit | Evidence |
| --- | --- | --- | --- |
| [P00 — Bootstrap](P00.md) | Passed 2026-12-18 (UTC) | [`b0f023f`](https://github.com/intergalactive/galaxy/commit/b0f023fd04c567568ced0bc8abc6592ef82fd1ea) | [Exit run 50241232444](https://github.com/intergalactive/galaxy/actions/runs/50241232444) |
| [P01 — Contract and foundations](P01.md) | Hosted verification pending | [`2748a48`](https://github.com/intergalactive/galaxy/commit/2748a48e70015318c78fe72fce6353e5a561f292) (Linux source base) | [CI](../../.github/workflows/ci.yml) |

## Required checks

P01's check name is **`checkpoint-p01`** in the CI workflow. It requires the
existing build/test matrix, explicit evidence that lint, compatibility,
golden and byte-identical regeneration checks ran, and passing JUnit
reports from the existing wire integration test on `linux-x64`, `osx-arm64`
and `win-x64`. PR label changes run only the isolated schema recheck. A
lightweight PR can satisfy the check without running the product matrix;
that is not phase-exit evidence. Record the verdict from the merge commit
on `main` in a follow-up.

Adding or removing `schema-break-ok` does not refresh `checkpoint-p01`.
Once **CI** finishes for the PR's current head SHA, re-run that workflow.
Use **Re-run failed jobs**
(`gh run rerun <run-id> --failed`) if the schema job failed; otherwise use
**Re-run all jobs** (`gh run rerun <run-id>`) so the schema job runs again.
The compatibility gate reads the current PR labels on every attempt.

The workflow publishes the check; it does not change branch protection.
See [the phase-exit policy issue](https://github.com/intergalactive/galaxy/issues/49).
