# ADR-0048: Standalone host boundary

- **Status:** Accepted
- **Date:** 2026-12-19

## Context

Hosting §§6.1–6.3 and §6.5 require the runtime to communicate with a host
through protocol messages, even in process. Protocol §11.2 distinguishes
broadcast request events from direct callbacks. This slice establishes the
boundary without exposing the effects owned by later features.

## Decision

- The core session-host contract covers awaited effects, protocol callbacks,
  broadcast request events and `host.event`. The standalone host is wired at
  process composition. Its seven domain modules are internal beside the
  existing protocol engine in `Galaxy.Runtime.Core`; no public Core APIs or
  friend access are added for host wiring.
- All 50 names have an explicit fall-through route. Effect names and
  `callerExtensionId` are internal metadata, not wire fields. Execution
  targets are runtime-native and do not enter the table.
- A forward route uses an authenticated owning attachment in the same live
  session and the registered outbound callback path. If multiple clients
  declare the same capability, choose the most recent live declaration and
  never replay a request after a failed hand-off. A related request such as
  dismissal reuses the selected attachment, not the current provider; a
  detached and reattached connection does not revive that attachment.
- The standalone host registers the push delivery path on session adoption.
  Session delivery and process/connection host events share the existing
  per-server queue, worker and cancellation lifetime. The `session.event`
  leaf, subscriptions, replay and pending-request settlement are owned by
  later slices, not by this worker wiring.
- Protocol routing data records event, direct method, settlement and audience.
  Architecture tests reject references from runtime assemblies to client
  types, including a planted reference to a host callback delegate. Runtime
  implementation delegates such as writer scheduling are not host callbacks.

## Spec gaps and conservative choices

- Hosting §6.3 does not assign a code or exact text to the internal
  fall-through. Use an internal `-32601` error with a fixed message and no
  effect name or payload. The owning slices decide native, forward or
  fall-through behavior and user-facing failures.
- Protocol §11.2 explicitly sends both a broadcast and a direct request for
  user input and exit-plan-mode. Each delivery kind has one channel; neither
  leg is dropped. Their shared settlement and MCP interest/confidential-flow
  rules stay with their owners.
- Hosting §6.3 does not specify initial exit-plan-mode state or an enable
  implementation before the feature lands. Report no callback and make enable
  a no-op. No capability is registered on the wire here.

## Alternatives considered

Adding an in-process callback API would violate the hosting rule. Adding a
second worker for session delivery would give the paths different shutdown
lifetimes. Shipping example effect mappings as product behavior would expose
features whose schema and policy owners have not landed.
