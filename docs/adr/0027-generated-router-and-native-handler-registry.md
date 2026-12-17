# ADR-0027: Generated Router and Native Handler Registry

- **Status:** Accepted
- **Date:** 2026-12-17

## Context

The transport and direct in-process front doors need the same native method
bodies. A schema mismatch or a missing required registration should fail at
engine creation, not after a request. NativeAOT must not depend on reflection
or runtime discovery.

## Decision

- Generate immutable route metadata from `api.schema.json` alongside, but not
  inside, the SDK tables. Runtime registration keys keep both directions
  distinct. The table records the wire name, scope, implementation path segments,
  parameter declaration, optional `implName`, access, stability, feature,
  visibility, and engine handling. Implementation names do not change wire
  names or SDK calls.
- The runtime composition root invokes its linked native registrar seams and
  creates one engine. The engine validates and snapshots typed registrations
  for server, session, and session-with-local-context methods. Unknown names,
  wrong scopes, and missing required registrations fail the build of the
  registry. Engine- and explicitly leaf-provided methods are exempt from the
  native completeness check; an unimplemented leaf does not contribute to
  feature discovery. Outbound implementations register their contract scope
  separately and never enter the inbound table.
- Dispatch uses the engine's connection record and the resolved session, not
  any caller name. Schema visibility does not restrict routing. Owner-only
  routes require the authenticated owning connection and exclude extensions;
  other connections see `-32601`. The catalog's in-process-only MCP methods are
  not schema leaves and may only route on the engine's single direct
  connection. In-memory SDK-protocol connections use the transport door.
- Connection registration maps start empty. The engine computes its sorted
  complete features once. `core` requires every canonical protocol §5.6
  member to be declared under `core` and implemented, including cancellation
  in both directions. Per §10.1, `session.event`, `session.lifecycle`, and
  `session.resyncRequired` require both an engine-handled declaration and an
  engine registration. Other features still use their declared contract rows.
  The P02 plan leaves `core` absent until P04 supplies the remaining surfaces,
  including resync and `sessions.open` attach (P04.33); there is no runtime phase switch.
  Transport admission, token authentication,
  experimental opt-in, session lookup, and callback delivery are separate.

## Combined-base refresh

The [native route emitter](../../tools/Galaxy.SchemaGen/NativeRouterEmitter.gs)
and [emitted route shape](../../tools/Galaxy.SchemaGen/Templates/NativeRouteSupport.gs)
are provisional on the original reviewed prerequisite. Its generator still
requires globally unique wire names. The engine is tested with explicit route
rows and does not depend on generated DTOs, proxies, or conditional admission
metadata.

After the amended generator lands:

1. Reconcile the emitter's `RpcLeaf` input and the engine's
   `NativeRouterTable.All` adapter against the combined base. Review
   bidirectional wire names (including `$/cancelRequest`) separately; the
   original generator cannot emit both declarations.
2. Regenerate and compare the production and fixture output, including
   `NativeRouter.g.gs`. Validate canonical flat-union discriminators, `oneOf`
   siblings at reference sites, and conditional admission metadata in the
   amended upstream goldens. Do not infer admission grants from this route
   table.
3. Rerun `CheckNativeRouterTable` and the independent registry probe under
   JIT and full-trim NativeAOT before treating the generated API as final.

## Validation

Schema generation tests check deterministic output for the production and
fixture schemas and validate generated metadata in JIT and full-trim
NativeAOT. The architecture probe runs the same registry validation, connection
scoping, and front-door parity checks in both builds. At this slice's production
schema baseline there are no linked wire method bodies yet, so the engine
advertises no features; later slices register their own contract and bodies.
