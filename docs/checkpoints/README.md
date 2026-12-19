# Phase checkpoints

These records identify the commit and evidence used to close a phase, along
with accepted exceptions and outstanding decisions.

| Phase | Result | Tested commit | Evidence |
| --- | --- | --- | --- |
| [P00 — Bootstrap](P00.md) | Passed 2026-12-18 (UTC) | [`b0f023f`](https://github.com/intergalactive/galaxy/commit/b0f023fd04c567568ced0bc8abc6592ef82fd1ea) | [Exit run 50241232444](https://github.com/intergalactive/galaxy/actions/runs/50241232444) |
| [P01 — Contract and foundations](P01.md) | Hosted verification pending | [`2748a48`](https://github.com/intergalactive/galaxy/commit/2748a48e70015318c78fe72fce6353e5a561f292) (Linux source base) | [CI](../../.github/workflows/ci.yml) |

## Required checks

P01's check name is **`checkpoint-p01`** in the CI workflow. It requires the
existing build/test matrix and schema gate to succeed and passing JUnit
reports from `linux-x64`, `osx-arm64` and `win-x64`. It starts no second
build matrix. A lightweight PR can satisfy the check without running the
product matrix; that is not phase-exit evidence. Dispatch CI on `main` for
full evidence on the resulting commit.

The workflow publishes the check; it does not make it required in GitHub.
The repository owner must add `checkpoint-p01` to the required status checks
on `main` (see [the phase-exit policy issue](https://github.com/intergalactive/galaxy/issues/49)).
