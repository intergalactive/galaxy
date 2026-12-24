# ADR-0106: Catalog sources, availability, and capability fallbacks

- **Status:** Accepted
- **Date:** 2026-12-22

## Context

[ADR-0091](0091-model-catalog-record-and-synthesis.md) defines how configured
providers supply model records. The static catalog recognizes behavior IDs
and fills in metadata, but it does not establish that a provider serves a
model or that the runtime can contact it.

## Decision

- Keep configured rows in provider order, with their provider ID and ordering.
  Look up static metadata by behavior ID, preserving the selection and native
  wire IDs. A declared value wins over the static row. An empty reasoning
  effort list, like an absent one, leaves the model's efforts unknown.
- Keep visible rows for providers refused by offline admission and mark them
  unavailable with `offline`. Use the same URL gate as fetch, including
  loopback and port-specific exceptions. No network probe is made to build
  the catalog. An admitted provider is presumed reachable until there is
  discovery evidence to the contrary.
- Omit excluded and subagent-only rows from user lists. Hidden rows need
  `includeHidden` but remain callable by name. Reject a subagent-only model in
  `session.create` before publishing a route, including when its alias was
  supplied. Admission and the catalog use the same subagent-only check.
  A provider's configured behavior ID applies to this check only for an
  identity match; nearest-version fallback supplies metadata, not identity.
- Use the static row for endpoints and missing capabilities. When no row
  specifies efforts, use the matching vendor ceiling only where the provider
  qualifies for it, never on a local endpoint. A request-policy slot override
  does not add catalog capabilities. Default to no vision if neither source
  declares it. The effective prompt limit is 128,000 when neither source sets
  it; leave the raw limit absent to distinguish a default from published data.

## Alternatives Considered

Dropping offline rows would conceal why a configured model cannot be used.
Adding static-only rows or probing URLs during listing would imply or test
availability the registry does not know yet.

## Consequences

Catalog listing is deterministic and does not send HTTP. Discovery merge and
discovery-failure categories, provider-specific availability reasons, and the
SDK list handler are separate work.
