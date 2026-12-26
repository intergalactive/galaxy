# ADR-0152: Classify provider errors at the model request boundary

- **Status:** Accepted
- **Date:** 2026-12-26

## Decision

- Reconstruct error details through four `error` envelopes. Recover the
  message from gateway-wrapped JSON when possible, without displaying the
  wrapper. Treat undecodable fields as absent. The actual HTTP failure
  status takes precedence over status embedded in a response body.
- Classify with the current attempt's provider binding and wire model, not
  with the converter or the session default. The same wire protocol can serve
  different providers. Recognize the Anthropic and OpenAI quota and overload
  signals only for their respective bindings.
- Keep the provider code, optional billing link, and parsed `Retry-After` on
  the internal result. Publish only recognized signal codes in the structured
  diagnostic field; map the rest to `other`. User-facing rewrites use the
  configured base URL without userinfo or query parameters. Register endpoint
  secrets for the request lifetime so provider text, including any link
  extracted from it, cannot echo those values. Show a redacted extracted
  message or a status-only fallback, never the raw response body.
- Carry the retry veto into the existing retry policy. Preserve the separate
  inline-system recovery and do not change rate-limit scheduling.
- Translate the network gate's typed offline refusal into a terminal
  `session.error`; no model request was sent. Cancellation before dispatch
  is not a provider failure.
