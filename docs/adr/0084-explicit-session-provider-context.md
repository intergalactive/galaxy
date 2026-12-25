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
- Remove the ambient redaction lookup and both architecture exemptions for raw
  environment reads. Embedded startup snapshots only the registered knobs
  consumed by fetch, with applicable explicit host overrides. Standalone provider
  clients refresh only registered proxy knobs not covered by the explicit
  [standalone startup overlay](0059-standalone-startup-environment.md).
  Neither path enumerates the environment. Child-process inheritance stays in subprocess containment, not
  runtime configuration;
  [intergalactive/galaxy#307](https://github.com/intergalactive/galaxy/issues/307)
  tracks the remaining tool-environment contract.
- The Unix NativeAOT wrapper passes startup settings explicitly rather than
  calling the managed setter, which would initialize .NET's whole environment
  cache. The published executable's smoke test verifies the cache remains
  cold through startup
  ([intergalactive/galaxy#310](https://github.com/intergalactive/galaxy/issues/310)).
- Register runtime provider knobs with their defaults, separately from CLI
  options. A registry entry does not activate a feature. Do not look up
  managed-identity variables at all until Azure managed identity is supported;
  any future lookup must be scoped to an Azure provider that explicitly opts in.

## Consequences

The create and warm-resume wire slices will add wire-level provider-admission
tests when their handlers are registered
([intergalactive/galaxy#309](https://github.com/intergalactive/galaxy/issues/309)).
Both handlers can use the same validation path without duplicating provider
rules. Named providers, CLI environment mapping, and new credential mechanisms
remain separate work.
