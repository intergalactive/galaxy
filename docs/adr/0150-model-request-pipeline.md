# ADR-0150: Model request pipeline and Anthropic completion handoff

- **Status:** Accepted
- **Date:** 2026-12-26

## Context

Model calls use per-turn clients, provider-neutral input and output, and an
interception point at dispatch.
Tool execution must not race durable assistant-message metadata.

## Decision

- The turn driver owns a provider client across retries and drops it at turn
  end. The engine retains ownership of its transport pool. Standalone attempts
  use the same lifetime rules with a one-attempt turn.
- Preserve the canonical body after tool and completion option projection.
  Resolve headers before converting, and pass the canonical body and wire byte
  count to a pre-send guard. A dispatch interceptor can return the same wire
  response abstraction as live HTTP; reduction does not know its source.
  Live dispatch starts at the first HTTP send, after credential and transport
  setup. Starting a send does not by itself prove that request bytes reached
  the transport; cancellation failure reporting uses confirmed request writes.
  An interceptor that opens the attempt uses the same tracking as direct HTTP.
  Synthetic responses do not count as dispatch.
- Feed live Messages SSE through the Anthropic reducer. Pass canonical completion,
  provider-reported usage, runnable tools and live chunks to the turn loop.
  Stop reading once the reducer accepts `message_stop`; HTTP EOF is not required.
  Append the assistant event, including positional metadata, and publish
  rejected tool arguments as failed results before handing runnable calls to
  the existing finish-attempt seam. A failure-only response prompts a follow-up.
- Measure request preparation through serialization without network, tokenizer
  warmup or model inference. PR probes report only. Nightly `request_build`
  enforcement activates once [#214](https://github.com/intergalactive/galaxy/issues/214)
  provisions pinned runners and records matching baselines.

## Limits

The specification does not define ordering or finish-reason precedence if a
provider returns multiple choices. This implementation joins choices in the
converter's order, with `length` taking precedence over `tool_calls`. Anthropic
returns a single choice. Retry and error classification, per-call usage events,
tool dispatch, and replay matching remain separate changes.
