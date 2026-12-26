# ADR-0152: Classify provider errors at the model request boundary

- **Status:** Accepted
- **Date:** 2026-12-26

## Decision

- Reconstruct error details through four `error` envelopes, using a JSON
  object in a status-prefixed message as a fallback. The actual HTTP failure
  status takes precedence over status embedded in a response body.
- Classify with the current attempt's provider binding and wire model, not
  with the converter or the session default. The same wire protocol can serve
  different providers. Recognize the Anthropic and OpenAI quota and overload
  signals only for their respective bindings.
- Keep the provider code, optional billing link, and parsed `Retry-After` on
  the internal result. Publish only recognized signal codes in the structured
  diagnostic field; map the rest to `other`. User-facing rewrites use the
  configured base URL without userinfo or query parameters. Show a redacted
  extracted message or a status-only fallback, never the raw response body.
- Carry the retry veto into the existing retry policy. Preserve the separate
  inline-system recovery and do not change rate-limit scheduling.
- Translate the network gate's typed offline refusal into a terminal
  `session.error`; no model request was sent. Cancellation before dispatch
  is not a provider failure.
