# ADR-0046: Connection handshake and experimental admission

- **Status:** Accepted
- **Date:** 2026-12-19

## Context

The protocol (§§5.1, 5.6, 6.1 and 9.1) separates connection state from
launch configuration and requires an experimental opt-in before a request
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
  top-level `type` for an `anyOf` or `oneOf` branch with `x-stability` or
  `x-feature`, including opaque branches. The type can appear on the arm or
  its direct `#/$defs/…` target. These branches cannot contain an embedded
  `$id` or use top-level negation, composition, or external references.
  Annotate the property instead when the branch needs those constructs.
  Admission skips a branch on `null` only if its explicit type excludes it.
  Nested fields use dotted names. The direct in-process door does not require
  the opt-in.
- The engine computes complete and stable feature lists at registration.
  This build advertises `secrets` only after opt-in. The filter RPC validates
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

- The specification does not define “look like versions”. Accept dotted
  numeric versions, optionally with prerelease/build suffixes. Ignore other
  version strings, but reject wrongly typed identity fields.
- The standalone wrapper does not yet compose a validated launch snapshot
  with a live framed engine. An embedding that has not supplied absolute
  launch paths cannot get a successful handshake; the runtime does not
  invent them. TCP/WebSocket token verification remains with the listener
  and existing token-admission seam, not this handshake handler.
- Policy sources stay empty; daemon configuration, client task execution,
  and MCP server-purpose effects belong to their owning slices.
