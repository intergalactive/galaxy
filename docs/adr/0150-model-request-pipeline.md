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

For multiple choices, use converter order. The first refusal or filter produces
one terminal `content_filter` message, discarding tool calls, their metadata and
replay envelopes. Otherwise use `length`, then `tool_calls` (requested or
present), then `stop`. Publish signed reasoning on its original chunk, with its
own content and calls intact for history replay. The final chunk reports the
merged finish reason. Redact joined visible text and reasoning before any chunk
is published, and discard replay payloads if those channels need rewriting.
Sibling tool calls in one turn share a phase. For manual thinking follow-ups,
omit plain siblings of a signed tool chunk from the Anthropic wire history when
tool results follow; the durable history keeps them and the signed chunk
remains byte-for-byte intact. Usage belongs to the response, not individual choices.
See [#556](https://github.com/intergalactive/galaxy/issues/556). Live Anthropic
returns a single choice. Indexed stream reduction, format-1 recording, retry
and error classification, and per-call usage events remain separate changes.
