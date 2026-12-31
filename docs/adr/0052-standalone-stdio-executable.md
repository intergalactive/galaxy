# ADR-0052: Standalone stdio executable

- **Status:** Accepted
- **Date:** 2026-12-19

## Context

The executable owns the standard streams and process lifetime. The library
owns launch validation, the engine, framing, request dispatch and shutdown
work. An embedded host must not inherit the executable's exit policy.

## Decision

- A schema-only invocation copies the embedded bytes without starting a host.
  Server startup validates arguments, removes the connection token from the
  native and managed environments, applies `-C` and registers process signals
  before starting the host. Stdio does not use a connection token. The host
  owns the staged stderr and opt-in file sinks for the whole serving lifetime.
- The main thread supervises a background `runtime-stdio` thread reading 64 KiB
  chunks. The tracked connection uses the engine's existing ordered writer for
  both Content-Length and NDJSON. The writer emits only frames and records I/O
  failures for the supervisor; no readiness line or diagnostic goes to
  stdout. Use a raw borrowed descriptor on Unix to observe broken pipes.
  On Windows duplicate redirected stdout to an unbuffered binary file stream.
  Stdio pauses input handoff at 1 MiB of unread pipe data and resumes below
  512 KiB; the codecs consume prefixes of larger frames. Stdin EOF completes
  input without sealing output. Give dispatched requests up to 25 ms to reply
  before starting normal connection teardown. The framed connection drains
  pending replies and wakes the supervisor on completion, even if stdin
  remains open after a fatal framing fault.
- Unix `SIGINT`/`SIGTERM` handlers suppress the default action and set a flag.
  A native Windows console handler handles Ctrl-C, Ctrl-Break and Close the
  same way. The main thread polls at most every 250 ms and gives the reader
  another 250 ms on a signal. A blocked reader does not own process lifetime.
- Reuse tracked close-and-wait in one-second attempts up to 30 seconds; always
  run server shutdown, latch on failure, and finalize the host. The server
  worker owns its ordinary 30-second budget and five-second cancellation
  drain. A successfully flushed `runtime.shutdown` reply instead stamps one
  monotonic five-second deadline for all remaining steps and immediately
  stops stdio input. Host finalization and the blocking diagnostic write
  run off the supervising thread. End teardown waits at the start of the
  diagnostic slice and use native process exit at the five-second deadline
  without changing inherited stream modes or waiting for pending I/O.
  The in-process host has no process-exit deadline.
- S01-011 delivery is guaranteed when stderr is writable and the handoff runs within the reserved final 100 ms; if teardown is starved past that window, or the pipe is full, delivery is best-effort and the exit deadline wins.
- On Linux and macOS, read the current file limits and raise the soft limit
  only if below the target. Linux glibc builds may already raise it during
  .NET initialization, but musl builds can leave it unchanged. Binary
  search when Darwin rejects higher values. Use 2²⁰ for an unlimited hard limit.

## Alternatives considered

Using `Console.CancelKeyPress` alone would miss Windows console Close.
Running teardown in a signal handler would violate its flag-only contract
and could deadlock against interrupted work. `Console.Out` is a text stream,
and Unix's console byte stream suppresses broken-pipe errors. Implementing
another writer or dispatch loop would split protocol ownership and ordering.
Giving each shutdown phase a fresh deadline would violate the process-exit
bound. Unconditionally setting the descriptor limit would duplicate the CLR's
initialization and miss Darwin's per-process ceiling.

## Spec gaps and conservative choices

