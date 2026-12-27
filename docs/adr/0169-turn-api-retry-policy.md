# ADR-0169: Turn API retry policy

- **Status:** Accepted
- **Date:** 2026-12-27

## Decision

- Keep retries in the logical turn driver. Each admitted retry reruns request
  preparation over the current canonical conversation. API delays and sleeps
  use the shared retry helper and the injected clock. Delay rejection returns
  the raw API failure; an accepted delay without retry budget uses the
  catalog exhaustion format. Cancellation wins over either result and
  preserves the elapsed backoff, including a partial sleep. The first run
  cancellation signal records the end before callbacks are queued.
- A provider retry veto precedes scheduling. Otherwise processor delay wins
  over a credential refresh, which wins over status policy and the bounded
  transient 401 fallback. Request-changing recoveries share one extra
  attempt beyond the normal retry budget.
- Only a status-policy retry on the last ordinary retry can trigger generic
  shrink. Do not shrink for 429 or a recognized upload timeout. Recognize a
  structured Copilot `user_request_timeout` on HTTP 408; a bare 408 is not
  upload evidence. Leave the fresh connection and upload recovery stages to
  the transport recovery slice. No current route opts into immediate
  shrink; any future route opt-in belongs to that recovery, not to generic
  shrink.
- Append `assistant.turn_retry` as an ephemeral internal event without
  changing the positions of existing schema branches. The
  specification calls for attachment removal events but does not specify
  their payload; use a single runtime-only scratch diagnostic
  `session.binary_removed` per reduction, with the turn and part count and
  no attachment data. It has no public or durable schema entry.
  Interpret historical as before the latest user message group. Omit parts
  from the outgoing copy, not from durable history, and preserve replay
  envelopes and tool pairing.
