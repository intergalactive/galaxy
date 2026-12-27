# ADR-0153: Prepare the system prefix at the history boundary

- **Status:** Accepted
- **Date:** 2026-12-26

## Context

Spec 18 §3.1–§3.2 requires a stable leading system prefix whose message count
depends on the destination wire. The durable `system.message` belongs to the
run, while provider requests and their history are built per turn.

## Decision

- Reuse canonical segmented system content for the two-block layout. Move the
  version, model and optional environment identity sections into the tail.
  The assembler emits an empty environment-limitations section as the trusted
  boundary until sandbox guidance is available. Store flattened content and,
  when present, its blocks in the existing `system.message` event.
- Read the converter capability at `PrepareHistory`, before tool and
  completion option projection. Anthropic preserves block boundaries;
  Responses (HTTP and WebSocket) and Interactions declare their kinds in
  routing until their converters land. Chat Completions remains unspecified.
  Apply the same mapping to caller-supplied or projected history, without
  duplicating the recorded run prompt. Count leading system messages on
  the canonical attempt rather than assuming the length from the layout.
- Refresh the session-local prompt/tool snapshot between logical turns when
  captured inputs change. Keep the model and feature flags bound for the run
  and the prompt/tool snapshot fixed across retries. Clock, user text and
  interaction IDs do not enter rendering. Keep `system.message` as a
  once-per-run record. Fall back to caller-supplied tools only when the
  prepared list is absent or has not been composed. A composed empty list
  clears the caller's tools.

Cache markers, the three-block layout, and per-slot resume are deferred.
