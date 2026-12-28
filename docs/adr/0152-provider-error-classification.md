# ADR-0152: Classify provider errors at the model request boundary

- **Status:** Accepted
- **Date:** 2026-12-26

## Decision

- Reconstruct error details through four `error` envelopes. Use details
  recovered from gateway-wrapped JSON for classification, not display.
  Treat undecodable fields as absent. The actual HTTP failure
  status takes precedence over status embedded in a response body.
- Classify with the current attempt's provider binding and wire model, not
  with the converter or the session default. The same wire protocol can serve
  different providers. Recognize the Anthropic and OpenAI quota and overload
  signals only for their respective bindings.
- Keep the provider code, optional billing link, and parsed `Retry-After` on
  the internal result. Publish only recognized signal codes in the structured
  diagnostic field; map the rest to `other`. User-facing rewrites use the
  configured base URL without userinfo or query parameters. Collect endpoint
  secrets from each followed URL in an attempt-local sanitizer, never in the
  shared redactor. Match both sets of credentials against the original text
  and render their union once, omitting URL userinfo, queries, and fragments
  before extracting billing links. Only structured plain-text messages can
  reach users; serialized bodies, HTTP status lines and headers get a
  status-only fallback. Check the original extracted message for URL or
  serialization delimiters, including the percent-encoding introducer,
  before masking can hide them. If any are present, publish only the
  status fallback. Request IDs remain separate from error messages.
- Carry the retry veto into the existing retry policy. Preserve the separate
  inline-system recovery and do not change rate-limit scheduling.
- Translate the network gate's typed offline refusal into a terminal
  `session.error`; no model request was sent. Cancellation before dispatch
  is not a provider failure.

## Update — 2026-12-27

Provider-derived diagnostic `errorCode` uses the closed allow-list in
spec 06 §18.3. It selects the first exact match by active provider and field
order, or emits `other`. ChatGPT subscription-sharing codes still drive
classification, retry vetoes, and user-facing messages, but are not
diagnostic labels and cannot mask an allowed field.
