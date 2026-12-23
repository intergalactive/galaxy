# ADR-0099: Model-visible conversation

- **Status:** Accepted
- **Date:** 2026-12-22

## Context

The [conversation reducer](0087-conversation-event-projection.md) rebuilds root
history from events. A model request needs a separate view: it can carry
temporary messages, must not disclose internal attribution, and cannot send an
assistant tool call without a result.

## Decision

- Keep the system prefix separate from chat. Project user text and recorded
  attachments through the existing composition path. A durable reasoning
  baseline from `session.info` is an internal boundary, not a chat message.
  Model serialization removes private members recursively from the outbound
  copy. It preserves untouched values byte-for-byte, including opaque provider
  data and escaped text, and does not change stored attribution.
- Classify messages as durable, run-retained, or request-only. During an admitted
  root run, committed events update the working conversation in order. When
  that run ends, its chat replaces live history; system slots and attribution
  stay intact because settlement does not round-trip through model JSON.
  Request-only additions never enter history. A rebuild sees only durable events.
- Build the model view by matching tool results to the preceding native
  occurrences of their call IDs. Place results next to their calls in call order and use
  S03-001 when a result is absent. This request-only repair never masks a later
  real result or changes the log. Failed tool results choose non-empty result
  text, then non-empty error text, then S03-004.
- Keep instruction role selection pure. Discard blank, turn-scoped and
  untrusted updates, and return the role and private flags for accepted inputs.
  Wiring instructions, tool completions, and abort or resume repair into the
  reducer follows their event and lifecycle work; this change adds no leaves.

## Consequences

Tests can compare the live and rebuilt model view byte-for-byte, including
orphan repair. Run-retained messages survive the next run in the same process
without entering the session log. Provider converters receive the internal
reasoning boundary; unconsumed markers never reach the wire as chat messages.
Anthropic effort-entry conversion belongs in the Anthropic converter, which
does not yet exist.
