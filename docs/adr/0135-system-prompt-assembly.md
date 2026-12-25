# ADR-0135: Pure append system prompt assembly

- **Status:** Accepted
- **Date:** 2026-12-25

## Context

The runtime needs a deterministic system prompt from prepared session values.
The semantic text and its named segments must agree byte for byte, and a
session must explicitly opt in to environment context.

## Decision

Use a pure assembler in runtime core. Parse the camel-case record without
treating null members as overrides. Working directory, repository root, and
platform data are separate caller inputs, not values discovered by the
assembler or fixed for the life of a session.

Render append sections in order and trim the complete prompt with the shared
prompt whitespace set. Trim runtime instructions before adding their section
separator. A segment's separator follows its content. Apply the
same trim to the segment boundaries so concatenating the segments exactly
reconstructs the semantic text. The append result uses the same text for
the wire message.

Render version and model identity, including the escaped model display copy.
For now the opt-in environment block is an empty marker: platform facts and
the accompanying prose are unimplemented. Leave other deferred prompt text
and non-append modes to their owners.
The empty opt-in block is intentional; rendering its defined facts is deferred.

## Alternatives Considered

Reading platform facts in the assembler would couple rendering to ambient state.
Trimming each segment independently would discard intentional internal spacing.
Adding all sections in this change would mix layout with independent prompt
contracts.

## Consequences

Callers supply discoveries before assembly. Raw request goldens pin the emitted
bytes, and an IL architecture check constrains the assembler and trim helper to
pure calls. No token ceiling is imposed by assembly.
