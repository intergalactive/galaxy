# ADR-0024: Content-Length and NDJSON Framing

- **Status:** Accepted
- **Date:** 2026-12-17

## Context

The runtime and SDK use the same byte-stream framing. The SDK needs a
`netstandard2.0` asset without a runtime or engine dependency. Both framings
must preserve the JSON-RPC classification and ordered writer in
[ADR-0022](0022-protocol-classifier-outbound-writer-and-limits.md).

## Decision

- Put the codecs, selector, encoder contract, retained-byte leases, and
  authoritative limits in Tier-1 `Galaxy.Framing`; keep the
  `Galaxy.Base.Protocol` namespace. Build for `netstandard2.0`, `net8.0`,
  `net10.0` and `net11.0`. The shared codec suite runs against each asset,
  including the portable asset loaded by a .NET 11 test host.
- Both decoders consume scanned prefixes from `PipeReader`. They preserve
  delimiter state and running byte counts across reads, so fragmented input
  does not trigger rescans or stall a backpressured pipe. Content-Length uses
  CRLF, caps the header block at 64 KiB, and carries the frame's encoding;
  MessagePack decoding and negotiation remain separate. An incomplete frame
  at EOF is fatal.
- NDJSON reads LF or CRLF, ignores blank rows and one stream-leading BOM, and
  only uses JSON. The encoder removes insignificant whitespace, escapes
  U+2028 and U+2029, and emits one trailing LF. It preserves number lexemes and
  existing JSON escapes. Invalid JSON or UTF-8 in a delimited row is
  recoverable; crossing the line limit without a terminator is fatal.
- A fatal frame permanently faults the decoder. The connection hands earlier
  messages to dispatch, queues one null-ID parse error through the same
  writer, and closes after flush or five seconds on the injected clock.
  The transport owner supplies the close/abort callback.
- Each in-flight request holds a lease for 4 KiB plus its wire frame length
  (NDJSON counts line bytes before the terminator). The 256 MiB budget
  refuses excess requests without closing the connection. Dispatch owns the
  classified message and lease until the handler finishes, not until its
  response is written.

## Alternatives Considered

- Duplicate SDK codecs: rejected because the wire behavior could diverge.
- Retain unconsumed frames in the pipe: rejected because a frame can exceed
  the pipe's writer pause threshold. Copy only the needed prefix and carry
  parser state between reads instead.

## Consequences

The [language-neutral byte vectors](../../conformance/vectors/framing/README.md)
can be consumed by the P12 Python and TypeScript SDK suites. Runtime
transports share one classifier and writer regardless of framing; the SDK
can also use the byte codecs independently.
