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
restrict the tag. Payload projection and tag analysis use the same test:
`if` applies only when accompanied by `then` or `else`, and an orphan
`then` or `else` applies nothing. RPC shape and member-stability checks
also skip orphan branches; syntax validation remains separate.

An applicable conditional branch cannot provide or narrow a generated field
type. Keep fields declared or constrained by such a branch as `JsonElement`,
even when the unconditional declaration has the same type. Unaffected fields
retain their unconditional types. This also applies to schemas selected by
property dependencies. Unproved choices, including references
unresolved only by the inference scan, use the existing DTO or raw JSON
representation instead of failing generation.

The explicit session-event container still diagnoses ambiguous, unsupported,
or conflicting tags at the authored branch. This does not change how a
generated decoder handles an unknown tag received at runtime.

## Alternatives Considered

A general schema evaluator is broader than code generation. Rejecting valid
schema constructs at lint time would change the authoring policy before #43
is resolved.

## Consequences

Some valid schemas remain raw instead of getting a typed default. Tagged
branches that need a typed case must spell their tag in a form the generator
can prove. Existing wire compatibility and lint rules are unchanged.
