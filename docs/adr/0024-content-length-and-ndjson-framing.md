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
  and `Limits` to preserve their original assembly identity. Routing,
  reply settlement, and budget refusal policy are in `Galaxy.Base`, not
  the framing leaf. The default suite exercises both the `net11.0` and
  `netstandard2.0` assets on .NET 11. On hosts with .NET 8 or .NET 10
  installed, opt into `GalaxyTestFramingNet8` or `GalaxyTestFramingNet10`
  on the compatibility test project. The suite asserts the actual runtime
  version and the matching asset's target framework; no major roll-forward
  or matrix-wide runtime install is needed.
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
- Each in-flight handler or reply holds a lease for 4 KiB plus its wire frame
  length (NDJSON counts line bytes before the terminator). Content-Length reserves
  before allocating a body buffer and releases on rejection or handler
  settlement. One 256 MiB aggregate budget covers both paths. Connections
  that accept replies leave 16 MiB of headroom by default for reply-only
  admission (at most half the budget when configured smaller). Without
  response hooks, ordinary admission can use the full budget.
  Content-Length provisionally reserves before reading because `id` and
  `result` may come last. A frame staged using reply headroom cannot admit
  a request or notification. A refused, fully buffered request (including
  an NDJSON line without a handler lease) validates the full envelope and
  copies only its validated ID into the owned `-32603` reply. This avoids
  both the streamed scanner's limits and the JSON writer's string-value
  limit. Lone surrogates are repaired in the copied token, and NDJSON
  still escapes line separators. A matched result or error goes to
  dispatch; unmatched replies have no wire response.
  If the aggregate has no room, the owner can explicitly fail a pending
  call identified by the drained reply without claiming it through
  successful-reply matching.
- The reader may hand one serialized refusal to the ordered writer before
  continuing to read. A second refusal waits for the previous write and
  flush before allocating its reply. Writer failure or cancellation releases
  both the receipt and any provisional lease. Ordinary producers still only
  enqueue, and matched replies can be handled until the next blocked
  refusal. The reader can therefore apply backpressure on this stream when
  the peer stops draining output, using the existing transport stall
  deadline. The handler/reply budget and the fatal/EOF flush paths are
  unchanged. There is no separate byte threshold at which a validated
  refusal is dropped: outbound ownership in this slot is limited to one
  refusal body and its encoded frame, bounded by the existing
  decoder/admission limits and codec expansion.

The refusal envelope and NDJSON escaping can make a reply longer than
the triggering line. Echoing an ID near the line limit therefore does
not guarantee the reply fits the peer's line limit.

## Open contract question: refusals outside the scan window

The request budget rule (02 §4.2) requires a `-32603` refusal on the open
connection, with the original ID. The same section leaves Content-Length
bodies unbounded on the server path, and §4.4 accepts strings and integer
IDs without a length bound. The SDK's reader depth limit is specific to
that client, not the server. An arbitrary ID can appear before later
members that decide whether the message is a valid request. An exact reply
after validation requires retaining that ID or replaying the input. Exact
validation of arbitrary mixed JSON nesting also requires a stack growing
with depth.

The existing fallback remains imperfect: its 32 KiB ID capture and
1,000-level scanner can turn a valid over-budget request into `-32600`
or `-32700`. The overflow settlement hook likewise needs an identifiable
response; it cannot deliver arbitrary unbuffered result bodies. This
change does not introduce new wire limits or reinterpret those errors.
Resolve [issue 24](https://github.com/intergalactive/galaxy/issues/24) before
changing that fallback:

- Specify bounded wire IDs and server nesting, with one defined error
  and connection policy when those limits are exceeded.
- Or define an explicit refusal outcome when a server cannot verify the
  envelope or echo its ID, including how the peer settles any pending call.
- Or permit replayable storage, with explicit quotas and exhaustion
  semantics. That moves the resource problem and is not authorized here.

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
