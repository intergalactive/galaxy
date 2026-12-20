# ADR-0036: Structured P00 exit verdicts

- **Status:** Proposed
- **Date:** 2026-12-17

## Context

Normal spike validation checks the documentation and CI evidence. The P00
preflight must separately decide whether all applicable targets ran and any
failure blocks P00. Markdown prose has no unambiguous schema for that decision.

## Decision

Each S1–S11 directory must contain exactly one `p00-exit.json` beside its
`VERDICT.md`, with the strict JSON shape in the [spike template](../../spikes/README.md).
The preflight reads acceptance from JSON. It uses Markdig's CommonMark AST
with the pipe-table extension to require one visible target table. Raw HTML,
including comments, is forbidden; code blocks do not contribute evidence.
It cross-checks every target and the set of recorded blocked IDs against JSON.
A blocker heading includes its subheadings, ending at the next heading of the
same or higher level. A blocker field in a list includes the entire item, including nested
lists and paragraphs, but not sibling items. Blocker IDs come from visible
text, including link labels and autolinks, not hidden link destinations.
It normalizes a documented workaround to `pass` and `not-run` to `excluded`
only for targets excluded by the runner record or fixed spike OS scope.
Neither verdict file can narrow that scope. Regular spike validation remains
unchanged.

Markdig is a NuGet dependency of the offline, JIT-run SpikeCheck tool only.
CI uses `dotnet run`; the tool is not part of the NativeAOT product publish.
Using a CommonMark parser avoids having to maintain Markdown grammar in the
exit gate.

Phase and slice IDs are checked against the embedded
[`plan-ids.txt`](../../tools/Galaxy.SpikeCheck/plan-ids.txt). It is a static
snapshot covering P00–P27. Tests check its format and ordering, not its
freshness. Update it explicitly when phase or slice IDs change.

## Alternatives considered

Parsing labeled Markdown prose could hide blockers. Fenced JSON examples in
Markdown can be mistaken for live evidence. The standalone JSON file avoids
both ambiguities; cross-checking it prevents a stale copy of the target table
from satisfying the gate.

## Consequences

Owners must update the JSON and human table together. A missing row or status
mismatch fails the preflight. A passing preflight is not itself a recorded
checkpoint.

## Amendment — 2026-12-19

[ADR-0054](0054-ci-gate-phase-exit-and-scheduled-failures.md) keeps the
structured verdict check in CI on every non-tag run, including lightweight
PRs. The dispatchable Phase exit workflow reuses that check from CI rather
than rebuilding it. The verdict format and acceptance rules are unchanged.
