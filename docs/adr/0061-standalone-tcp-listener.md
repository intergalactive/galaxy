# ADR-0061: Standalone TCP listener

- **Status:** Accepted
- **Date:** 2026-12-20

**Policy update (2026-12-22):** [ADR-0097](0097-session-directory-and-loopback-tcp.md)
supersedes non-loopback TCP admission below. A connection token no longer
permits a non-loopback bind.

## Context

The standalone executable serves the same engine over stdio and TCP. It
owns the launch socket and process lifetime. The engine owns framing,
authentication, subscriptions, callbacks, budgets and server shutdown
([ADR-0050](0050-server-shutdown.md), [ADR-0052](0052-standalone-stdio-executable.md),
[ADR-0058](0058-connection-token-admission.md)).

## Decision

- The wrapper consumes `--port` and `--host`. The default address is
  `127.0.0.1`; port zero requests an OS-assigned port. Normalize an IPv4-mapped
  IPv6 address to IPv4. For a non-loopback bound address, require the digest
  of a configured connection token before listening or writing to stdout.
  Remove the token from the environment as for stdio. Publish and flush
  S01-001 once via raw stdout so a broken pipe fails startup; thereafter
  stdout is unused.
- The entry thread accepts without blocking, waits 20 ms when idle, and
  reaps workers. At 128 live workers, close extra sockets without sending
  bytes. Each admitted socket has a named reader thread with a 100 ms
  read poll and the same bounded input handoff as stdio. All peers use
  one engine, with separate tracked connections and per-peer admission.
- The ordered outbound writer awaits the TCP frame sink directly, without
  blocking a pool worker on socket I/O. A cancellable
  socket send can make partial progress; resume at the first unsent byte.
  Retry an explicit would-block or timeout after 5 ms, within a single
  15-second deadline per frame on the runtime clock. A zero-byte send or
  deadline closes that peer; never send another frame on a truncated stream.
- Ignore transient accept errors. A dedicated best-effort reporter writes
  open and peer I/O/drain failures to stderr. Its bounded queue drops new
  diagnostics on overflow, and teardown never waits for delivery.
  S01-022 is transport-neutral as decided in
  [#149](https://github.com/intergalactive/galaxy/issues/149).
  EOF ends only that connection. A signal, fatal accept error or flushed
  shutdown reply stops the listener; then readers stop, drain, close and
  join. Reuse the standalone server and host teardown. Close the listening
  socket in the flush observer, not after worker teardown. As in stdio,
  a flushed reply sets a single five-second process-exit deadline.

## Alternatives considered

Separate engines would split live sessions and shutdown. A new framing
or write queue would bypass existing protocol limits. Repeating blocking
sends with a fresh timeout would let a slow reader extend the deadline.

## Spec gaps and conservative choices

- The bind host is one numeric IP address. Do not resolve DNS names,
  choose among multiple addresses, or expand an IPv6 wildcard to IPv4.
  An invalid address is a bind error. This avoids implicit network
  configuration and leaves only the explicit address exposed.
- The fatal accept error has no dedicated diagnostic; use S01-020.
  Socket errors that occur after the listener's stop trigger are not
  fatal accept failures. The kernel may complete a handshake already in
  flight when the shutdown response is delivered; such a socket is not
  served once the flush observer stops admission.
- After a signal or fatal accept error, the listener uses the same five-second
  `host_shutdown` step deadline as stdio, per
  [#168](https://github.com/intergalactive/galaxy/issues/168) and the
  [amendment to ADR-0052](0052-standalone-stdio-executable.md#amendment--2026-12-20-host-finalization-without-an-overall-deadline).

## Consequences

Port-zero startup, token isolation, capacity, slow writes and reply-driven
shutdown are exercised with real loopback sockets. Faults and deadline
checkpoints exist only in the test build. The capacity test waits for a pong
on each of the first 128 sockets before connecting the next peer: a completed
handshake alone does not show that a socket occupies a worker slot.
The write-deadline test injects a cancellable pending send rather than relying
on OS socket buffer sizes.
The readiness failure test closes the real redirected stdout reader and
checks that the listener is closed before the child exits.
If a peer exceeds its drain budget, the worker disconnects and returns;
writer quiescence removes the tracked entry without another shutdown wait.
