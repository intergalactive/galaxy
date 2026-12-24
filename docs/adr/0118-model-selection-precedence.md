# ADR-0118: Model selection precedence

- **Status:** Accepted
- **Date:** 2026-12-24

## Context

A session can receive a model from several sources. Resolving catalog metadata
must not silently replace an explicitly requested version or change the model
ID that the selected provider expects on the wire.

## Decision

- Resolve the first applicable input: no provider, client or persisted model,
  single-provider model, saved model from named settings, supplied default,
  the first provider's configured and then discovered models, or no model.
  Never read model settings from the runtime environment.
- An exact or identity-preserving alias match to the single provider's model
  or wire ID uses the provider's selection and wire IDs. A nearest-version
  match supplies metadata, not request identity.
- Announce selections from settings, the default, or the provider's lists at
  info level. Warn if the selected discovered model has no matching catalog
  row. Skip routers when using a default or a provider list, and reject
  explicit Copilot `auto` while that mode is unsupported.
- Keep the single-provider session admission rule requiring a session
  `model`. The resolver accepts precomputed defaults and discovered models;
  it does not compute defaults, query providers, or classify missing
  credentials.

## Consequences

Selection, catalog listing, and session event metadata use the same selected
ID. The model precedence rules can be tested without network traffic or
changes to the session admission contract.
