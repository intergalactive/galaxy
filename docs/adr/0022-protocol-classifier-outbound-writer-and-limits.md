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
  `params` treats null as missing. For wire echoes, write the original ID
  token with `JsonRpcMessage.WriteIdValue`; the typed `Id` may contain repaired
  surrogate escapes.
- Reject batch arrays and malformed envelopes with a null-id invalid request;
  syntax errors produce a null-id parse error. A nesting depth above 1,000 or a
  raw `id` value token above 4,096 bytes produces a distinct fatal limit result
  before dispatch or correlation. `FatalLimit.LimitName` is the wire value
  for `error.data.limit`: `nesting` or `id`. The transport sends null-ID `-32600`, flushes
  for up to 5 s, and closes; connection-close cleanup has a separate 5 s budget.
  The API schema defines `RequestId` for both directions; an incoming call uses a string or
  exact integer, while a response claims only a matching runtime-issued ID.
  `RuntimeRequestIds` allocates increasing positive IDs on each connection.
  Only a response with exactly one result or well-formed error can claim an ID,
  and only once. Numeric aliases such as `1`, `1.0`, and `1e0` are compared as
  exact integers; string IDs remain distinct. The claim uses the borrowed raw
  ID token before body materialization. A stray response is `Unknown`.
- A connection starts one `OutboundFrameWriter` in its owner's
  `OwnedTaskScope`. Producers transfer immutable bodies through `TryEnqueue`;
  the writer alone encodes, writes, and flushes once per batch of at most
  `Limits.MaxFramesPerWriteWake` frames. Completing the queue drains it;
  cancellation stops delivery. `IFrameEncoder` selects the framing and
  `IOutboundFrameSink` hands off complete frames to a host callback or stream.
- `StreamFrameSink` writes bounded chunks and resumes at the committed byte
  offset, with retry delays and inactivity deadlines on the injected
  `TimeProvider`, using the shared `BudgetDeadline` from
  [ADR-0015](0015-concurrency-patterns-p6-to-p10.md). Completion is judged at
  observation: exactly at the deadline is on time, and late completion cannot
  succeed just because a timer has not fired. Completed chunks and positive
  partial writes refresh the deadline and resume without a retry delay.
  A socket adapter uses `WouldBlock` or `TimedOut` only when no bytes were
  committed; these statuses wait 5 ms without refreshing the deadline.
  A `Stream` exception does not report a committed prefix, so it remains
  fatal. A completed zero-byte write is a transport error, not a retry. A stalled
  write or flush stops only its writer and calls the connection owner's fatal
  callback. That owner is responsible for closing the transport. Cancellation of
  abandoned I/O is requested without waiting for the peer or its callbacks.
- `Limits` is the authoritative table for hosting and protocol constants.
  The checked-in schema pins the current protocol version but does not encode
  most operational limits; retain the slice's pinned defaults in the table
  until the owning transport or host contract wires them up. Readers will
  use its read poll interval; session-event backpressure and
  transport-specific framing are separate work.

## Pending specification questions

- In-process outbound draining follows §10.7 (the writer drains queued frames),
  despite the conflicting §4.5 language. Reconciliation is pending in
  [intergalactive/galaxy#83](https://github.com/intergalactive/galaxy/issues/83).

## Amendment — 2026-12-19 ([#82](https://github.com/intergalactive/galaxy/issues/82))

After parsing and protocol-limit checks, any envelope with a `method` key and
a `result` key or a truthy `error` gets `-32600` with `id: null`, regardless of
the types or presence of the ID and method values. It is not dispatched,
correlated or charged to the retained-bytes budget. Pending calls and the
connection stay open. A falsy error (`null`, `false`, zero or the empty string)
does not make a method envelope mixed.

## Alternatives Considered

- **Transport-specific classification:** Rejected to prevent JSON-RPC behavior
  from drifting between framings.
- **Producer writes behind a mutex or bounded channel:** Rejected because a
  slow peer would delay producers or force them to drop responses or requests.

## Consequences

The queue is unbounded in this slice. Later session-event handling can
degrade or pause event delivery without changing response/request ordering.
The host hand-off runs on the writer, never on a producer. The queue drains
owned frames; `OutboundGate` remains the host's foreign callback quiescence
primitive, not a second drain around stream I/O. The tests drive
timeouts and retries with a manual clock and exercise the shared primitives
without a runtime core or live socket.

## Amendment — 2026-12-29 ([#709](https://github.com/intergalactive/galaxy/issues/709))

Generated contract helpers read opaque params and event data at the wire
nesting limit, not the `System.Text.Json` default of 64. This covers session
binding, member replacement, public event records, data transforms, and
node conversion. `Galaxy.Contracts` cannot reference `Galaxy.Base`, so the
generated `ContractWire.WireNestingLimit` constant restates the limit, and a
test pins it to `Limits.MaxJsonNestingDepth`. Helpers with a depth parameter
default to this limit. Payloads deeper than the limit are still rejected.
