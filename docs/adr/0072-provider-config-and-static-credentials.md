# ADR-0072: Provider configuration and static credentials

- **Status:** Accepted
- **Date:** 2026-12-22

## Context

Sessions need an explicit provider endpoint and credentials. The transport
must not select a different provider or send a credential when the requested
provider or wire protocol is unavailable.

## Decision

- Define `ProviderConfig` under the session's `provider` option and generate
  the DTOs from the API schema. Runtime validation handles enum values,
  numeric bounds, transport combinations, and availability before a session
  is published. This does not register new session RPCs.
- Support OpenAI-compatible HTTP Completions and Anthropic HTTP Messages in
  the configuration layer. Default to OpenAI and use the standard vendor URL
  when the selected built-in type has no explicit `baseUrl`. Custom
  OpenAI-compatible hosts can omit credentials.
- Use the process's redaction filter. A session owns its credential
  registrations, including configured authentication headers, until its
  tasks and event delivery drain. Warnings name
  fields, not environment variables, and do not echo header values. Header
  diagnostics print only the header name and a redaction marker. The
  existing provider HTTP client applies the configured headers and credentials
  only to the configured origin.
- Validate configured headers and the selected static credential header before
  admitting a session, using the same rules as the transport. Header errors
  identify the field, not its value.
- A static bearer token supersedes the API key and makes `apiKeyCommand`
  irrelevant. Without a token, setting that command fails instead of falling
  back to a static key. Other unavailable mechanisms also fail without
  issuing a request.

## Conservative choices

- Trim trailing slashes from the URL path, leaving query and fragment text
  intact. Reject URL user information rather than permitting an implicit
  credential source. Reject scoped IPv6 addresses rather than silently dropping
  the interface scope.
- Resolve header collisions case-insensitively. Per-request extras replace
  configured extras, but the selected credential header wins over both.
- Treat whitespace-only static credential values as missing. A partial set of
  explicit limits suppresses the unknown-model warning; each supplied limit
  is still checked independently as a positive signed 64-bit integer.
- Do not register blank credential values for redaction, including values
  supplied through authentication headers.
- Reject enabled thread mode, slot affinity, and request caps until their
  behavior can be enforced. The schema can describe them before then.

## Decision update — 2026-12-22

- Reject fragments in `baseUrl`, including an empty fragment delimiter. Keep
  the query and trim only trailing path slashes. The existing user-information
  and scoped IPv6 errors still apply.
- Ignore configured headers that collide with the runtime-owned header set,
  including the credential header, and warn without printing values. Drop
  colliding per-request extras with a warning. See
  [ADR-0080](0080-provider-dispatch-and-attempts.md).

Decided in [#273](https://github.com/intergalactive/galaxy/issues/273).

## Consequences

Provider configuration does not consult the process environment or execute
commands. The static model data here supports warnings, not model selection
or request routing. The broader model catalog, session RPCs, dynamic
credentials and wire implementations can build on this configuration.
The coverage index links unit-only checks to their xUnit methods until
the corresponding session wire paths are available.
