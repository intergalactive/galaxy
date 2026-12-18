# ADR-0037: Conservative String Literal Codegen

- **Status:** Accepted
- **Date:** 2026-12-17

## Context

Galaxy's contract documents use JSON Schema draft 2019-09. Until the authoring
profile is settled (#43), code generation must distinguish a proved string
literal from a valid schema that it cannot safely narrow.

## Decision

Do not add schema lint rules. Generate a string type or default from a literal
only when scoped references and unconditional `allOf` agree on one string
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
no references, compositions, or representation overrides. Its type arrays
are `["string","null"]` and `["string","number","null"]`.

The allowlist also supports these fixture-backed forms for ordinary RPC
and event shapes:

| Form | Allowed placement or shape |
| --- | --- |
| Objects, maps, arrays | Object/boolean schemas in property maps, `additionalProperties`, and homogeneous `items`; use schema-valued `patternProperties` for extension data. Tuple `items` and `prefixItems` are excluded. |
| References | Same-document `$ref` only. Siblings are limited to title/description, schema definitions, `x-stability`, and a string `const` or singleton string `enum`. Put object applicators on a separate schema instead. `$dynamicRef` and `$recursiveRef` are excluded, even when their fragments exist. |
| Composition | Nonempty `allOf`, `anyOf`, or `oneOf` of schemas for object intersections and typed or raw choices. No `items` on a composing schema or on an `allOf` value path (including through aliases). An independent array property or choice arm can declare its own items. |
| Field constraints and metadata | JSON type names and type arrays, length bounds, string/null `const` and `enum`, descriptions/titles, examples, deprecation, `x-secret`, experimental `x-stability`, string extensible enums, and callback schemas. Instance annotations such as `examples` are not scanned as schemas. |
| Numeric representations | Direct decimal (`x-type` or `x-money`) and integer (`uint64` or `int64` as supported by the allowlist) annotations, including nullable declared types. They are excluded from composition value paths, including through aliases. An independently declared property may still use them. |

SG025 retains the specific diagnostic for applicable `if`/`then`/`else`;
standalone `if` and orphan `then` or `else` are now excluded by SG028. SG026
still identifies invalid fragments and forbidden embedded `$id`, `$anchor`,
and `$dynamicAnchor`. Reference targets must be indexed object or boolean
schema positions, not metadata or container objects. These checks cover
unreferenced definitions and recognize known subschema locations even inside
unsupported forms so diagnostics identify the underlying problem.

SG027 rejects object-only applicators (including `properties`, closure,
required, and dependency keywords) on a schema whose effective declared
type excludes objects. The diagnostic points to the object keyword.
The type check includes type arrays and same-document references, intersects
conjuncts such as `allOf`, and unions the possible types of alternatives.
Object shape collection and DTO/map selection check the allowed types first:
a non-object alternative cannot contribute object members. The profile does
not attempt to validate instances or prove arbitrary schema equivalences.

Syntax validation and lint are unchanged. Rejection avoids silent data
loss; widening the generation profile is deferred to #43.

Each slice that introduces a schema form outside the allowlist must widen
the allowlist explicitly in that slice. Add positive coverage for the
authored shape and generated wire behavior, and negative coverage for nearby
unsupported combinations. Do not remove an existing generator path solely
because the interim profile gates it off.

The explicit session-event container still diagnoses ambiguous, unsupported,
or conflicting tags at the authored branch. This does not change how a
generated decoder handles an unknown tag received at runtime.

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
