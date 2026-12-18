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

Contract generation rejects any `if` with `then`, `else`, or both before
emitting code. SG025 reports the authored JSON pointer. The profile scans
every schema position across each consumed document, including the contents
of standalone `if` and orphan `then` or `else`, `prefixItems`, and
unreferenced definitions. Standalone and orphan keywords remain inert for
schema evaluation. The scan inspects unknown objects and arrays conservatively;
instance-data keywords such as `examples` do not participate.

SG026 restricts `$ref`, `$dynamicRef`, and `$recursiveRef` to same-document
JSON Pointer fragments that resolve to an object or boolean schema position.
Missing targets, metadata, and container objects are not schemas. The
profile rejects nested `$id`, `$anchor`, and `$dynamicAnchor` at their
authored pointers even when no reference reaches them.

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

The explicit session-event container still diagnoses ambiguous, unsupported,
or conflicting tags at the authored branch. This does not change how a
generated decoder handles an unknown tag received at runtime.

## Alternatives Considered

A general schema evaluator is broader than code generation. Field-level
projection and raw-object fallback did not reliably preserve conditional
fields across all paths. Reject at generation, not lint, while the
authoring profile is unresolved.

## Consequences

Some valid schemas remain raw instead of getting a typed default. Tagged
branches that need a typed case must spell their tag in a form the generator
can prove. Existing wire compatibility and lint rules are unchanged.
