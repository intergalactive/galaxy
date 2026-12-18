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
`const` or singleton `enum`. Allow compatible string types, including nullable
string types narrowed by the literal, and annotations that do not change the
value. Treat other value constraints as unsupported rather than guessing what
they permit. Contradictory literals and unsupported candidates keep raw JSON
storage and get no typed default.

For a tagged union, intersect all unconditional declarations of the tag
field, not just the last declaration. Fail generation at the authored branch
if it has no single supported tag. This does not change how a generated
decoder handles an unknown tag received at runtime.

## Alternatives Considered

A general schema evaluator is broader than code generation. Rejecting valid
schema constructs at lint time would change the authoring policy before #43
is resolved.

## Consequences

Some valid schemas remain raw instead of getting a typed default. Tagged
branches that need a typed case must spell their tag in a form the generator
can prove. Existing wire compatibility and lint rules are unchanged.
