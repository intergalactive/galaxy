# ADR-0084: Explicit session provider context

- **Status:** Accepted
- **Date:** 2026-12-22

## Context

A session must select providers without inheriting credentials from the
runtime's caller. Session settings and durable events must not carry provider
configuration.

## Decision

- Admit a single `provider` at the shared session-open boundary used by
  create and resume construction. Require an explicit, nonblank `model`
  alongside it. A provider's `modelId` describes its behavior model; it does
  not satisfy this requirement. Reject named `providers` and `models` as
  unknown parameters, even when null, and do not read `providers.json` yet.
- Keep that single provider and its selected model in the session registry.
  Without `provider`, create an empty registry even if a model is set.
  Do not merge provider options into settings or persist them. Use the
  session-owned redaction leases and header rules from
  [ADR-0072](0072-provider-config-and-static-credentials.md) and
  [ADR-0080](0080-provider-dispatch-and-attempts.md).
- Remove the dormant ambient redaction lookup and its architecture exemption.
  CLI provider and model variables and GitHub tokens cannot source runtime
  credentials. The existing generic environment capture for host startup and
  proxy resolution does not supply provider configuration;
  [intergalactive/galaxy#307](https://github.com/intergalactive/galaxy/issues/307)
  tracks the distinction between bulk capture and named lookup.
- Register runtime provider knobs with their defaults, separately from CLI
  options. A registry entry does not activate a feature. Do not look up
  managed-identity variables at all until Azure managed identity is supported;
  any future lookup must be scoped to an Azure provider that explicitly opts in.

## Consequences

The create and resume wire handlers can pass session options through the same
validation path without duplicating provider rules. Named providers, CLI
environment mapping, and new credential mechanisms remain separate work.
