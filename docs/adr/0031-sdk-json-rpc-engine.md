# ADR-0031: .NET SDK JSON-RPC engine

- **Status:** Accepted
- **Date:** 2026-12-18

## Context

P02.18 needs the same wire framing as the runtime without depending on the
runtime or narrowing the SDK's `net8.0`, `net10.0`, `net11.0`, and `netstandard2.0`
targets.

## Decision

Use the portable codecs in `Galaxy.Base.Protocol` ([ADR-0024](0024-content-length-and-ndjson-framing.md)).
Select one Content-Length or NDJSON codec per byte transport. The caller
owns the pipes, and the engine owns one reader and one writer.
Only JSON is supported: a frame marked MessagePack is rejected. Validate
UTF-8 before JSON deserialization. The transport reports invalid encoding as
a JSON decode error; only the engine sends protocol replies.

The SDK reports a failed decode of a consumed NDJSON row as `-32700` with
`id: null` through the ordered writer, then reads the next row. A fatal
framing outcome or a Content-Length decode failure terminates the connection;
the server's terminal error-flush rule does not specify client behavior, so the
SDK does not attempt another write on that path. The inner exception reports
a fixed framing reason without peer-supplied values, and the outer protocol
message stays unchanged.

Use separate generated `JsonElement` type metadata for incoming JSON (maximum
depth 1000) and outgoing JSON (maximum depth 64). Keep raw JSON numbers as
numbers, without conversion to floating point, including model snapshots and
raw history. Complete frames transfer their buffers out of the codec; the
adapter keeps no read buffer of its own. The 1 MiB between-message retention
budget applies to codec-owned backing storage after each complete frame. It
does not cap an in-progress frame, caller-owned pipes, or returned payloads.
The shared framing rules still apply.

The SDK engine uses one FIFO writer for requests, cancellation notifications,
callback replies, and NDJSON parse errors. Outbound calls use connection-local
integer IDs that are not reused. The runtime echoes these IDs in its replies;
the SDK does not coerce strings, fractions, or exponent-form numbers into
those IDs. Generated metadata serializes envelopes before the writer hands
bytes to the codec, so a serialization failure settles only that request.
The reader settles a matching response by ID; incoming method
messages cannot settle a call. A JSON `null` result is distinct from a missing
result. On normal EOF or internal connection stop, unresolved calls fail and
both loops stop; the owner still completes the pipes. Close and admission of a
prepared write share the same gate. Close drops writes not yet admitted to
the transport. For a write already admitted, an expected transport failure
does not replace a prior close outcome, but a first write failure still
faults the engine task, even if no outbound calls are pending. A flush
reported as completed or canceled follows the same terminal ownership rule.
The SDK neither drains nor retries at teardown.

Removing a matched pending entry claims its settlement. Validation errors
after that point fault the claimed call so its cancellation registration
can be released. Expected request serialization errors are handled before
framing or writing; pipe failures remain connection failures.

Cancellation before transport admission removes the pending call and its
queued write under the writer gate and settles with the caller's token,
even while an earlier flush or the call's own serializer is blocked.
Neither the request nor a notification is written. Once admitted,
cancellation enqueues `$/cancelRequest` with the same ID behind the
in-flight write and keeps waiting. A normal reply still succeeds; an RPC
`-32800` uses the SDK's cancellation error mapping.

Inbound callbacks use a separate ID map. The worker claims start under the
same lock that removes calls on cancellation or close, then invokes the
application outside the lock. If removal wins before the start claim, the
worker skips dispatch. Callback dispatch runs off the reader, and replies
use the same FIFO writer as outbound requests. An expected serialization
or size failure before writing a callback result produces `-32603` with
the catalog's generic no-details text, a fixed `callback` label, and the
original ID, without affecting other calls. A pipe
failure remains terminal. Callback
completion and peer cancellation compete for the same inbound entry: the
winner removes it and queues one reply. Peer cancellation queues `-32800`;
close abandons the entry without a reply. Both signal the handler's token
off the reader and release the protocol's wait even if handler work or a
token registration continues. Late results are discarded and late faults
observed. Handler self-cancellation is an ordinary `-32603` failure;
unhandled methods return `-32601`.

A recognizable callback request with an invalid version or an inbound ID token
over 4,096 bytes receives `-32600` with `id: null` through the same writer.
Replies to valid callbacks echo the original token as specified in
[ADR-0024](0024-content-length-and-ndjson-framing.md). The callback map
compares string IDs by exact UTF-16 code units and numeric IDs by exact
decimal value, independently of their token spelling. A wrong-version
notification does not get a reply, and malformed responses still only settle
a matched outbound call rather than generating a response.
Classify envelopes before changing request ownership or scheduling callbacks.
Expected access or decoding errors become the same invalid-request reply only
after a request shape is known; unclassified messages and notifications stay
silent. An outbound ID is claimed only with an independently readable
response marker: a present `result` (including `null`) or a truthy `error`.
An ID-only message leaves the call pending. If a separate lookup fails on an
identifiable response, fail only the matched call, without a wire reply.
Matched response validation remains in the call's settlement path.
Scan only allowlisted protocol member names, one object pass at a time, and
keep the last occurrence of each member. An unreadable name cannot hide
later members; the scan does not materialize unrelated property names.

The internal engine accepts an optional `ILogger`. Debug events record
monotonic elapsed milliseconds from outbound admission to settlement and
from an inbound start claim to the end of the protocol's dispatch wait.
Events contain only fixed event metadata and timing, never RPC names, IDs,
payloads, tokens, or exception text. After settlement or reply scheduling,
the caller or callback worker offers a timing record to a per-connection
queue. One worker invokes the logger without caller context. At most eight
records can wait behind a running logger; further records are dropped. RPC
results and close do not wait for the sink, and provider exceptions are ignored.

