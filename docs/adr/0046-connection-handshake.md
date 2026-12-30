# ADR-0046: Connection handshake and experimental admission

- **Status:** Accepted
- **Date:** 2026-12-19

## Context

The protocol separates connection state from launch configuration and
requires an experimental opt-in before a request
can have side effects. Features describe complete implementations, not merely
method names in the schema.

## Decision

- The schema declares `connect` as engine-handled because it publishes
  state on a connection. After validating the request, it records identity,
  advertised task kinds, purpose and opt-in as one immutable snapshot.
  Repeated handshakes cannot withdraw the opt-in. Feature selection and reply
  enqueue are serialized together per connection so even overlapping replies
  cannot shrink the feature list in wire order.
  The experimental `purpose` still requires an explicit opt-in on that
  particular request. The runtime advertises only `agent` and `shell`.
- Generated route entries carry parameter admission rules for annotated
  members, array items and tagged alternatives. Admission uses that metadata
  after token and access checks and before shutdown or dispatch. The first
  experimental field follows generated declaration order; a present `null`
  is checked against inline and inherited annotations. The authoring profile
  ([ADR-0041](0041-contract-schema-authoring-profile.md)) requires an explicit
  non-null `type` on every `anyOf` or `oneOf` branch enclosing an
  `x-stability` or `x-feature` annotation, including opaque branches and
  annotations inherited through `$ref`, `allOf`, or nested unions. The type
  can appear on the arm or its direct `#/$defs/…` target. References within
  parameter admission paths and union branches must be local JSON Pointers
  (`#/…`), not resource `$id` references. The union branch walk also rejects `$recursiveRef`,
  `$dynamicRef`, `$recursiveAnchor`, and `$dynamicAnchor`. Other assertions
  do not satisfy the type rule. Annotate the property instead if any
  enclosing arm lacks a non-null type. Admission skips these branches on `null`.
  When multiple non-null arms need discrimination, generation requires
  distinct string literals on the same required property with a nonempty
  name (or distinct scalar string literals); a shared constant is not a
  discriminator. Lint checks all applicable parameter subschemas and rejects
  annotations on any path the finite admission rules do not walk, such as a
  recursive edge, map value, tuple item, or conditional branch. An annotation
  reached through another, supported path does not make the unsupported use
  safe. Nested fields use dotted names. The direct in-process door does not
  require the opt-in.
- The engine computes complete and stable feature lists at registration.
  This build advertises `host` and `secrets` only after opt-in. The filter RPC validates
  the entire batch before handing it to the process-owned filter once.
- The response reuses the embedded bundle digest and build identity
  ([ADR-0044](0044-core-server-queries.md)). It reports the launch snapshot,
  excluding credential material, with a separate framing value from the live
  connection. The default log directory is derived without filesystem I/O.

## Alternatives considered

Using a hand-maintained table for experimental fields would let the gate
drift from the contract. Keeping filter registrations on the connection
would lose redaction when a client disconnected.

## Consequences and open points

- Accept ASCII dotted numeric versions with at least two components, optionally
  followed by prerelease and build suffixes. Treat other version strings,
  `clientInfo: null`, and null identity fields as absent. Reject other
  non-object identity values or non-string field values. SDKs continue to
  omit absent identity fields in the canonical request shape.
- The standalone wrapper does not yet compose a validated launch snapshot
  with a live framed engine. An embedding that has not supplied absolute
  launch paths cannot get a successful handshake; the runtime does not
  invent them. TCP/WebSocket token verification remains with the listener
  and existing token-admission seam, not this handshake handler.
- Policy sources stay empty; daemon configuration, client task execution,
  and MCP server-purpose effects belong to their owning slices.

## Update (2026-12-29)

When it chooses a union discriminator, generation sets aside every arm that
admits only `null`, not just an inline `type: "null"` arm. An arm is
null-only when its own assertions, or those reached through `$ref` chains,
`allOf`, or unions whose arms are all null-only, admit nothing but `null`.
Examples are `type: "null"`, `const: null`, `enum: [null]`, or a reference
chain to one of them, including through `x-raw-json` definitions. An arm
whose null-only status the generator cannot prove, for example through a
reference cycle, counts as non-null. An aliased null arm
then yields the same `NonNull` rule as the inline form, and an uncertain arm
still fails generation rather than weakening admission.

Admission-rule generation still expands every path that reaches an
`x-stability: experimental` or `x-feature` annotation, so emitted rules are
unchanged. It now caches, per schema node, whether any admission edge
(property, array item, `$ref`, `allOf`, `anyOf`, `oneOf`) reaches such an
annotation. Generation skips nodes that reach none. The cache is built once
per node with reverse-edge propagation, so it stays exact on cycles. A
shared annotation-free definition is therefore walked once, not once per
path. Previously, layered shared references took exponential time (#134).
The lint coverage and union walks already bound their work with visited
sets, so they need no change.
