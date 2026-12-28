# ADR-0187: Send RPCs and request goldens

- **Status:** Accepted
- **Date:** 2026-12-28

## Context

Spec 02 §8.1 and 03 §6.9 distinguish admitting work from waiting for a
particular message to complete. Spec 03 §6.3 defines the streamed-turn
sequence. Spec 18 §1.4 defines the request replay comparison boundary.

## Decision

- Bind each RPC to the session resolved by the dispatcher. The session's
  queue owns admissions; its run driver resolves the run's model and
  captures the session's current working directory and prompt inputs.
- Register `session.sendAndWait` in its own stable feature and
  `session.sendMessages` under the experimental `session` feature.
  Add route schemas without changing the prior standalone send definitions.
- Install the completion watch before exposing the message to the queue.
  Correlate root assistant messages and terminal events by message ID; use
  the existing event ID, not a synthetic receipt. Quiet removal ends the
  wait without an event ID. Cancelling a completion wait does not retract
  committed work. Close stops new FIFO runs, cancels and settles the active
  drain, then releases all send waits before draining request leases.
  If a paused successor prevents idle, close preserves the started run's
  reply and abort outcome without inventing a completion event. Autopilot
  mode alone does not defer completion past idle; only
  a request explicitly owned by the autopilot controller waits for its stop.
- Keep the batch as one FIFO item, including an empty batch. Pass its
  controls into that run only. The Anthropic final-reply prefill guard
  continues to apply to continuation runs.
  Check each `requiredTool` against the resolved turn tool set before
  dispatch (02 §8.1, 05 §4.1); this is an availability check, not a forced choice.
  The item's drain receipt carries the correlated error to waiting RPCs;
  admission-only replies are unchanged.
- Drive the real RPC pipeline in-process with replay and offline launch
  arguments. Capture canonical bodies at the replay boundary, before
  matching a recording, and compare them in call order with the existing
  normalized request comparator. Compare effort on the provider wire
  separately, since the comparator covers messages and response format.
  Use the canonical event-order matcher for the streamed timeline.
- Observe request completion and local dispatch with explicit signals.
  The socket dial spy rejects connection attempts; no subprocess, network
  listener, or new CI job is needed.

## Scope

The registered model path uses the Anthropic converter and streaming reader
available at this slice. Immediate sends fall back to the FIFO without a
steering consumer. Immediate-lane consumption, interrupt delivery and the
public abort RPC land separately.
