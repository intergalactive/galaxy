# ADR-0185: Turn retry recovery and progress

- **Status:** Accepted
- **Date:** 2026-12-28

## Context

A failed physical model call can leave a retryable stream, an API rejection,
or a cancelled run. The turn driver already owns the clock, budget and
failure events. A provider-specific retry loop would bypass those controls.

## Decision

- Use the turn's ordinary budget for non-API and Messages shape retries.
  Program-endpoint fallback may use the existing single recovery credit.
  An incomplete stream that ends at an event boundary uses the turn-level
  stream retry; a second done-but-unfinalizable stream ends the turn.
  EOF inside a frame keeps the same resend veto as a failed read after output.
- Recognize a binding rejection only against the sent Messages body and
  headers, using a field-specific HTTP 400 diagnostic. Suppress the field
  and beta together for the live session, provider instance and wire model,
  including aliases. Retain that observation even when a veto or an
  exhausted budget prevents a resend. Inline instruction hoisting is
  instead local to the logical call. It uses the final wire positions and
  does not change the durable history or provider capabilities.
- Keep the existing attachment-recovery projection and removal events.
  Failure events describe failed calls, not a pre-dispatch cancellation or
  a request-size guard that ran before sending. Main-run cancellation wins
  over attempt-only interruption without changing already-decoded call
  outcomes. Usage publication can abort the run after a successful live or
  substituted call without making that call a provider failure.
- Publish an ephemeral retry reason for each admitted retry and a
  catalog-backed `model_retry` notice only for the root agent. Rate limits
  and oversized requests have no retry notice. Report local request-size
  and upload reductions separately from retry progress.

## Consequences

Retries have one clock and one budget. Recovery changes only the outgoing
copy and scoped runtime state; it adds no persistent schema or public event
fields.
