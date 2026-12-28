# ADR-0165: Replay proxy in the model transport

- **Status:** Accepted
- **Date:** 2026-12-27

## Decision

With `--replay` in replay mode, the model dispatch step intercepts the canonical
request, its converted wire target, method, and body (but no headers), and the
call context. The hook sees only the target's scheme, host, port, and path;
the live endpoint is unchanged. The runtime shares one matcher for the loaded
recording. The renderer uses the live match mappings, with shell names selected by the same
platform rule as the live tool plan. It retains generated tool-call IDs across
interactions in the same live agent and recorded conversation, clears them when
the session closes, and creates no state for replies without tool calls. Its
response enters the ordinary Anthropic stream parser and completion processing.

The composition root registers a typed replay factory. Matching and rendering
belong to the replay leaf; moving either into Core would move feature behavior,
and no existing dispatch table accepts a replay response before the HTTP send.

Replay does not open the live model transport, obtain credentials, or send an
Anthropic token-count request. A miss is a non-retryable configuration failure.
The terminal error planner emits a `session.error` with `errorType: "replay"`
and the unwrapped replay message, without usage or a provider failure event.
Matched and scripted responses carry the optional, experimental
`responseOrigin: "replay"` on `assistant.usage` and `model.call_failure`, including
when a dispatch hook delivers the response. The runtime sets this independently
of `source` or `initiator`. If a response body began before failure or
cancellation, usage is partial regardless of origin. Replay usage does not
contribute to live accounting. Forwarded live requests are unmarked. With
`--replay` in any mode, providers outside the model transport fail before
request preparation.

## Limits

Only Anthropic Messages has replay support. Chat replay needs a Chat renderer
and stream reader. Live relocated-image origins are not supplied because the
prepared request does not retain that provenance. Record-mode interception and
capture are not part of this decision.
