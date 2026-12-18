# ADR-0024: Content-Length and NDJSON framing

- **Status:** Accepted
- **Date:** 2026-12-18

## Context

The runtime and SDK need the same byte-stream framing without an engine
dependency. Both framings use the envelope rules, writer and limits from
[ADR-0022](0022-protocol-classifier-outbound-writer-and-limits.md).

## Decision

- Put the selector, byte codecs, and limits in `Galaxy.Base.Protocol`. The
  `Galaxy.Base` assets for `netstandard2.0`, `net8.0`, and `net10.0` contain
  the portable framing surface. The `net11.0` asset also contains the runtime
  connection driver. The shared byte-codec suite runs against both the
  `net11.0` and actual `netstandard2.0` assemblies.
- Consume scanned prefixes from `PipeReader` so the producer can make
  progress even when a frame is larger than the pipe's pause threshold.
  Content-Length retains its CRLF scan state, caps the header block at 64 KiB,
  and returns a per-frame encoding. Its encoder defaults to JSON; when called
  with MessagePack it adds `Content-Type: application/msgpack`. The connection
  driver handles JSON; MessagePack payload decoding and negotiation remain
  separate.
  NDJSON scans for LF with a running length, accepts CRLF, and skips blank rows
  and one leading BOM. It always reports JSON. Its encoder removes insignificant
  whitespace, escapes U+2028 and U+2029, and emits one trailing LF.
- Framing faults permanently fault the byte decoder. Malformed JSON or UTF-8
  in an otherwise delimited body yields a recoverable parse error. Both
  framings treat excessive nesting and oversized wire ID tokens as fatal.
  A fatal result dispatches nothing from the offending body, seals the writer
  with one null-ID error after previously queued replies, and closes after
  a successful flush or at most five seconds on the injected clock. Earlier
  messages are handed to dispatch before this seal. After clean EOF, admitted
  handlers and their queued replies share one five-second drain deadline.
- The connection reserves 4 KiB plus wire length for each admitted request;
  NDJSON counts bytes before the line terminator. Callback replies and
  notifications, including cancellation, can still be dispatched while
  requests exhaust their budget. They use the same accounting in a separate
  1 MiB pool. If that pool cannot admit a callback reply, the connection can
  fail the matching pending callback without retaining the reply body.
  Disposing a dispatch lease returns its charge independently of the output
  queue. Before classification, the codec stages only frames that could fit
  in at least one pool. Larger frames use the bounded overflow scanner. Both
  paths validate UTF-8 and enforce protocol limits in the same order: invalid
  UTF-8 takes precedence over JSON errors; a completed JSON token that exceeds
  a limit takes precedence over later JSON syntax errors. The overflow scanner
  tracks the start and end of each token on the wire, independently of the
  compact representation it passes to the JSON reader. A refused request
  releases any staged body before writing `-32603` with only its bounded raw
  ID. Refusal does not close the connection. The writer owns at most one
  queued refusal from the reader through write and flush, so a peer can
  backpressure subsequent refusals.

### Open admission constraint

The current control pool is not a protocol limit. In particular,
it can deny valid callback payloads or let held notifications starve
cancellation. Replacing it with admission after classification requires a
replayable byte source or a change to the wire contract. A response may put
`result` before `id`, and a later field can invalidate the envelope. On a
non-seekable pipe, advancing to find those fields releases the earlier
bytes. Leaving them unconsumed can instead block the producer at the pipe's
pause threshold. Retaining them elsewhere makes classification possible,
but would also stage the prefix of a response that has not been claimed, or
of a request that may be refused. No replay storage or field-order restriction
is introduced here.

## Alternatives considered

- Separate SDK codecs: rejected because the implementations could diverge.
- Retain unread frames in the pipe: rejected because the pipe can pause its
  producer before the full frame arrives.
- Copy all incoming bodies before classifying them: rejected because the
  connection cannot enforce a staging bound on oversized frames.

## Consequences

The [language-neutral framing vectors](../../conformance/vectors/framing/README.md)
can also be run by SDK suites. Launch and dynamically added listeners can
choose a codec with the same selector without adding policy to either codec.
The portable packages do not depend on the runtime or its scheduler.

Two wire details need clarification: whether duplicate framing headers
should be tolerated (this decoder rejects duplicates of recognized headers),
and whether required NDJSON line-separator escaping overrides exact echo
when the input ID contains a *raw* U+2028 or U+2029 (this encoder preserves
the decoded ID and escapes the separator). An incomplete final frame,
including an NDJSON line without LF, is treated as a framing fault.