- Originally, no host-finalization timeout was specified for stdin EOF, SIGINT,
  or SIGTERM without a flushed `runtime.shutdown` reply. The 30-second
  server-shutdown timeout and five-second cancellation drain did not apply
  to host finalization. A hung finalizer could therefore keep the process
  alive on these paths. The original implementation did not choose a cutoff
  (superseded by the #168 amendment below).
- Windows console Close uses a flag-only handler.
  [Windows terminates the process when the console Close callback
  returns](https://learn.microsoft.com/windows/console/handlerroutine#remarks).
  Cleanup on console Close is best-effort. Ctrl-C and Ctrl-Break do not
  have this constraint ([#150](https://github.com/intergalactive/galaxy/issues/150)).
- The S01-022 worker-failure diagnostic names TCP even for a stdio reader
  failure in the original implementation. The resolution of
  [#149](https://github.com/intergalactive/galaxy/issues/149) makes it
  transport-neutral in [ADR-0061](0061-standalone-tcp-listener.md).
- A fatal framing fault that successfully drains is reported by the final
  protocol error frame, not a second stderr diagnostic. Exit 0 if teardown
  succeeds. A write failure, a connection that does not drain, or a final
  error frame that is never flushed still fails the transport (see the #157
  amendment below).
- Ungated stdio accepts `runtime.shutdown` before `connect`, as decided in
  [#152](https://github.com/intergalactive/galaxy/issues/152) and documented
  in [ADR-0058](0058-connection-token-admission.md).
- The full-pipe regression is Linux-only: the fixture cannot reliably establish a pending synchronous inherited-pipe write on Windows without changing the handle.

## Consequences

Stdin EOF, an I/O failure, a process signal, or a flushed shutdown reply
all release the host through the same ordered path. Test builds inject
faults and advance the same clock used by the wrapper and engine; ordinary
builds contain no fault switches or observer endpoint.

## Amendment — 2026-12-20: bounded Windows console Close wait

Per [#150](https://github.com/intergalactive/galaxy/issues/150), the Windows
Close handler requests shutdown but performs no teardown. It waits until the
supervisor completes the shutdown sequence or until 4.5 seconds after handler
entry, whichever comes first, then returns. This single monotonic deadline
caps the entire sequence, including any shutdown step already in progress.
If a flushed `runtime.shutdown` reply also applies, the earlier cutoff wins
for teardown. A phase succeeds only if its completion timestamp precedes
that cutoff, regardless of notification order. Windows can terminate the
process on callback return, so cleanup after Close is bounded, not
guaranteed. The supervisor attempts startup temporary directory cleanup
before signaling completion, even if Close has not arrived yet. On the
reply-deadline failure path, Close can trigger cleanup on a worker;
the hard exit does not wait for it.
Ctrl-C and Ctrl-Break still return immediately and do not impose a Close
deadline.

CI exercises the Close dispatch path through its managed entry point,
not the native Close callback registration: `GenerateConsoleCtrlEvent`
cannot send Close. The idle test checks the executable's own zero exit
status, not the exit status Windows chooses if it terminates the process
first.

## Amendment — 2026-12-20: host finalization without an overall deadline

Per [#168](https://github.com/intergalactive/galaxy/issues/168), after stdin
EOF, fatal transport I/O, SIGINT/SIGTERM, or Ctrl-C/Ctrl-Break, the executable
gives `host_shutdown` five seconds from the start of that step. A completion
must precede the monotonic cutoff, irrespective of wakeup order. The host
shutdown producer publishes the outcome and timestamp before releasing the
supervisor. At the cutoff, the executable treats the step as failed and
reports S01-011 with `host_shutdown_succeeded=false` even if a transport error triggered
shutdown, and exits 1. The background worker retains ownership of finalization;
exit does not join it or run startup-directory cleanup. Diagnostic delivery is
best-effort: a dedicated writer gets a bounded handoff so blocked stderr
cannot hold the process open.

The flushed `runtime.shutdown` reply and bounded Windows console Close still
use their existing single overall deadlines, with no extra host budget.
An overall deadline can replace an in-progress host budget only if its trigger
precedes the host cutoff; a later trigger cannot revive expired work.
The [TCP listener](0061-standalone-tcp-listener.md) shares this finalization
step after a signal or fatal listener error. EOF from one TCP peer still only
ends that connection. Embedded hosts do not inherit this executable policy.

## Amendment — 2026-12-29: undelivered fatal error frame

Per [#157](https://github.com/intergalactive/galaxy/issues/157), writer
quiescence alone no longer counts as a successful fatal-framing drain. The
framed connection records whether its final `-32700` error frame was
flushed. If the five-second flush deadline expires first, for example while
stdout stays blocked, the frame is discarded. The executable then reports
S01-019 on stderr and exits 1. A flushed frame keeps the exit 0 above. The
deadline starts at the fault, and the check adds no wait. The TCP listener
does not use this exit path: a peer's fatal framing fault ends only that
connection.

## Amendment — 2026-12-30: bounded final fatal diagnostic

Per [#740](https://github.com/intergalactive/galaxy/issues/740), when no
shutdown reply was flushed, the final fatal diagnostic (for example a
transport I/O failure or S01-019) no longer blocks the entry thread on
stderr. As for the [TCP listener](0061-standalone-tcp-listener.md), a
dedicated writer gets the five-second exit budget on the runtime clock,
measured from the start of the handoff. If the line is written first, the
executable returns exit status 1 through its normal cleanup. If stderr is
still blocked at the cutoff, it uses native process exit with status 1, as at
the reply deadline; delivery is then best-effort and startup-directory cleanup
is skipped. The exit status never depends on stderr. A flushed reply keeps its
existing single five-second deadline. The test build fills a real, undrained
stderr pipe before a fatal stdin read error and checks the exact cutoff on the
manual clock.
