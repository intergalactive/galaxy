# ADR-0037: Conservative String Literal Codegen

- **Status:** Superseded by [ADR-0041](0041-contract-schema-authoring-profile.md)
- **Date:** 2026-12-17

## Context

Galaxy's contract documents use JSON Schema draft 2019-09. Until the authoring
profile is settled (#43), code generation must distinguish a proved string
literal from a valid schema that it cannot safely narrow.

## Decision

Do not add schema lint rules. The following emitter rules remain in source
for slices that enable the relevant forms; the active profile below is
narrower. Generate a string type or default from a literal only when
scoped references and unconditional `allOf` agree on one string
`const` or singleton `enum`. Allow `"string"` or a valid type array containing
`"string"`: the literal excludes any other type, including null. Allow
annotations that do not change the value. Treat other value constraints
and sibling `$ref` / `$recursiveRef` as unsupported rather than guessing
what they permit. Contradictory literals and unsupported candidates keep
raw JSON storage and get no typed default.

Infer `kind` dispatch only for one object `oneOf` group. Every arm must
require `kind` (directly or through its enclosing intersection) and resolve
all unconditional declarations of `kind` to a distinct, nonempty supported
string literal. An explicit nullable wrapper may project its non-null
value as before; a null arm is not part of a dispatch table. A
constraining `patternProperties` rule that may match `kind`, or a
constraining `additionalProperties` rule at a schema site that does not
name `kind`, prevents dispatch. A named field at another site does not
exempt it from that rule. Allow-all rules (`true`, empty schemas, and
schemas containing only annotations or inactive conditionals) do not
restrict the tag. After profile validation, unproved choices use the
existing DTO or raw JSON representation instead of failing generation.

Contract generation uses a closed, document-wide allowlist. SG028 names
the unsupported keyword and its authored pointer. Production currently
uses the three draft 2019-09 schema documents: titles and descriptions,
`definitions`, `type`, `properties`, `required`, `minLength`, and `format`
(`uuid`, `date-time`). The API's four RPC groups are empty. Production has
no references, unions, intersections, or representation overrides. Its type arrays
are `["string","null"]` and `["string","number","null"]`.

The [compatibility gate](0011-schema-compat-and-golden-gates.md) also uses
three schema annotations with no effect on generated types or serialized
wire keys: boolean `deprecated`, `x-deprecated-since` in `yyyy-MM-dd` form,
and nonblank `x-replaced-by`. They do not enable new schema compositions.

The generator accepts production's schema keywords, not the broader set
that the emitters know how to consume. A schema using `properties` or
`required` must itself declare object as its sole non-null type; an
untyped properties schema admits scalars and cannot safely become a DTO.
As a narrow exception, the
[named event writer schema](0014-event-envelope-persistence-and-stability.md)
can use `pattern` on `id`, `timestamp`, and `parentId`. The writer definition
can also use `propertyNames` with `not` over a string `enum` to reserve
top-level names. The full assertion shape of the writer and its properties
must match the canonical schema; the general allowlist cannot add or relax
constraints there. Valid annotations and order-independent rearrangements
do not affect that comparison. These constraints do not define a second DTO.
Other object keywords (including `additionalProperties`), `$ref` and its
variants, `allOf`/`anyOf`/`oneOf`, and representation overrides are not in
the RPC allowlist. [ADR-0017](0017-event-union-record-checks-and-lifecycle-events.md)
extends the interim profile only inside named session event definitions for
the validator-supported event forms, including reference-based unions and
typed map values. Reject unsupported composition before emission: for example,
`number` intersected with `integer` cannot safely use the floating-point
representation of the authored `number` type.
No RPC scope supports explicitly nullable `params`.
Proxies and handlers expose non-null parameter types, and session proxies
must bind `sessionId` into an object. Nullable members and nullable results
are not subject to that restriction.
An authored `sessionId` property must declare a type; an untyped property
must not be treated as a string during generation.

SG025 retains the specific diagnostic for applicable `if`/`then`/`else`;
standalone `if` and orphan `then` or `else` are now excluded by SG028. SG026
still identifies invalid fragments and forbidden embedded `$id`, `$anchor`,
and `$dynamicAnchor`. Reference targets must be indexed object or boolean
schema positions, not metadata or container objects; SG028 rejects any
reference form not explicitly enabled. These
checks cover unreferenced definitions and recognize known subschema
locations inside unsupported forms so diagnostics identify the underlying
problem.

SG027 rejects object-only applicators (including `properties`, closure,
required, and dependency keywords) on a schema whose effective declared
type excludes objects. The diagnostic points to the object keyword.
The type check includes type arrays and same-document references, intersects
conjuncts such as `allOf`, and unions the possible types of alternatives.
Object shape collection and DTO/map selection check the allowed types first:
a non-object alternative cannot contribute object members. The profile does
not attempt to validate instances or prove arbitrary schema equivalences.

Syntax validation and lint are unchanged. Rejection avoids silent data
loss; the broader authoring profile is tracked by #43.

Each slice that introduces a schema form outside the allowlist must widen
the allowlist explicitly in that slice. Add positive coverage for the
authored shape and generated wire behavior, and negative coverage for nearby
unsupported combinations. Do not remove an existing generator path solely
because the interim profile gates it off.

When event choices are enabled, the explicit session-event container still
diagnoses ambiguous, unsupported, or conflicting tags at the authored
branch. This does not change how a generated decoder handles an unknown
tag received at runtime.

## Alternatives Considered

A general schema evaluator is broader than code generation. Field-level
projection and raw-object fallback did not reliably preserve conditional
fields across all paths. Reject at generation, not lint, while the
authoring profile is unresolved.

## Consequences

Some valid JSON Schemas are rejected before emission; others remain raw
instead of getting a typed default. Tagged
branches that need a typed case must spell their tag in a form the generator
can prove. Existing wire compatibility and lint rules are unchanged.
