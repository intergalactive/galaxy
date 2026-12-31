# ADR-0005: Layering, Core Exposure, and the Registration Seam Registry

- **Status:** Accepted
- **Date:** 2026-12-17

## Context

[ADR-0001](0001-dotnet-11-and-gsharp-toolchain.md) establishes one-way dependencies
and NativeAOT compatibility. Core needs access to optional feature behavior without
referencing leaves, handing every leaf access to its internals, or discovering
providers at runtime. G# builds cannot rely on Roslyn analyzers for these gates.

## Decision

- **R1, R2, R7:** [Architecture tests](../../test/Galaxy.Architecture.Tests/LayeringRules.gs)
  read the emitted assembly references of each solution product with the
  [PE metadata reader](../../test/Galaxy.Architecture.Metadata/ManagedAssembly.gs).
  Bases (`Galaxy.Base`, `Galaxy.Base.Strings`, `Galaxy.Contracts`) may depend
  only on other bases within the product. Core may depend on bases, not on
  `Galaxy.Runtime.*` leaves, the `Galaxy.Runtime` composition root, clients,
  hosts or helpers. No runtime layer, including `galaxy-runtime`, may
  reference `Galaxy.Cli` (`galaxy`) or `Galaxy.Tui`.
  The SDK clients and `galaxy-index` / `galaxyd` helpers are distinct from leaves.
- **R3:** In the [pull request checklist](../../.github/pull_request_template.md),
  explain why the first viable option is (1) moving shared code to Core or a base,
  (2) moving the caller to the leaf and using an existing dispatch table, or
  (3) introducing a new per-feature registration seam as a last resort.
- **R5:** [Core exposure checks](../../test/Galaxy.Architecture.Tests/CoreExposure.gs)
  compare visible types, fields, methods (including constructors and accessors),
  properties and events to the [reviewed surface](../../test/Galaxy.Architecture.Tests/core-exposed.txt).
  The inventory uses decoded signatures rather than metadata tokens and records
  generic parameter attributes and constraints on types and methods. Include
  public and externally accessible protected members, respecting enclosing type
  visibility. Also include private method bodies and accessors callable through
  visible interfaces, identified by the `MethodImpl` table. For each inheritance
  chain, follow implicit overrides and explicit `MethodImpl` mappings from
  visible interface and base-class slots until no more bodies are reachable.
  Resolve generic member references and implicit interface bindings against
  open declaring signatures before applying closed generic arguments,
  preserving slot identity through inheritance and canonical assembly/type
  identity (including type-forwarder resolution) across definitions and
  references. Dependency facades may forward types, but Core itself may not
  declare type forwarders: their target definitions and members are outside
  the reviewed Core inventory. Resolve interface bindings across referenced
  assemblies, including slots implemented by internal base types that grant
  Core friend access.
  A renamed or `newslot` body reached this way exposes its own overrides;
  unrelated shadow slots and sibling classes do not inherit that exposure.
  Private interface helpers do not expose same-named class methods.
  Non-visible types implementing visible interfaces or overriding externally
  callable virtual or abstract slots of visible base classes (implicitly or via `MethodImpl`,
  directly or through inherited interfaces and base types, including external
  base classes such as `System.Object`) are also inspected for forbidden
  `ProcessGlobalMutator` exposure without requiring unrelated internal types or
  members in the allowlist. Review each
  `Unlisted` / `Stale` delta and explicitly edit the
  ordinal-sorted, LF-terminated file in the same change. Listing an exposed
  `ProcessGlobalMutator` never permits it. Core cannot grant `InternalsVisibleTo`
  to any other product tier, even when a friend specifies a public key.
- **R4 and startup:** The [composition root](../../src/Galaxy.Runtime/FeatureRegistrationCatalog.gs)
  registers typed hooks in source order, then validates and freezes the
  [registry](../../src/Galaxy.Runtime.Core/SeamRegistry.gs) before any lookup.
  Registration is single-threaded and scoped to one runtime, not process-global.
  The initial session hooks establish registration identity only. Add actual
  operations to the corresponding contract as each feature lands.

| Cardinality | Hooks | Absence |
| --- | --- | --- |
| `SingleRequired` | SessionConstruction, SessionControl, NativeSessionExecution, MethodInvocation, LifecycleProvider | `MissingRequiredSeamException` names all omissions at startup. |
| `SingleOptional` | All other single-provider hooks | `SeamLookupResult` identifies the compiled-out seam. No fallback provider runs. |
| `Many` | NativeHandlerRegistrars, ExecutionTargets | Empty read-only lists. Unknown target kinds return compiled-out with `-32602`; there is no implicit local target. |

## Alternatives Considered

