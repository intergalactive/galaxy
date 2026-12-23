# ADR-0100: Tool results and the permission gate

- **Status:** Accepted
- **Date:** 2026-12-22

## Context

[ADR-0092](0092-tool-vocabulary-and-component-boundaries.md) puts tool
coordination in the runtime tools leaf. The leaf needs to distinguish what the
model sees from execution facts, and to gate effects without coupling them to
session RPCs or a permission-policy implementation.

## Decision

- Normalize backend strings and objects into one result. A bare string is a
  success. An omitted kind is inferred from the truthiness of `error`. An
  explicitly unknown or malformed kind is a failure, even without an error
  ([intergalactive/galaxy#346](https://github.com/intergalactive/galaxy/issues/346)).
  Preserve escaped UTF-16 code units in backend text without using them to
  decode the result kind.
  Display text defaults to the model text when the backend omits the session log.
- Put elapsed time, the effective call, committed edits, and usage in an
  execution envelope. Only a trusted backend supplies committed edits; arbitrary
  result JSON cannot assert that a write occurred. Precomputed and denied
  results have zero duration. A phase with any rejection does not continue to
  another model call; other kinds don't halt the loop. Terminal tool policy and
  scheduling of sibling calls remain separate.
- Validate external names against the ASCII name rules. For built-in search,
  exact offered names win, then the alternate spelling is resolved only against
  built-in entries. Preserve the parsed schema and the original JSON tokens
  for retained metadata keys and values, including escaped lone surrogates.
  Strip runtime-managed deferral fields from client metadata at any depth,
  matching names case-insensitively. MCP name composition and collision
  resolution are separate.
- Construct a typed permission request per tool family and inject a gate into
  the invoker in-process. Without a gate the invoker denies the call with
  `S09-003` without dispatching the tool. The model gets the full message;
  the error and session log get only its first sentence without the period.
  A tool declaration is not approval.
  The `allow-all` fixture is compiled into the test assembly only; no
  `session.create` field or product assembly can select it.

## Alternatives considered

Putting execution facts into backend JSON would allow external results to
claim committed edits. Making the fixture a session option would expose a
permission bypass at the wire boundary. Neither is needed to test the seam.

## Consequences

Backends can supply deterministic execution facts without clocks or I/O in
planning. The real permission service, prompt routing, and backend scheduling
can be added independently.
