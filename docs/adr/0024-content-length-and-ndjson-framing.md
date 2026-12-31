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
- Only requests are charged to the 256 MiB per-connection retained-bytes
  budget. An admitted request costs 4 KiB plus its wire length; NDJSON counts
  line bytes before the terminator. The codec hands off exact-length storage,
  not spare capacity from its staging buffer. Disposing a request's dispatch
  lease returns the charge independently of the output queue.
- The reader scans one frame at a time and may tentatively buffer its bytes
  within the decoder's frame or line bound. Retention means keeping a body
  after classification; tentative bytes are either handed off or released
  at classification. When the prefix identifies a request that cannot fit
  or a reply whose ID cannot match, the reader drops its tentative prefix
  and stops collecting body bytes. An `id` without a `method` is not enough
  to distinguish a reply from an `id`-first request; the reply path also
  needs a `result` or `error` field. The bounded scan always finishes
  validation, even in discard mode. Invalid UTF-8 takes precedence over JSON
  errors, and a completed JSON token that exceeds a limit takes precedence
  over later JSON syntax errors. The scanner measures IDs by wire offsets,
  independently of the compact representation it passes to the JSON reader.
- A refused request releases its tentative body before writing `-32603`
  with only its bounded raw ID. Refusal does not close the connection. The
  reader queues refusals and other recoverable errors in writer order without
  waiting for any flush. Only terminal paths (fatal errors and clean EOF)
  wait for the writer within their existing drain deadlines.
- A validated reply is handed off only if its one-time pending-ID claim
  succeeds; otherwise it is dropped. Replies and notifications have no
  separate size budget beyond decoder and protocol limits. Cancellation
  bypasses the serial worker for ordinary notifications, so it is not blocked
  by either held notification handlers or an exhausted request budget.

## Alternatives considered

- Separate SDK codecs: rejected because the implementations could diverge.
- Retain unread frames in the pipe: rejected because the pipe can pause its
  producer before the full frame arrives.
- A separate control pool: rejected because it can deny a valid large reply
  and let held messages starve cancellation.
- Replay storage for the unread prefix: rejected because bounded staging for
  the current frame already lets the reader release pipe segments without
  adding a second storage mechanism.
- Require a fixed envelope field order: rejected because peers may legally
  put `result` or `params` before `id` and `method`.

## Consequences

- `Galaxy.Base` references `Galaxy.Base.Strings` so the framing layer can format
  the catalog's S02-008 and S02-021 messages. Bases may depend on other bases
  ([ADR-0005](0005-layering-exposure-and-seam-registry.md)); `Galaxy.Base.Strings`
  keeps zero references, and ADR-0001's tier rule is amended accordingly. The
  JSON-RPC 2.0 standard `-32700` text `Parse error` is allowlisted for
  `Galaxy.Base` because it overlaps an ACP catalog label.
- The native publish entry points (`galaxy-runtime`, `Galaxy.Cli`, and
  `IdentityProbe`) opt in to selecting `net11.0` throughout their RID-specific
  restore graphs. NuGet records RIDs at project scope, so leaving the portable
  frameworks in these graphs requests their runtime packs too. RID-less restores
  and ordinary library and SDK restores still target all declared frameworks;
  build-time references and identity propagation are unchanged.

The [language-neutral framing vectors](../../conformance/vectors/framing/README.md)
can also be run by SDK suites. Launch and dynamically added listeners can
choose a codec with the same selector without adding policy to either codec.
The portable packages do not depend on the runtime or its scheduler.

A late classification can use tentative memory up to one frame in addition
to the retained request budget. Early discard avoids that cost for favorable
field orders without changing what the reader accepts. When an ID is known
not to match a pending callback, a nonempty `error` string or nonzero `error`
number can trigger discard before the token ends. The reader still validates
the rest of the frame and reports protocol errors. Work downstream of the
reader owns any handed-off replies and notifications. A slow notification
handler can grow its serial queue; neither that queue nor an outstanding
callback reply consumes the request budget or prevents dispatch of cancellation.
Refusals can accumulate in the outbound queue behind a stalled writer, but
only their error envelopes are queued, not the refused request bodies.

## Amendment — 2026-12-19 ([#93](https://github.com/intergalactive/galaxy/issues/93))

The interim scan-only handling for oversized Content-Length bodies is
withdrawn. At the end of the header block, the runtime faults on a declared
body length greater than 256 MiB, before reading any body bytes. The exact
limit is allowed. Earlier frames are dispatched; the runtime writes one
`-32700` with `id: null`, waits up to five seconds for flush and closes.
The retained-request budget and the NDJSON line limit are unchanged.
SDK writes over the body cap fail only the associated call or answer locally.
The SDK does not apply the runtime's Content-Length body cap to reads.

## Amendment — 2026-12-19 ([#86](https://github.com/intergalactive/galaxy/issues/86))

Replies echo the received ID token byte for byte, including number spelling
and existing escapes. NDJSON alone replaces raw U+2028 and U+2029 with their
JSON escapes. The 4,096-byte ID limit applies to inbound tokens, not replies.
Duplicate Content-Length or Content-Type headers still fault, regardless of
case or value; other headers may repeat. EOF within a frame still faults,
except for a whitespace-only NDJSON tail, which closes cleanly.
