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

For a `kind` union, look for a branch-local string singleton before treating
the choice as tagged. A plain `kind` field does not make an ordinary choice
tagged. For a tagged union, intersect all unconditional declarations of the
tag field, including those on enclosing references and composition members.
Fail generation at the authored branch if it has no single supported tag.
This does not change how a generated decoder handles an unknown tag received
at runtime.

## Alternatives Considered

A general schema evaluator is broader than code generation. Rejecting valid
schema constructs at lint time would change the authoring policy before #43
is resolved.

## Consequences

Some valid schemas remain raw instead of getting a typed default. Tagged
branches that need a typed case must spell their tag in a form the generator
can prove. Existing wire compatibility and lint rules are unchanged.
