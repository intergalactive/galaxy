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
  When a fatal framing error's final `-32700` frame is discarded, report
  S01-024 through the same queue using the shared writer's flush tracking,
  unless teardown already has a more specific peer failure to report.
  The peer worker offers at most one diagnostic, even if the writer ends
  after the drain deadline.
  This ends only that peer's connection and does not change the listener's
  exit status.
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
checkpoints exist only in the test build. The capacity test requires a pong
on each of the first 128 sockets before it connects the 129th peer: a
completed handshake alone does not show that a socket occupies a worker slot.
The write-deadline test injects a cancellable pending send rather than relying
on OS socket buffer sizes.
The readiness failure test closes the real redirected stdout reader and
checks that the listener is closed before the child exits.
If a peer exceeds its drain budget, the worker disconnects and returns;
writer quiescence removes the tracked entry without another shutdown wait.

## Update (2026-12-29): Capacity test phase budgets

[#262](https://github.com/intergalactive/galaxy/issues/262) recurred on
`win-x64` at `ac28d3b7`
([job](https://github.com/intergalactive/galaxy/actions/runs/52613032509/job/162807970587)).
A pong read in the loop that fills the first 128 slots was cancelled at
exactly 30 seconds. All 128 sequential connect-and-pong round trips, plus
child startup and shutdown, shared the child's single 30-second watchdog.

The cause is the test harness, not a product stall. Linux x64 Release
measurements of the old loop, idle, beside another test project, and pinned
to two CPUs with six busy loops (11 runs):

| Measure | Result |
| --- | --- |
| Connect, per iteration | median 0.2–0.4 ms |
| Pong, per iteration | per-run median 7–21 ms; 20.3–20.5 ms in 6 of 11 runs |
| Pong by quartile of live connections | flat; no growth toward the cap |
| First pong (cold path) | 130–590 ms |
| Fill of 128 slots | 2.3–4.2 s |

The usual pong time is the 20 ms idle accept wait above. Each connect
arrives just after the accept loop has found nothing and started sleeping.
On Windows, a 20 ms [`Sleep`](https://learn.microsoft.com/windows/win32/api/synchapi/nf-synchapi-sleep)
waits between one and two system timer ticks. A tick is about 15.6 ms by
default, so the wait can last about 31 ms. Each pong also crosses the accept thread, a new reader thread,
the thread pool and the test's continuations. On a contended runner, each
handoff can wait for a scheduling quantum. This Windows analysis is an
interpretation; we did not measure it on a Windows runner. It accounts for a
slow fill without any stall. The earlier recurrence that was cancelled in
`TcpPeer.ConnectAsync` fits the same pattern: the cancellation lands in
whichever phase is running when the shared budget expires.

The test now connects 16 peers concurrently, then requires a pong on each of
those 16 sockets, eight times. Then it checks the 129th peer and shuts down.
Before each phase, the test renews the child's watchdog to the shared
`TestWatchdog` timeout. The bound therefore scales with the work, and a
stalled phase still fails within one budget, as in
[ADR-0081](0081-ci-publish-matrix-and-time-budget.md) and
[#653](https://github.com/intergalactive/galaxy/issues/653). A renewal never
revives a watchdog that has already expired. A failure names the phase,
the unfinished connection indexes, the phase time, the number of admitted
connections and the time since the fill began. Batching also lets the
accept loop take several pending peers per wake. On Linux, the fill took
0.4–1.0 seconds in five unpinned runs and 1.8–1.9 seconds in three runs
pinned to two CPUs with six busy loops; the old loop took 3.8–4.2 seconds
pinned.

A temporary product mutation that blocked the accept loop before the 70th
worker failed the test in 31 seconds:
`Capacity phase 'pong' did not complete for connection indexes 69, 70, …, 79
after 30003 ms of its 30 s budget; 64 of 128 connections were admitted
before it`. The listener is unchanged.

## Amendment — 2026-12-29: bounded final fatal diagnostic

Per [#189](https://github.com/intergalactive/galaxy/issues/189), when no
shutdown reply was flushed, the final fatal diagnostic (a startup, listener or
shutdown failure) no longer blocks the entry thread on stderr. A dedicated
writer gets the five-second exit budget on the runtime clock, measured from
the start of the handoff. If the line is written first, the executable returns
exit status 1 through its normal cleanup. If stderr is still blocked at the
cutoff, it uses native process exit with status 1, as at the reply deadline;
delivery is then best-effort and startup-directory cleanup is skipped. The
exit status never depends on stderr. A flushed reply keeps its existing single
five-second deadline. The test build fills a real, undrained stderr pipe
before a fatal accept error and checks the exact cutoff on the manual clock.
