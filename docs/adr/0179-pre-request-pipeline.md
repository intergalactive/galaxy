# ADR-0179: Pre-request pipeline

- **Status:** Accepted
- **Date:** 2026-12-28

## Context

Spec 18 §2.4 fixes the order of the pre-request stages for every attempt,
including retries. Spec 05 §5.8 and §5.14 and spec 06 §10 define the model
and effort inputs. [ADR-0163](0163-one-attempt-streaming-and-assistant-messages.md)
introduced the ordered chain; [ADR-0173](0173-request-slot-layout.md)
introduced the canonical message slots.

## Decision

- Keep stages `0a`, `0b`, `0c`, `1`–`7`, `7a`, and `8` in order. Select
  the run-bound model and resolve effort against its existing policy at
  `0a`. The policy defaults an adjustable model without a configured
  default to medium and clamps it to the supported levels. At `0c`,
  apply the selected effort to this call's provider options without
  changing the session selection or treating an implicit effort as an
  explicit override.
- Refresh the selected provider's dynamic credential at `0b` with the
  attempt's cancellation token. Reuse the command acquirer and its
  origin, network-admission and redaction checks. Hold the acquired
  credential through the attempt; retrying reacquires it. Static-token
  providers and replay do not run the acquirer. A cancelled refresh
  stops before request build and emits no provider failure.
- Stage `7` moves a newly appended hint ahead of an existing trailing
  warning and preserves that order after each final cut. It does not
  generate hint or warning text. Stage `8` builds from the immutable
  finalized list without appending a suffix. Provider history adaptation
  and size probes use that same snapshot; probes do not rerun processors.
- Use the run's conversation and provider context; the pipeline neither
  discovers a repository root nor uses a connection as a session key.

## Scope and spec gaps

No new spec gap identified. SDK bearer-token callbacks, phase model
switching, native reasoning-update messages and durable boundaries,
steering drain, concrete budget cuts, hint/warning production and
pre-model request hooks remain in their owning slices.