The process launch primitive uses `ProcessStartInfo` without a shell or
console window. It always redirects stdout and stderr, with stdin redirected
only for stdio. A custom escaper prepares the Windows command line; Unix passes
the original argument vector directly to `posix_spawn`. A supplied environment
replaces inheritance, even when empty. An explicit memory limit overlays
`DOTNET_GCHeapHardLimit` in hex. On Linux and macOS, the launcher supplies
the child pipe ends and owns reaping. The spawn primitive uses
`POSIX_SPAWN_SETPGROUP` with group zero so the child's PID is its group ID.
It requires a resolved executable path and does not change the parent's
working directory. Without a stdin pipe macOS atomically duplicates fd 0
above the stdio descriptors with `F_DUPFD_CLOEXEC` before preparing the
environment and spawn actions, maps the duplicate to child fd 0, and
closes it in the parent after the spawn attempt. If fd 0 is closed,
macOS opens `/dev/null` for stdin, as Linux does for all launches without
a stdin pipe. The duplicate captures whichever file fd 0 refers
to at that instant. Closing fd 0 in a managed probe can race another
open reusing the slot before that snapshot. The fallback test instead
passes an invalid source descriptor to the same native duplicate call
to get `EBADF` without changing the probe's standard descriptors.
After setting up stdio, macOS uses the spawn close-on-exec default and
Linux uses the libc close-from action when available. On musl without
that action, descending close actions cover the hard `RLIMIT_NOFILE`
range and descriptors already open above a lowered hard limit. This
covers concurrent opens within the range and does not depend on the soft
limit. Without `/proc/self/fd`, this path fails rather than spawning with
incomplete isolation.

Legacy glibc cannot close descriptors at or above the soft
`RLIMIT_NOFILE` via spawn file actions, even if they were opened before
the limit was lowered. Its fallback snapshots `/proc/self/fd` or scans
below the soft limit when `/proc` is unavailable. It adds close actions
for inheritable descriptors below that limit, excluding the
close-on-exec stdio sources. Descriptors opened concurrently without
close-on-exec can still escape the snapshot. Hosts using legacy glibc
should open unrelated descriptors with close-on-exec atomically.

At child exit or the end of the kill wait, shutdown gives the stderr drain
five seconds on the injected clock to finish. EOF, read or echo failure,
and the deadline all share one close task. Its worker cancels the private
read token before disposing the owned pipe. No third-party code can register
on this token: only the launcher-owned pipe read observes it, and that
read's cancellation callback does not block or wait for disposal. After
the close, shutdown joins the drain, which has unwound the read loop and
disposed the read token source.

The echo receives a separate token. On expiry the drain stops waiting for
the current echo, and a separate worker requests echo cancellation.
Shutdown does not wait for the detached echo, its cancellation callbacks,
or the queued warning. The echo token source stays valid until its workers
finish; late failures do not turn an overrun into a stop error.

## Amendment — 2026-12-19 ([#82](https://github.com/intergalactive/galaxy/issues/82))

The SDK no longer prefers method dispatch when an envelope also has a
`result` key or a truthy `error`. A `method` key of any type makes that
combination invalid, regardless of the ID. The ordered writer sends
`-32600` with `id: null`; no handler is scheduled, no pending call settles,
and the connection remains open. A falsy `error` does not count.

## Alternatives Considered

An SDK-specific codec would duplicate the wire contract. Referencing the
runtime would add unrelated dependencies. Timing logs omit application data
rather than relying on per-field redaction to protect `x-secret` values.

## Consequences

The engine and launch primitives add no public API. Wiring them into client
start/stop, typed callbacks and sessions, and transport-specific launch and
readiness remain separate. The typed layer still needs portable contracts
(`Galaxy.Contracts` targets `net11.0`) and must use the engine as its single
cancellation owner.
`ContractSupport` currently stops awaiting via
`pending.WaitAsync(token)`; the SDK contract instead sends `$/cancelRequest`
and keeps awaiting a reply so a result that wins the race is returned.

The .NET 11 SDK tests use the in-memory scripted peer. Run the proof from
the repository root:

```sh
dotnet test test/Galaxy.Sdk.Tests/Galaxy.Sdk.Tests.gsproj -c Release \
  --filter 'FullyQualifiedName~SdkScriptedPeerTests'
```

The peer tests cover both cancellation reply outcomes and both callback
cancellation and missing handlers. Separate tests exercise real Unix process
group creation, stderr shutdown on a manual clock, and engine use from the
reflection-disabled trim probe.

## Amendment — 2026-12-19 ([#122](https://github.com/intergalactive/galaxy/issues/122))

This supersedes both Linux descriptor fallbacks above. Use libc's close-from
spawn action when present. Otherwise, snapshot `/proc/self/fd` just before
spawning and close each listed inheritable descriptor in the child. Do not
scan the descriptor limit range. Fail before spawning with S16-030 if the
snapshot cannot be taken or a listed inheritable descriptor cannot be closed,
including on legacy glibc when it is at or above the soft `RLIMIT_NOFILE`.
Launch never changes the parent's limits or descriptor flags. A descriptor
opened concurrently without close-on-exec can still escape the snapshot.

macOS keeps `POSIX_SPAWN_CLOEXEC_DEFAULT`. On Unix the only additional
inherited descriptor is an explicitly configured encrypted-file key, mapped
back to its original number by a spawn action. With Linux close-from, close
above the key in one action and close the intervening descriptors individually
so openings concurrent with launch cannot escape. Windows retains the stdio
handle list in [ADR-0047](0047-sdk-stdio-launch.md).
