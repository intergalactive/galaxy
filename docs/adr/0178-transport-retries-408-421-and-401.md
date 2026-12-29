# ADR-0178: 408/421, transport-level retries and 401 handling

- **Status:** Accepted
- **Date:** 2026-12-27

## Context

A provider can reject a model request before reading the entire body. The
ordinary final-retry attachment omission in [ADR-0169](0169-turn-api-retry-policy.md)
must not change the first resend for this failure. A slow response and a slow
upload require different recovery.

## Decision

- Recognize upload timeout only from an explicit timeout during an outbound
  content write or its final transport flush, or from Copilot's structured
  `user_request_timeout` on HTTP 408.
  Cancellation, the response-header deadline, response reads and a generic
  408 do not advance upload recovery.
- Use the turn's existing retry policy, vetoes and budget, not the shared
  processor recovery credit. The first retry repeats the serialized body
  on a fresh connection, even on the last budgeted retry. Later retries omit
  historical binary attachments, then historical reasoning. Skip steps that
  cannot reduce the body. Reuse [ADR-0172](0172-request-size-recovery.md)'s
  projection and protection for current inputs, signed blocks and tool replay;
  durable history stays unchanged. No current route opts into immediate shrink.
- A Chat 408 disables connection reuse for the rest of the run. A fresh
  connection goes through the existing admission gate; offline non-loopback
  targets cannot reach DNS or dial. A generic 421 does not trigger a retry
  by default or change the endpoint. A permitted 421 retry uses a fresh connection.
- Keep the logical call ID across retries and use new physical attempt IDs.
  Do not resend after successful-response output begins, including a partial
  frame that the decoder has not delivered. Do not add a transport retry
  loop for HTTP failures; the WebSocket and Copilot-specific reconnects and
  credential renewals are outside this decision.
- Header-preparation network failures are connection errors and retry after
  one second. HTTP connect-stage errors retain their separate backoff.
  On 401, classify the error before trying cancellable command credential
  acquisition once per turn. Permanent errors do not launch a refresh.
  Only a changed credential can use the shared processor recovery credit;
  send that credential without running the command again. Otherwise the
  credential is acquired per request. A 401 authorized by status policy
  follows its backoff and final-retry attachment removal; other 401s get
  at most two one-second fallback retries within budget. Honor server retry
  vetoes and the delay cap. If refresh is cancelled, report the completed
  API failure once, then abort without a resend. A persistent 401 or 403 uses the
  authentication diagnostic; retry exhaustion elsewhere keeps its existing
  canonical diagnostic.
- For a documented image-data or unsupported-image-media-type 400, retry with image placeholders
  if the outgoing image count can be reduced. Keep originals in history
  and signed blocks on the wire. This request-changing retry uses the
  same shared recovery credit as other processors.

## Consequences

Tests distinguish logical calls, physical sends and fresh client leases.
When the transport cannot attribute a timeout to an outbound body write,
the ordinary retry policy applies. A byte-identical resend does not
rebuild the prompt, even if prompt state changes between attempts.

The retry specification names a context-limit token adjustment but does not
define an adjustment to apply without a compaction or truncation processor.
Leave unhandled context-limit errors unchanged rather than guessing a token
budget. A corrupt-image error may not identify the bad part; for the documented
data errors, use the request-only image placeholders rather than trying to
infer which source file was bad.

**2026-12-28:** A context-limit rejection stops retry planning unless a
context processor has actually reduced the prompt. Neither a retryable status
nor `x-should-retry: true` overrides this veto. With no reduction, return the
original API error without changing the limits, resending, waiting, or charging
the retry budget or recovery credit. Actual reduction can use the existing
one-second retry path and shared recovery credit, subject to the usual vetoes.
In particular, a server retry delay over the cap blocks the resend. A
context-limit rejection carried by an authentication or rate-limit status keeps
its context diagnostic and does not pause queued turns.
