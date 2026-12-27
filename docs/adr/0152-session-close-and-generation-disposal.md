# ADR-0152: Serialize session close by generation

- **Status:** Accepted
- **Date:** 2026-12-27

## Context

A connection can own several sessions, and several connections can own one
session. Closing the last owner's attachment must not race a same-ID resume or
drop the shutdown event before the subscriber's writer can accept it.

## Decision

- Keep detach and destroy as connection-scoped requests. Capture the attachment
  before waiting for the canonical lifecycle writer; the request must not
  acquire a session admission it later needs to drain. Under the routing gate,
  consult the weak owner index and host retentions, not the subscriber count.
  Keep the last owner's subscription through close and remember an in-flight
  detach so a duplicate can fail without waiting.
- The event writer records one terminal shutdown and seals the generation. Use
  accepted `assistant.usage` records to accumulate the available model metrics;
  omit metrics for services that are not present. Event fanout continues to
  recognize the closing generation until it drains into the subscriber writers.
- The session's existing completion cell owns the dispose ladder. Core cleans
  up its resources and uses lifecycle host hooks for the ordered stages without
  a reverse dependency on any leaf. Providers outlive their task executions.
  Recheck the registry key after asynchronous hooks. A disposed generation is
  not routable; an outstanding active reference can delay removal of its entry.
- Reuse the .NET wire JUnit report from each selected product RID to verify the
  required `p03-session-lifecycle` scenario in `gate`.

## Consequences

The short routing gate is never held while awaiting a host hook or event drain.
No metadata reads were added to lifecycle encoding. Disk state, resumable
hooks, and ownerless timers remain separate from in-memory disposal.
