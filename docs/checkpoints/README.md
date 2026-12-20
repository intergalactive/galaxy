# Phase checkpoints

These records identify the commit and evidence used to close a phase, along
with accepted exceptions and outstanding decisions.

| Phase | Result | Tested commit | Evidence |
| --- | --- | --- | --- |
| [P00 — Bootstrap](P00.md) | Passed 2026-12-18 (UTC) | [`b0f023f`](https://github.com/intergalactive/galaxy/commit/b0f023fd04c567568ced0bc8abc6592ef82fd1ea) | [Exit run 50241232444](https://github.com/intergalactive/galaxy/actions/runs/50241232444) |
| [P01 — Contract and foundations](P01.md) | Passed 2026-12-19 (UTC) | [`c5d6217`](https://github.com/intergalactive/galaxy/commit/c5d6217b37b9967bb2df097c439d71006c6e6771) | [CI run 50489704413](https://github.com/intergalactive/galaxy/actions/runs/50489704413) |
| [P02 — Protocol and transport](P02.md) | Passed 2026-12-20 (UTC) | [`0200e46`](https://github.com/intergalactive/galaxy/commit/0200e46431acb4301ff7a4023b5c35c4ef5899bc) | [Exit run 50686749352](https://github.com/intergalactive/galaxy/actions/runs/50686749352) |

## Required checks

The CI check is **`gate`**. It requires the selected product jobs and evidence
from exited phases: structured verdicts, schema lint, compatibility, golden and
byte-identical regeneration, passing `checkpoint-p01` wire self-test JUnit
on `linux-x64`, `osx-arm64` and `win-x64`, and passing `checkpoint-p02` JUnit
on all eight product RIDs. A lightweight PR can satisfy `gate` without the
product matrix; that is not phase-exit evidence.

Adding or removing `schema-break-ok` runs only the isolated schema recheck
and does not refresh `gate`.
Once **CI** finishes for the PR's current head SHA, re-run that workflow.
Use **Re-run failed jobs**
(`gh run rerun <run-id> --failed`) if the schema job failed; otherwise use
**Re-run all jobs** (`gh run rerun <run-id>`) so the schema job runs again.
The compatibility gate reads the current PR labels on every attempt.

The workflow publishes the check; it does not change branch protection.
See [the phase-exit policy issue](https://github.com/intergalactive/galaxy/issues/49).

## Reproduce an exit

Dispatch [Phase exit](../../.github/workflows/phase-exit.yml) on `main` with
the desired phase (`P00`, `P01` or `P02`). Record the exact SHA, verdict, and
run and artifact links from the exit. P00 and P02 include the hosted benchmark
matrix; P01 uses the full CI evidence without benchmarking.
