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
  visibility, and engine handling. Implementation names do not change wire
  names or SDK calls. The router specification asks for an override but does
  not name a schema field for it; `implName` is optional, non-empty text
  and changing it is wire-compatible. The generator rejects wire declarations
  for the catalog's explicitly in-process-only MCP methods.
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
  routing. Owner-only routes require the authenticated owning connection,
  not an attachment, extension, claimed caller identity, or local authority.
  Other connections see `-32601`. The in-process-only catalog is bound only
  on the direct connection, which uses reserved ID zero and is never added
  to the process connection index.
- Each connection owns an initially empty registry for external tools,
  commands, workflows, providers, callback flags and pending callback
  ownership. An engine's feature list is computed once, in ordinal order.
  Unbound declarations do not count as implementations. The canonical
  `core` list comes from the protocol-v1 schema rules, so a partially authored
  schema cannot advertise `core`; engine notifications must be linked too.

## Alternatives Considered

Hand-maintained wire tables can drift from SDK generation, and reflection-based
discovery makes linkage depend on trimming. Independent transport and direct
handler tables can disagree about binding or invoke different implementations.

## Consequences

The production schema has no RPC leaves at this baseline. This slice does not
author method contracts or advertise placeholder features. As method owners
add leaves, the router consumes them without a visibility filter; `secrets`
appears once its experimental leaves are linked. The focused JIT/NativeAOT
probes exercise internal routing, callback direction, owner checks, and shared
bodies using small contracts. Admission, token handling, session lookup,
request ownership and wire error mapping remain outside the router.
