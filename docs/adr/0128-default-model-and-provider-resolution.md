# ADR-0128: Default model and provider resolution

- **Status:** Accepted
- **Date:** 2026-12-24

## Context

[ADR-0118](0118-model-selection-precedence.md) establishes model selection
precedence. The automatic default step must resolve a model offered by a
configured provider. The catalog describes model behavior; it does not make
a model available or determine its endpoint.

## Decision

- Select the first eligible, visible, available model in the supported catalog
  order (06 §10.3, 06a §13). Keep the canonical selection ID, the offering
  provider's key and its wire ID together. Dispatch uses the bound provider's
  endpoint and credentials and writes the wire ID to the request's `model`
  field, even when the input used the canonical ID. Default selection matches
  exact catalog IDs and legacy or Claude aliases, not nearest versions.
- Before dispatch, bind a selection without a provider key through the session
  registry. Resolve native IDs and their catalog aliases in provider order,
  restricted to the named provider when qualified. Use the matched row's
  provider and wire ID without changing the session's selected ID.
- A session may exist without a model provider. Requiring a model for a turn
  reports SX-010 when no provider is configured or when neither a model nor
  a credential source is available. If a credential source is configured but
  nothing can be selected, report SX-017. These checks do not send requests
  or invoke credential commands. They do not change public session admission.
- OpenAI-compatible and Anthropic providers must supply a base URL. Explicit
  credentials take precedence in bearer token, command, static key order.
  Missing credentials alone do not reject either kind: Anthropic warns, and
  OpenAI-compatible endpoints may be unauthenticated.

## Consequences

Catalog aliases, including `claude-sonnet-5.5` and `claude-sonnet-5-5`, do not
change the provider's request model. A selected wire ID cannot be combined
with a separately chosen provider at dispatch.
