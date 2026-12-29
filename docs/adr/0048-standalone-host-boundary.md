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
  broadcast request events and `host.event`. Composition registers the standalone
  host through the `HostProtocolEngine` seam (Hosting §7.3). Core resolves it
  once per process; an absent seam uses the fall-through host. The factory
  returns the existing seam interface without exposing session internals.
- All 50 names have an explicit fall-through route. Effect names and
  `callerExtensionId` are internal metadata, not wire fields. Execution
  targets are runtime-native and do not enter the table.
- A forward route uses an authenticated owning attachment in the same live
  session and the registered outbound callback path. Engine-owned requests are
  registered separately from engine notifications and use the same writer and
  reply correlation as other callbacks. If multiple clients
  declare the same capability, choose the most recent live declaration.
  Reject declarations from closing connections and skip them during selection.
  Never replay a request after a failed hand-off. A related request such as
  dismissal consumes the attachment generation pinned by the prompt's request
  ID, not the current provider. A prompt that never enters the writer queue
  releases its pin; cancellation or failure after enqueue preserves it. A
  dismissal removes the pin and queues its frame under the same gate, so a
  replacement prompt with the same ID cannot overtake it. A
  detached and reattached connection does not revive that attachment. The shell
  feature retires pins for operations that end without a dismissal.
- The standalone host registers the push delivery path on session adoption.
  Session delivery and process/connection host events share the existing
  per-server queue, worker and cancellation lifetime. The `session.event`
  leaf, subscriptions, replay and pending-request settlement are owned by
  later slices, not by this worker wiring.
- Protocol routing data records event, direct method, settlement and audience.
  Architecture tests reject references from runtime assemblies to client
  types, including a planted reference to a host callback delegate. Runtime
  implementation delegates such as writer scheduling are not host callbacks.

## Alternatives considered

Adding an in-process callback API would violate the hosting rule. Adding a
second worker for session delivery would give the paths different shutdown
lifetimes. Shipping example effect mappings as product behavior would expose
features whose schema and policy owners have not landed.

## 2026-12-20 amendment: host errors and delivery ([#124](https://github.com/intergalactive/galaxy/issues/124))

- Fall-through returns `-32601` with S02-022, `Session host effect not implemented.`,
  and no `data`. It never exposes the effect name or parameters. A method
  returns the error unchanged unless its owning feature defines a fallback.
- Exit-plan capability presence defaults to `false` and enable remains a
  no-op. The later opt-in implementation will report presence only while at
  least one active, subscribed connection has opted in for the session.
- Each request kind has an event route. User input and exit plan mode also
  have a direct callback on the same route. Both channels deliver one pending
  prompt with one `requestId`. Later slices will implement shared settlement:
  the first answer wins, remaining direct requests receive `$/cancelRequest`,
  and a late event-path answer returns `success: false`.

## 2026-12-29 amendment: draining providers ([#135](https://github.com/intergalactive/galaxy/issues/135))

- A connection is closing for capability routing as soon as it can no longer
  accept callbacks, not only once its phase leaves `Active`. A reliable encode
  failure seals the writer and can close callback input while the writer
  flushes earlier frames. During that flush, the connection cannot declare a
  capability and selection skips it, so the request reaches the most recent
  live provider instead of failing with `-32096`.