Project files alone cannot prove which references or public signatures survive
compilation. Keep existing project checks and inspect the compiled image too.
Reflection scanning, automatic module initialization, and a global mutable
provider table would make ordering, ownership, or trimming less predictable.

## Consequences

Adding a new hook requires an explicit contract, slot, exposure review, and
registration in the composition root when available. The negative assembly
graph and [seam probe](../../test/Fixtures/Architecture/SeamHost/Program.gs)
are test fixtures, not product dependencies. The Release architecture suite
can reuse the JIT seam probe from the solution build after the
[checkout and Runtime identity checks](0143-share-compatible-test-build-graphs.md#update-2026-12-31-verify-the-release-jit-fixture-before-reuse).
Without verified reuse it builds the JIT probe in isolated outputs.
The suite independently publishes the probe to isolated
outputs for fully trimmed NativeAOT (`PublishAot=true`, `TrimMode=full`),
compares actual registration output, and rejects `IL2xxx` and `IL3xxx`
diagnostics. Native build prerequisites are required.

Separately from registration parity, the same host's `--dispatch` probe
compares R5's metadata-selected bodies with the bodies that write trace
markers under JIT and full-trim NativeAOT:

- `IOverload<int>` dispatch to an inherited virtual `Apply(T)` on a closed
  generic base that also declares a distinct virtual `Apply(int)` overload.
- Dispatch on the same derived instance through an interface with an
  inherited explicit `MethodImpl`, then through a visible base virtual slot
  overridden by that derived type.

These are differential checks for those shapes, not validation of general CLR
dispatch equivalence or runtime type forwarding.

## Amendment — 2026-12-20 ([#50](https://github.com/intergalactive/galaxy/issues/50))

The explicit, handwritten feature-hook list in the composition root is the
permanent design. Do not generate the list or discover providers by reflection.
The registrations are statically reachable, and the JIT/NativeAOT parity test
continues to verify that trimming preserves them.

The [build-time registration guard](../../test/Galaxy.Architecture.Tests/RegistrationGuardTests.gs)
reads metadata from the evaluated product project outputs and traces the
catalog's registration calls. Each core seam interface, including one that
inherits the hook marker indirectly, needs a registry slot. Each concrete
implementation must be registered for every non-wire seam it implements, or
have a provider-and-seam allowlist entry explaining why it is omitted. For
generic seams, a closed slot covers the seam declaration, but provider
bindings match the exact closed contract, including type arguments inherited
from a base type. If a provider implements a different closed form of that
seam, the guard requires a slot for that form too. The guard checks generic
providers using the closed types constructed by the catalog. If none are
constructed, it checks the open definition so an omission is still reported.
The guard follows arguments into straight-line static factories and preserves
the provider's identity when a struct is boxed.
The catalog must not pass the registry or a slot to an untraced call.
Stale exceptions and duplicate registrations for a single-provider seam fail
the guard. The existing native handler-completeness check still covers wire
methods.

## Amendment — 2026-12-29 ([ADR-0194](0194-turn-tool-phase.md))

The `Galaxy.Runtime` composition root may reference the `Galaxy.Runtime.Tools`
leaf to connect the tool-phase sequencer to the turn driver. This does not
change the Core rule: `Galaxy.Runtime.Core` still references neither leaf, and
`Galaxy.Runtime.Tools` still references only `Galaxy.Base.Strings`
([ADR-0092](0092-tool-vocabulary-and-component-boundaries.md)). The
[project layering test](../../test/Galaxy.Base.Tests/NoticeAndLayoutTests.gs)
pins both reference lists.

## Amendment — 2026-12-29 ([#51](https://github.com/intergalactive/galaxy/issues/51))

The `--dispatch` probe now also covers transitive `MethodImpl` chains and
type-forwarded interface contracts. It still runs inside the existing parity
test, so it adds no CI job, build, or publish. Every candidate R5 reports for
the host must be written, in route order, by the JIT and NativeAOT runs.

- A visible virtual getter is overridden by two covariant getter overrides.
  Each override takes a new slot that is bound by a `MethodImpl`, so the
  second override reaches the visible slot only through the first. A sibling
  overrides the first new slot implicitly.
- `IObserver<T>`, `string`, and `Exception` are referenced through the
  `System.Runtime` facade, which forwards them to `System.Private.CoreLib`.
  One type implements `OnError(Exception)` explicitly. Another implements it
  implicitly, and a derived type overrides that body.
- If forwarded references and definitions do not resolve to one canonical
  identity, the implicit bodies are missed. Both base implementers also
  declare a mutator decoy that dispatch never reaches. A decoy becomes a
  candidate if an unresolved contract falls back to exposing every public
  virtual method.

These probes still do not establish general CLR dispatch equivalence.
