# ADR-0118: Model selection precedence

- **Status:** Accepted
- **Date:** 2026-12-24

## Context

A session can receive a model from several sources. Catalog lookup can resolve
a requested model to the configured provider model without changing the model
ID that the provider expects on the wire.

## Decision

- Resolve the first applicable input: no provider, client or persisted model,
  single-provider model, saved model from named settings, automatic default,
  the first provider's configured and then discovered models, or no model.
  Never read model settings from the runtime environment.
- Match the single provider's model or wire ID exactly or through the full
  catalog lookup, including nearest-version matching. A match uses the
  provider's selection and wire IDs. A nearest-version metadata match alone
  does not make an otherwise unconfigured model subagent-only.
- Announce selections from settings, the default, or the provider's lists at
  info level. Warn if the selected discovered model has no matching catalog
  row. Skip routers by selection or wire ID when using a default or a provider
  list. OpenRouter's `auto`, `auto-code`, and `auto-beta` remain selectable by
  name. Explicit Copilot `auto` stays unsupported.
- Keep the single-provider session admission rule requiring an explicit,
  nonempty session `model` on create and resume, even when `provider.modelId`
  is set. The internal resolver can still use `provider.modelId`.
- Compute the default from the catalog's supported order and the available
  provider rows. Keep the provider's wire ID, including a dashed Claude alias.
  The catalog alone does not make a model available.
- A session may exist without a model provider. Requiring a model for a
  provider turn fails with SX-010 when no provider is configured, or when
  neither a model nor a credential source is available. If a credential
  source is configured but nothing can be selected, report SX-017. This
  check does not send requests or invoke credential commands.
- OpenAI-compatible and Anthropic providers must supply a base URL. Explicit
  credentials take precedence in bearer token, command, static key order.
  Missing credentials alone do not reject either provider kind: Anthropic
  warns, and OpenAI-compatible servers may be unauthenticated.

## Consequences

Selection, catalog listing, and session event metadata use the same selected
ID. The model precedence rules can be tested without network traffic or
changes to the session admission contract.
