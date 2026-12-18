# ADR-0036: Structured P00 exit verdicts

- **Status:** Proposed
- **Date:** 2026-12-17

## Context

Normal spike validation checks the documentation and CI evidence. The P00
preflight must separately decide whether all applicable targets ran and any
failure blocks P00. Markdown prose has no unambiguous schema for that decision.

## Decision

Each S1–S11 verdict must contain exactly one standalone `p00-exit` fenced
block with the strict JSON shape in the [spike template](../../spikes/README.md).
The preflight reads only that block for spike acceptance, target status, and
deferred blockers. It rejects missing, duplicate, malformed, or ambiguous
declarations. The runner record and fixed spike OS scopes determine exclusions.
Regular spike validation remains unchanged.

Phase and slice IDs are checked against the embedded
[`plan-ids.txt`](../../tools/Galaxy.SpikeCheck/plan-ids.txt). It is a static
snapshot covering P00–P27. Tests check its format and ordering, not its
freshness. Update it explicitly when phase or slice IDs change.

## Alternatives considered

Parsing labeled Markdown prose made exit depend on formatting and could hide
blockers. A separate sidecar would separate the machine decision from the
verdict it describes.

## Consequences

The exit decision is independent of prose formatting. Owners must keep the
structured block and the human evidence in sync. A passing preflight is not
itself a recorded checkpoint.
