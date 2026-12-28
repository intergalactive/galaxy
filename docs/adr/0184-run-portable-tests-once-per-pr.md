# ADR-0184: Run reviewed portable tests once per PR

- **Status:** Proposed
- **Date:** 2026-12-28

## Context

Every selected RID currently repeats the same managed assertions. Architecture
and SchemaGen also include substantial platform-sensitive work, so moving
either entire project to one RID would trade away required evidence.

## Decision

Run the full test selection on `linux-x64` for product PRs. On other selected
PR RIDs, omit individual cases explicitly marked `CiScope=PrPortable`. Keep
untagged cases per RID, including newly added cases. Do not infer portability
from a project's name or tag an entire test class. `ci:full` disables this
optimization as well as requesting all RIDs. Pushes, merge-queue, scheduled,
manual and release jobs keep their existing test selections. The separate
clean-build proof policy is unchanged; when active, a secondary PR RID applies
both filters. `ci:<rid>` adds that RID with the normal PR selection.

The reusable workflow verifies each filtered run against the discovered full
inventory minus the opted-in cases (and, if applicable, the two clean-build
proofs). It fails on missing or unexpected cases, including individual theory
rows. A case explicitly skipped on an ineligible host must still leave its
existing skip evidence. This does not replace or relax the
[OS coverage, P01 or P02 requirements](0114-pr-rid-selection.md). P01's
external Wire runs are untouched. P02's per-RID tests are all in Base,
Conformance or SDK, none of which may opt into this filter. The gate still
requires a successful selected job and its existing checkpoint evidence.

## Audit

| Project | Run once on PRs | Keep per RID |
| --- | --- | --- |
| Architecture | Synthetic managed metadata and analyzer fixtures, including compiler diagnostic and stable IL suppression cases. The negative fixture's P/Invoke declarations are inspected as metadata, not called. | Native catalog RID graph, JIT/NativeAOT parity, network/request/session hosting, host paths, and repository/product-output guards. |
| SchemaGen | Schema authoring, lint, reference semantics, managed generator and validator cases. Temporary files in these cases contain test inputs, not OS/path assertions. | Both NativeAOT probes, clean-build proofs under their existing policy, checkout and CLI byte goldens, physical path/root cases and Windows UNC coverage. |
| Replay | Catalog recognition and prompt contract checks over managed input. | Native replay/trim, real path and relocation tests. |
| Tools | None. | Runner/workflow, TRX/OS coverage, and verdict CLI cases, including the synthetic verdict fixture that checks path normalization. |
| StringCatalog | Synthetic parser and formatting cases without host inputs. | Checkout/compiled verification and explicit CRLF/LF equivalence. |

## Measurement

Replayed the final opt-ins against 210 TRX reports from three complete
seven-RID runs:
[52265275271](https://github.com/intergalactive/galaxy/actions/runs/52265275271),
[52263361276](https://github.com/intergalactive/galaxy/actions/runs/52263361276),
and [52258754097](https://github.com/intergalactive/galaxy/actions/runs/52258754097).
Join `UnitTestResult.testId` to its `TestMethod.className` and `name`; classify
matches to the explicit method traits. All 190 marked methods were represented
and accounted for 452 result rows per secondary leg. Sweep the union of all
test start/end intervals per RID; charge savings only to intervals occupied by
portable tests with no retained test running. For each run, subtract those
intervals from the observed first-to-last result span. Report paired savings
separately from the medians of the before/after spans.

| RID | Baseline median span | Modeled median span | Paired savings median (range) |
| --- | ---: | ---: | ---: |
| linux-x64 | 680.4 s | 680.4 s | 0 s (primary) |
| linux-arm64 | 712.1 s | 712.1 s | 7.6 s (0–13.4) |
| linux-musl-arm64 | 847.0 s | 834.1 s | 15.4 s (0–15.9) |
| linux-musl-x64 | 1,223.5 s | 1,223.5 s | 12.0 s (0–15.9) |
| osx-arm64 | 1,073.5 s | 1,073.3 s | 5.1 s (0.2–25.2) |
| win-x64 | 1,482.5 s | 1,436.5 s | 0.5 s (0.4–47.2) |
| win-arm64 | 1,206.1 s | 1,190.6 s | 32.4 s (15.5–51.4) |

These are replays, not hosted after measurements. They do not assume that
parallel test durations are additive and do not account for reduced runner
contention or the extra discovery overhead. In a separate replay of the
first run's filtered TRX, all 113 OS-gated tests were still covered and P02
collected on all seven legs. The retained NativeAOT and clean-build cases
explain why whole-project timing is not a defensible savings estimate.
Recheck net test-step and gate wall time on hosted runs; use `ci:full` if this
trade-off is unfavorable or platform evidence is being investigated.
