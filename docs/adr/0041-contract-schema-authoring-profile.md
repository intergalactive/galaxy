# ADR-0041: Contract Schema Authoring Profile

- **Status:** Accepted
- **Date:** 2026-12-18
- **Decision:** [Issue #43](https://github.com/intergalactive/galaxy/issues/43)
- **Supersedes:** [ADR-0037](0037-conservative-string-literal-codegen.md)

## Context

Valid JSON Schema is broader than the set of schemas that the contract SDK
can express. The interim generator could infer different types from nearby
schema spellings or quietly substitute raw JSON. Authors need a common
contract between lint and code generation.

## Decision

Schema lint checks the three bundled documents and `remote.schema.json` when
present, including unreferenced definitions and RPC parameter and result
schemas. Remote RPC groups, including custom groups recognized by the
compatibility gate, are linted but not bundled. `remote.schema.json` may use
`x-protocol-version` or `protocolVersion` as integer document metadata. Bundle and SDK generation use
this same lint gate before writing output. Profile errors name the source file
and the authored JSON Pointer.
Draft syntax, protocol-specific lint and compatibility checks still apply.

| Construct | Authoring rule |
| --- | --- |
| Object | A schema that uses `properties`, `required` or `additionalProperties` declares `type: "object"`. Typed `additionalProperties` require a map-only object. A DTO with named fields can explicitly allow extra values with `additionalProperties: true` or an opaque extra-value schema. Required keys and keys named by `dependentRequired` must be generated properties or preserved as extension data, including on object references. |
| String literal | Use a string `const` or a singleton string `enum`. A declared type must be `"string"`. Do not combine a literal with a multi-value enum or intersect it with another shape or choice. |
| Enumeration | Use a string `enum` with at least two distinct values, or `type: "string"` with `x-extensible-enum` to list known values without restricting the wire to them. |
| Discriminated union | Use `oneOf` over references to object definitions. Each branch has exactly one required nonempty string literal discriminator, declared in its own properties or inherited from one `allOf` part. Tags must be unique. Session-event dispatch uses `type`; decisions and results use `kind`. A union cannot add a separate set of enclosing property constraints; declare `dependentRequired` on the applicable variants, not on a union alias. |
| Composition | Use a definition with a single shared base `$ref` and its own object properties. Write the own properties on the definition or in a separate `allOf` part. Do not redeclare a base property. If a composition uses typed `additionalProperties`, it may have only one restricting `additionalProperties` declaration. Put the complete value schema there; explicit `true` elsewhere does not restrict it. |
| Nullable | Use a primitive type paired with `"null"` in `type`, or `anyOf: [{"$ref": "…"}, {"type": "null"}]` for a reference. Do not narrow a nullable reference choice with outer assertions. Nullable RPC parameters remain unsupported; nullable members and results are supported. |
| Constraints | Value constraints such as `minimum`, `pattern`, `maxLength`, `format` and `minItems` do not select generated types. The generator does not validate instances. |
| Reference | Use `#/definitions/<Name>` or `#/$defs/<Name>` in the same document. Prefix the reference with `<file>` to reach a top-level definition in another bundled document. Every reference must resolve, including inside opaque members. |
| Opaque member | Use `"x-raw-json": true` for a member or definition with an otherwise unsupported schema. This includes `if`/`then`/`else`, `not`, `dependentSchemas`, `patternProperties`, `unevaluatedProperties`, arbitrary compositions and untyped values. |

G#/.NET is the only generator target today. Opaque members and the values in
opaque definition wrappers use `JsonElement`, independent of their inner
schema. Generated event validators also stop at the opaque boundary; the
schema bundle retains inner constraints for schema validation. Protocol lint
still checks assertions inside opaque schemas. Dynamic references and anchors
remain disallowed in union arms ([ADR-0046](0046-connection-handshake.md)).
Opacity does not erase a protocol discriminator literal. For example, the JSON-RPC request ID
remains string, number or null on the wire,
but is explicitly opaque to the generator. The validation-only event writer
definition is opaque because its `propertyNames` constraint uses `not`.
Its canonical writer constraints do not change.
The lifecycle `contextTier` fields retain their legacy `JsonElement` API.
An explicit event check preserves their closed nullable enum on read and
write without walking the opaque schema.

For closed payload unions, `x-discriminator: "type"` selects a required
`type` literal instead of `kind`. The generated union rejects unrecognized
tags rather than returning an unknown variant. To forbid a combination of
members, declare `not: { "required": [...] }` on the object variant, naming
two or more of its own properties. The closed union reader and event
validator reject combinations where all of those properties are present.
See [ADR-0087](0087-conversation-event-projection.md).

### 2026-12-20 amendment: reference scope

[Issue #76](https://github.com/intergalactive/galaxy/issues/76) defines the
only accepted reference forms. The cross-document filename must be exactly
`api.schema.json`, `session-events.schema.json`, or
`lifecycle-diagnostics.schema.json`, with no path, scheme, or query. These
refer to the documents `runtime.getSchema` serves as `api`, `sessionEvents`,
and `lifecycleDiagnostics` in the bundle. `remote.schema.json` is
self-contained: it uses only same-document references and is not a target
for bundle references.

Fragment percent escapes must decode to valid UTF-8 before
[JSON Pointer](https://www.rfc-editor.org/rfc/rfc6901#section-6) unescaping
(`~1` and `~0`). Encode a literal percent sign as `%25`.

When the conformance peer loads a schema directory, it prefers `bundle.json`.
If there is no bundle, it loads `api.schema.json` and registers
`session-events.schema.json` and `lifecycle-diagnostics.schema.json` when present.

Lint reports the file and JSON Pointer for unresolved references, other
reference forms (including `#/$defs/...`, named fragments, and nested
pointers), and any `$id`, `$anchor`, `$recursiveRef`, or `$recursiveAnchor`.
A definition name cannot appear in more than one bundled document. Lint
checks both the `definitions` and `$defs` maps. Generated references use
the type from the defining document. `x-raw-json` changes typing, not
reference resolution.
The compatibility gate follows references across the bundle in both
revisions. Definitions inherit the strictest use-site stability, including
RPC parameters and results. Persisted event uses also prevent a waiver.
Shared integer types retain the exact integer binding used by event
validation, including integral JSON numbers written as decimals or exponents.
Equal `minimum` and `maximum` bounds on a numeric event field require that
exact JSON number. A top-level event payload array can use `x-public-items`
to name a separate item definition for public record validation. Compatibility
checks compare the effective public items, so a change cannot narrow public
acceptance merely by removing or replacing the override. An event may use
`if`/`then`/`else` to check a reserved root version member against one exact
integer and apply a legacy item schema when that member is absent. Otherwise
its normal `items` definition governs durable validation.
Declare the shared event envelope's `ephemeral` and the money members
`costUsd` and `maxSessionCostUsd` inline so their generated types cannot
be replaced by wrappers. Peer references also cannot stand in for an
inline string literal or a member-specific numeric representation.

Schema retrieval preserves the authored `$ref` strings. This rule does not
change how `contractDigest` is computed.

Declare event members and explicit extension data on `SessionEventEnvelope` or
the variants, not only at the document root. Lint rejects root members whose
types, fields, or requiredness are not represented in every applicable
generated event. The shared `data` marker belongs on `SessionEventEnvelope`;
declare payload constraints on the variants themselves.
Event `dependentRequired` may reference extension keys only if every
applicable projection preserves them. This applies to dispatch variants and
to the shared envelope used by legacy payload maps. Private event bookkeeping
is never preserved as envelope extension data; nested payloads do not apply
that filter.

Two cases deliberately fail closed. Lint does not infer a narrower event set
from an `if`/`then` tag guard; declare the dependency key on every applicable
projection or put the dependency on the intended variant. For a legacy
envelope, declare dependency keys explicitly even if the converter supplies
them by default (for example, `parentId`).

Every event dispatch branch must use `SessionEventEnvelope` as its single
`allOf` base reference. The envelope must declare and require `type` and
`data`. Lint and generation use the composed object's effective required set:
the envelope's required fields plus the branch's own requirements. Merely
listing a field as required does not define its wire type; each required field
must have an inherited or own declaration.
Variants cannot make an optional shared field required by listing it in
`required`; the shared DTO would still write that field as optional.

Branches add their own fields. Only the `type` discriminator, variant-specific
`data`, and boolean `ephemeral` pins may refine inherited properties.
Lint checks other redeclarations against the shared field's resolved generated
representation and requiredness before rejecting them at the variant property.
An explicitly open variant owns its extension
data even if the shared envelope is also open. Variants with their own
envelope fields or extension data use their record constructor rather than
a payload-only event builder. Runtime unknown tags still
preserve the original payload, and explicitly open DTOs can still
preserve unrecognized keys as extension data. An omitted `additionalProperties`
does not opt a named DTO into extension data, and the event writer does not
export private envelope bookkeeping keys. Neither preservation mode is an inference fallback
for an authored member. Optional nullable primitive members have a typed
presence wrapper, so a missing member and an explicit `null` remain distinct.

### 2026-12-30 update: aliases and referenced ephemeral events

[Issue #208](https://github.com/intergalactive/galaxy/issues/208) covers two
follow-ups to the reference scope above:

- **Local aliases.** A use site keeps the directly authored cross-document
  type. If the use is a same-document alias, generation follows the alias,
  including its nullable `anyOf` arm, to the first cross-document reference.
  For example, an RPC result `#/definitions/MaybeEvent` that wraps the shared
  `SessionEvent` produces `SessionEvent?`. It does not rebuild the event union
  in the RPC context.
- **Referenced ephemeral events.** A dispatch variant referenced from
  `SessionEvent` follows the same persistence rule as an inline arm. If the
  referenced record pins `ephemeral: true`, its payload, including foreign
  definitions, is not a persisted use. If the record is durable, it is a
  persisted use. A change that switches the record between durable and
  ephemeral is checked against both revisions, so it cannot be waived. The
  record's own `stability` or `visibility` marker also sets the stability of
  its declaration, as it does for an inline arm. This applies only to records
  that are arms of a referenced `SessionEvent` union. On other definitions these
  markers remain annotations. A stable use that reaches the record still makes
  it stable.

### 2026-12-30 update: ephemeral arms used from durable data

[Issue #728](https://github.com/intergalactive/galaxy/issues/728) found that the
persistence rule above was applied per arm, not per use. Persistence follows the
use site. An arm pinned `ephemeral: true` is skipped only where the
`SessionEvent` union is itself the persisted root. If persisted data reaches the
union through a reference, every arm counts as persisted at that use, including
pinned arms. For example, a durable record's `data` may hold an array whose
`items` is `#/definitions/SessionEvent`. A breaking change to a pinned arm's
payload, including foreign definitions, then blocks and cannot be waived with
`schema-break-ok`. This rule applies to inline arms and to referenced records.
A pinned arm that no persisted data reaches remains waivable.

## Alternatives considered

- **Infer types from arbitrary schemas:** An evaluator for all JSON Schema
  interactions is beyond code generation, and inference can silently lose
  fields or choose a conflicting discriminator.
- **Keep the interim fallback:** Authors cannot tell whether a declaration
  intentionally exposes untyped JSON or was unsupported. Requiring annotation
  makes that SDK choice visible in code review.

## Consequences

An unannotated, out-of-profile construct blocks lint, bundle generation and SDK
generation. Authors can restructure it or make the wire member explicitly
opaque. The [compatibility gate](0011-schema-compat-and-golden-gates.md) still
compares its constraints; the annotation alone does not affect wire validity.
Extend the profile and generator together if another typed form is needed.

The P01.10 dispatch moved the same common envelope assertions into its arms.
The compatibility gate accepts that refactor only when each arm keeps the
same effective constraints and no other reference can observe the moved
constraints on a standalone arm. It still rejects unproved composition edits.
