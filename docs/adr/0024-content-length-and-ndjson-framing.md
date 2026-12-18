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
  and returns a per-frame encoding. The connection driver in this slice
  handles JSON; MessagePack decoding and negotiation remain separate.
  NDJSON scans for LF with a running length, accepts CRLF, and skips blank rows
  and one leading BOM. It always reports JSON. Its encoder removes insignificant
  whitespace, escapes U+2028 and U+2029, and emits one trailing LF.
- Framing faults permanently fault the byte decoder. Malformed JSON or UTF-8
  in an otherwise delimited body yields a recoverable parse error. Both
  framings treat excessive nesting and oversized wire ID tokens as fatal.
  A fatal result dispatches nothing from the offending body, seals the writer
  with one null-ID error after previously queued replies, and closes after
  a successful flush or at most five seconds on the injected clock. Earlier
  messages are handed to dispatch before this seal. Clean EOF gives admitted
  handlers and their queued replies a separate drain deadline.
- The connection charges each admitted handler 4 KiB plus its wire frame
  length; NDJSON counts bytes before the line terminator. Disposing the
  dispatch lease returns the charge independently of the output queue.
  Content-Length can make a provisional admission decision from the header;
  NDJSON stages only while the line can fit and switches to bounded scanning
  on overflow. A budget decision does not bypass UTF-8, envelope or protocol
  limit validation. The overflow scanner shares the classifier's envelope
  rules, validates large scalars in chunks and keeps at most one bounded raw
  ID for a refusal. A valid refused request gets `-32603`; it does not close
  the connection. The writer owns at most one queued refusal from the reader
  through write and flush, so a peer can backpressure subsequent refusals.

## Alternatives considered

- Separate SDK codecs: rejected because the implementations could diverge.
- Retain unread frames in the pipe: rejected because the pipe can pause its
  producer before the full frame arrives.
- Copy an oversized request to classify it: rejected because the connection
  could allocate the refused body before enforcing the budget.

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
