# ADR-0024: Content-Length and NDJSON Framing

- **Status:** Accepted
- **Date:** 2026-12-17

## Context

The runtime and SDK use the same byte-stream framing. The SDK needs a
`netstandard2.0` asset without a runtime or engine dependency. Both framings
must preserve the JSON-RPC classification and ordered writer in
[ADR-0022](0022-protocol-classifier-outbound-writer-and-limits.md).

## Decision

- `Galaxy.Framing` is the shared Tier-1 leaf with no engine dependency. Both
  `Galaxy.Base` and `Galaxy.Sdk` (P02.18) reference it. It keeps the
  `Galaxy.Base.Protocol` namespace and builds for `net11.0`, `net10.0`,
  `net8.0`, and `netstandard2.0`. `Galaxy.Base` type-forwards `IFrameEncoder`
  and `Limits` to preserve their original assembly identity. The shared
  suite tests the native `net11.0` asset and loads the compiled `net8.0`
  and `netstandard2.0` assets into .NET 10 and .NET 11 test hosts,
  respectively; this does not execute the .NET 8 runtime. CI retains a
  separate test report for each host target.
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
  writer as the atomically sealed final frame, and closes after flush or
  five seconds on the injected clock. Clean EOF instead allows admitted
  handlers and their queued replies to drain within the request drain
  deadline before transport close.
- Each in-flight handler holds a lease for 4 KiB plus its wire frame length
  (NDJSON counts line bytes before the terminator). Content-Length reserves
  before allocating a body buffer, and releases on rejection or handler
  settlement. When the 256 MiB budget is exhausted, a bounded incremental
  UTF-8/JSON scan drains the body without materializing its subtrees. It
  returns a budget error with the intact request ID, drops notifications
  without replying, and leaves the connection open. For rejected bodies,
  the scan limits nesting to 1,000 and ID capture to 32 KiB: an ID beyond
  that buffer is not echoed or replaced with a different ID.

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
