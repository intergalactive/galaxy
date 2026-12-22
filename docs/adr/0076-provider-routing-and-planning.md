# ADR-0076: Provider routing and planning

- **Status:** Accepted
- **Date:** 2026-12-22

## Context

The selected model can have a different name from the model sent to the
provider. Neither name tells us which API a provider endpoint serves.

## Decision

- Normalize provider type, wire API, and transport into a provider binding.
  Route from that binding alone. Keep provider kinds distinct from client kinds:
  several provider types can use the same wire API. Do not retry with a different
  wire API if the selected one lacks a converter.
- Keep the selection, behavior, and wire model IDs separate. Use the provider's
  wire alias only when the session model exactly matches the provider model or
  the alias itself. Retain only finite, non-negative output limits on the turn,
  including zero. Pass that limit to the converter; the Chat request writer
  emits `max_tokens` only for a positive value. Other wires own their own rules,
  including any adjustments needed for thinking budgets. Final serialization
  normalizes whole numbers without changing the converter's fields or values.
  This does not change validation of configured provider limits.
- Require a canonical request/response converter pair before creating a turn
  client. Create a fresh client for each turn using engine-owned networking;
  keep static credentials in the session configuration.
- Report the relative endpoint and document eligibility on the route. Both
  regular documents and tool-result documents are native only for PDFs on the
  Anthropic wire in this slice. Other combinations are inlined. The WebSocket
  route uses `/responses`; its client kind distinguishes its transport.

## Conservative choices

- Ignore a configured wire setting, with a warning, on providers that do not
  use it to choose a route. On providers that honor the setting, accept
  `messages` only for OpenRouter. For GitHub Copilot, also ignore the supplied
  transport before checking WebSocket constraints.
- Leave GitHub Copilot without a route until catalog-based endpoint selection
  is available. Claude Agent has no wire route. For managed local models, plan
  the default Chat endpoint; this does not enable managed server startup.
- Report the streaming path template for Anthropic on Vertex. Do not expand
  it or resolve regional, Azure deployment, or other provider-specific URLs
  here.

## Decision update — 2026-12-22

- Only OpenRouter honors `wireApi: messages`. OpenAI, Azure and `local_model`
  reject it; Anthropic and Google provider types still ignore any explicit
  `wireApi` with a warning.
- `local_model` always plans Chat Completions. An explicit `responses` value
  is ignored with a warning. Local model dispatch remains unavailable.
- GitHub Copilot remains unresolved and is refused by dispatch. Anthropic
  Vertex endpoint reporting keeps the unexpanded `:streamRawPredict` template;
  `:rawPredict` is reserved for internal non-streaming calls.

Decided in [#285](https://github.com/intergalactive/galaxy/issues/285).

## Consequences

Planning can describe routes that are not enabled. Existing session admission
still accepts only the currently supported provider configurations. Converter
implementations, WebSocket request policy, provider-specific document capability
checks, and Responses prompt-cache and limits metadata are separate work.
