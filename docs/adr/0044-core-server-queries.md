# ADR-0044: Core server queries

- **Status:** Accepted
- **Date:** 2026-12-19

## Context

The protocol (§§5.2, 5.5 and 7) specifies three stable server queries.
Schema retrieval must return the exact JSON bytes used for each digest,
and must not expose the separate remote contract.

## Decision

- The production route table declares `ping` and `runtime.getSchema` as
  native handlers and `status.get` as engine-handled. All three use existing
  admission and reply ordering. Custom route tables keep their own bindings.
- `ping` uses the engine's UTC clock and the generated protocol version.
  `status.get` uses the embedded build's version and the same protocol version;
  it does not start or inspect a session.
- At engine construction, read the embedded bundle and compute its digest
  once. Keep that value available for a future `connect` reply. Other document
  digests come from the build that embedded them. Restrict wire selectors to
  the four schema names specified by the protocol, not the resource reader's
  aliases. Preserve the raw schema JSON through both result serialization and
  the ordered JSON-RPC response writer.

## Alternatives considered

Re-serializing documents can change the bytes a client hashes. Returning a
JSON string instead would preserve content but change the wire contract.

## Consequences

Changing the embedded bytes changes the digest, and fetching the bundle
does not hash it again. The generated `core` feature remains incomplete
until its other required methods are available. No handshake or executable
flag is introduced here. The framed engine handles these requests; wiring
the standalone listener into that engine remains separate. The build
identity is already supplied by the build, so no fallback or spec
assumption is needed.
