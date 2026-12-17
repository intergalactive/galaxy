# ADR-0022: Shared JSON-RPC Classifier, Outbound Writer, and Limits

- **Status:** Accepted
- **Date:** 2026-12-17

## Context

All transports need identical JSON-RPC envelope rules. A slow peer must not
block producers, corrupt a partially written frame, or stall another
connection. The runtime and SDKs need to share these rules without depending
on the runtime core.

## Decision

- Keep the primitives in `Galaxy.Base.Protocol`. Decoders pass one UTF-8 body
  to `JsonRpcClassifier`. A streaming reader validates UTF-8, JSON syntax,
  and the envelope before allocating a document. The accepted message owns
  the document and its original UTF-8 backing buffer; dispatch disposes the
  message when finished. Unpaired surrogate escapes alone require a
  repaired copy for typed reads. The tree keeps property order, exact numeric
  text, and missing versus explicit null values. Only the dispatch view of
  `params` treats null as missing.
- Reject batch arrays and malformed envelopes with a null-id invalid request;
  syntax errors produce a null-id parse error. On each connection,
  `RuntimeRequestIds` allocates increasing positive IDs. Only a response with
  exactly one result or well-formed error can claim an ID, and only once.
  A stray response is `Unknown`, not a reply.
- A connection starts one `OutboundFrameWriter` in its owner's
  `OwnedTaskScope`. Producers transfer immutable bodies through `TryEnqueue`;
  the writer alone encodes, writes, and flushes once per batch of at most
  `Limits.MaxFramesPerWriteWake` frames. Completing the queue drains it;
  cancellation stops delivery. `IFrameEncoder` selects the framing and
  `IOutboundFrameSink` hands off complete frames to a host callback or stream.
- `StreamFrameSink` writes bounded chunks and resumes at the committed byte
  offset, with retry delays and inactivity deadlines on the injected
  `TimeProvider`. Completed chunks and positive partial writes refresh the
  deadline; zero-byte writes do not. A stalled write or flush
  stops only its writer and calls the connection owner's fatal callback.
  That owner is responsible for closing the transport. Cancellation of
  abandoned I/O is requested without waiting for the peer or its callbacks.
- `Limits` is the authoritative table for hosting and protocol constants.
  Readers will use its read poll interval; session-event backpressure and
  transport-specific framing are separate work.

## Alternatives Considered

- **Transport-specific classification:** Rejected to prevent JSON-RPC behavior
  from drifting between framings.
- **Producer writes behind a mutex or bounded channel:** Rejected because a
  slow peer would delay producers or force them to drop responses or requests.

## Consequences

The queue is unbounded in this slice. Later session-event handling can
degrade or pause event delivery without changing response/request ordering.
The host hand-off runs on the writer, never on a producer. The tests drive
timeouts and retries with a manual clock and exercise the shared primitives
without a runtime core or live socket.
