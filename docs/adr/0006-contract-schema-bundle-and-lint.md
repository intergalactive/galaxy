# ADR-0006: Contract Schema Bundle and Lint

- **Status:** Accepted
- **Date:** 2026-12-17

## Context

Clients need to identify the contract a runtime actually ships. Hashing a
checkout or regenerating JSON at runtime can disagree with the embedded
bytes. The initial schemas must also support incremental authoring: the
absence of a future method is not an error, but publishing it with the wrong
feature or stability is.

## Decision

Keep the protocol version in [`protocol-version.json`](../../schema/protocol-version.json),
separate from the runtime build version. Lint and bundle generation reject
versions without a rule set; only version 1 is supported. The three draft
2019-09 source documents start with shared definitions only. Owning slices
add RPC leaves and event or diagnostic types.

[`Galaxy.SchemaGen`](../../tools/Galaxy.SchemaGen/) reads JSON without
reflection. `lint` checks the three documents and, when present, the separate
`remote.schema.json`. It checks schema keyword shapes and annotations in
schema positions, not example data. It does not fetch references or validate
runtime instances. The [authoring profile](0041-contract-schema-authoring-profile.md)
also limits how schemas map to SDK types. Diagnostics include the source file
and location:

| Rule | Constraint |
| --- | --- |
| SG001–SG005 | Readable, unambiguous JSON; draft; schema keyword shapes; protocol version; API groups and tree |
| SG006–SG010 | Required wire name, path match, description, stability and feature |
| SG011–SG014 | Session parameters, notification shape, visibility and engine handling |
| SG015–SG018 | Feature namespace, known `x-feature`, protocol stability and access flags |
| SG019–SG022 | `x-secret`, `x-extensible-enum`, `deprecated` and `x-stability` |
| SG023 | Local API reference targets; member stability on the four v1 partial surfaces and experimental leaves |
| SG026–SG028 | Authoring profile: reference targets, explicit object declarations and supported forms |

Nested names and dotted keys map to the same wire path; every `.`-separated
segment must be non-empty and non-whitespace. A leaf cannot also
be a namespace; use a separate dotted key for a nested method. Wire names
must be unique across `server` and `session`, and independently across
`clientSession` and `clientGlobal`. Only `session` adds a `session.` prefix.
The [v1 table](../../tools/Galaxy.SchemaGen/ProtocolV1.gs) looks up stability,
feature and member rules by direction and wire name. For example, incoming
`server.connect` is stable, but outgoing `clientGlobal.connect` is experimental.
The literal `$/cancelRequest` is a stable `core` notification in both directions.
Other unlisted leaves are experimental. Their feature
is the first namespace (`session.<first>` for session leaves), or `server` /
`session` for unqualified server / session methods. Client callbacks use the
first segment. Feature annotations may reference the v1 catalog (including
option-only `session.github` and not-yet-authored namespaces) or an authored
namespace. Engine handling is a separate explicit allowlist: `status.get`
is engine-dispatched, while `sessions.open` is router-dispatched.

`$id`, `$ref` and `$recursiveRef` must be RFC 3986 URI references; `$id` cannot
contain a nonempty fragment, `$vocabulary` keys must be URIs with a scheme,
`$anchor` values must match the full-string anchor grammar, and any nested
`$schema` declaration must stay on draft 2019-09. Resolve local API references
(including empty `""` self-references) after indexing all groups, using fragment
pointers and named `$anchor` references in the enclosing `$id` resource. Only
object or boolean schemas at known schema positions are targets, never
annotations, examples or keyword containers. Report missing targets at the
authored `$ref` or `$recursiveRef`, including in result schemas.

Every `session` and `clientSession` leaf needs a `params` schema declaring
`sessionId`. Reject cyclic targets when checking this declaration.
An `allOf` component can supply the declaration;
`anyOf` and `oneOf` need it in every alternative unless a shared constraint
already declares it. Neither nested objects nor conditional branches can
supply an unconditional `sessionId`.

For incoming `connect`, `session.create`, `session.resume` and `session.send`, the v1
member table distinguishes stable top-level params and result properties from
experimental additions, including members declared in `then`, `else` or
`dependentSchemas` and stability markers applied to a member itself through
local references or composed schemas. References (including `$recursiveRef`)
composing these objects or their members must resolve locally without cycles so
SG023 can check them. Only additions must carry `x-stability: "experimental"`.
The stable `connect` parameters are `token`, `clientInfo`, `supportedTaskKinds`,
`encodings` and `experimental`. `purpose` and new parameters need the marker.
Experimental leaves cannot declare stable members, even in nested schemas or
through `$recursiveRef` targets.

Numeric keyword checks use the original decimal digits and exponent, without
binary rounding. Each feature annotation is checked separately. Locations
escape `~` and `/` in property names as `~0` and `~1` (RFC 6901).

`bundle` runs lint before writing compact UTF-8 without a BOM or trailing
newline. It preserves authored object key order, array order and
number tokens. In particular, `properties` order is wire order for generators;
reordering it changes the digest, while whitespace changes do not. Each
compact document is inserted byte-for-byte under the following fixed wrapper:

| Key, in order | Source |
| --- | --- |
| `protocolVersion` | Integer `version` from `protocol-version.json` |
| `runtimeVersion` | MSBuild `Version` (or the explicit CLI argument) |
| `api` | `api.schema.json` |
| `sessionEvents` | `session-events.schema.json` |
| `lifecycleDiagnostics` | `lifecycle-diagnostics.schema.json` |

`remote.schema.json` never enters the bundle or its digests. Each of the
four outputs has a `sha256:` digest over its exact bytes, encoded in
lowercase hex. `ContractInfo.g.gs` contains these constants and the protocol
version, with LF line endings and no timestamp.

[`Galaxy.Contracts`](../../src/Galaxy.Contracts/) has a build-only project
reference to `Galaxy.SchemaGen`, not an assembly or package dependency.
The outer restore and build supply the host tool independently of the target
RID. MSBuild invokes its DLL through `DOTNET_HOST_PATH` (or `dotnet` when
unset), without another restore. Design-time evaluations never invoke the
generator and include only generated files that already exist.
`ContractSchemaBundle` exposes copies of the four embedded resources and
runtime digest properties. Use these properties
for the loaded assembly; `ContractInfo` constants capture the compile-time version.

## Alternatives Considered

- Checking in generated constants would allow stale digest values to compile.
- Loading schemas from disk at startup would require distributing loose files
  and would make the runtime's contract depend on deployment state.

## Consequences

Building the library incurs a host-tool build but needs no prebuilt tool.
Changing the runtime version changes the bundle digest, not the individual
document digests. The [tests](../../test/Galaxy.SchemaGen.Tests/) check lint
diagnostics, hash the resources independently and compare two clean Release
builds at the same path, subject to the [ADR-0001](0001-dotnet-11-and-gsharp-toolchain.md)
PDB path limitation.
