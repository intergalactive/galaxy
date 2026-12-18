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
The preflight reads acceptance from JSON. It strips HTML comments and fenced
code before using the existing parser to require one visible target table.
It cross-checks every target and the set of recorded blocked IDs against JSON.
It normalizes a documented workaround to `pass` and `not-run` to `excluded`
only for targets excluded by the runner record or fixed spike OS scope.
Neither verdict file can narrow that scope. Regular spike validation remains
unchanged.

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
