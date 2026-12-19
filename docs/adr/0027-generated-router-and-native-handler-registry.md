# ADR-0027: Generated Router and Native Handler Registry

- **Status:** Accepted
- **Date:** 2026-12-18

## Context

Transport and direct in-process calls must reach the same native method
bodies. A bad registration should fail at engine creation, before the process
publishes the engine's IDs. This must also work in a fully trimmed NativeAOT
build without reflection or dynamic dispatch by implementation name.

## Decision

- SchemaGen emits `NativeRouter.g.gs` in the existing contract output and
  golden gate. It keeps both wire directions, scope, implementation path,
  parameter presence, optional `implName`, access flags, stability, feature,
  visibility, and engine handling. The implementation path comes from the
  same schema projection as the SDK: only inbound session scope drops
  `session.`. Implementation names do not change wire names or SDK calls.
  The router specification asks for an override but does
  not name a schema field for it; `implName` is optional, non-empty text
  and changing it is wire-compatible. The generator rejects wire declarations
  for the catalog's explicitly in-process-only MCP methods. Lint requires
  `access.ownerOnly: true` for `session.ui.handleHumanAskUser`,
  `session.ui.handleHumanUserInput`, and `session.ui.handleHumanExitPlanMode`.
- Each engine invokes the existing native-handler registrar seam
  ([ADR-0005](0005-layering-exposure-and-seam-registry.md)), validates the
  registry against the table, and snapshots the bindings. The three body
  kinds are server, session, and session requiring local session context.
  Session bodies receive mirrored state; the local context adds a state
  path and its path convention. Unknown names, scope mismatches, and missing
  required methods fail startup. Only engine-handled or explicitly
  leaf-provided declarations may go unbound. Callback send capabilities
  register separately from inbound bodies.
- Separate metadata lookup, route resolution, and invocation let the request
  pipeline run admission before invoking application code. Only server and
  session routes are callable inbound. Internal visibility does not restrict
  routing. Owner-only routes require a current owning attachment to a live
  session under the session gate. Cancellation, detach, or connection close
  revokes that authority. Borrowed attachments, unauthenticated callers,
  extensions, and the direct connection cannot use these routes and see `-32601`.
  This check does not replace per-request callback ownership checks. The
  in-process-only catalog is bound only on the direct connection, which uses
  reserved ID zero and is never added to the process connection index.
- Each connection owns an initially empty registry for external tools,
  commands, workflows, providers, callback flags and pending callback
  ownership. An engine's advertised feature list is computed once, in ordinal
  order, separately from the launch and session flags in
  [ADR-0019](0019-launch-configuration-and-feature-flags.md).
  Unbound declarations do not count as implementations. The canonical
  `core` list comes from the protocol-v1 schema rules, so a partially authored
  schema cannot advertise `core`. `session.event`, `session.lifecycle`, and
  `session.resyncRequired` require engine registrations; outbound
  `$/cancelRequest` can also be implemented by an ordinary outbound registration.

## Alternatives Considered

Hand-maintained wire tables can drift from SDK generation, and reflection-based
discovery makes linkage depend on trimming. Independent transport and direct
handler tables can disagree about binding or invoke different implementations.

## Consequences

The production schema has no RPC leaves at this baseline. This slice does not
author method contracts or advertise placeholder features. As method owners
add leaves, the router consumes them without a visibility filter; `secrets`
appears once its experimental leaves are linked. The focused JIT/NativeAOT
probes validate production registration against the generated table and use
small test contracts to exercise internal routing, callback direction, owner
checks, core discovery, and shared bodies. Admission, token handling, session
lookup, request ownership and wire error mapping remain outside the router.
