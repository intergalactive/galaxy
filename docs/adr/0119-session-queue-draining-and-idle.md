# ADR-0119: Session queue draining and idle

- **Status:** Accepted
- **Date:** 2026-12-24

## Context

The live session owns the FIFO and steering lanes. Foreground completion
doesn't always mean the session is idle: work can remain queued, and shells,
agents, or the host can report background work.

## Decision

- Reserve one drain at a time and schedule it on the session's single-reader
  channel. The session's task scope owns the worker. Pause release and the last
  background completion wake the same worker; stale generations cannot drain
  a replacement session. Use the existing queue writer for pops, restoration,
  and clears, so each visible mutation retains its publication order.
  The pop eligibility predicate and final pending-stop check run under that
  writer and only inspect state. A stop-and-clear records its admission
  boundary under the same writer: newer admissions can start a fresh drain,
  even if they arrive before the halted worker releases its reservation.
  A partial clear also rechecks surviving FIFO work without waiting for a send.
  If a rate-limited run leaves no FIFO work to pause, admissions during
  retirement can wake a fresh drain.
- Keep run execution and policy decisions behind internal registrations.
  An unregistered policy has no effect. Retirement can supply late steering
  and abort cleanup without building either policy into the queue scheduler.
  A pending stop alone does not clear items; the explicit step result or abort
  policy owns that decision.
- Flush detached host events before announcing foreground idle. When the FIFO
  has no remaining work, defer session idle until the last background lease
  finishes. The final lease also wakes the worker if background work made the
  FIFO ineligible, even if the worker has not finished retiring. A producer
  that queues a completion notification holds its lease
  until the notification is admitted. Flush the event writer, log a flush
  failure, and still attempt to announce idle. The idle claim checks pending
  work under the writer that commits `session.idle` and `session.run_settled`.
  Stage both events and their projections before consuming the idle claim;
  failed preparation leaves the epoch available for another check.
- Do not announce session idle with parked FIFO items. Keep the epoch open
  until the queue makes progress or is cleared. A declined item stays in its
  prior FIFO position relative to older admissions. Later admissions and
  eligible wakes, including an internal process request during decline cleanup
  or retirement, request one generation-checked rescan without bypassing a pause.
  An idle check alone does not retry declined work. Removing the last blocking item
  requests an idle check without a pop, even while paused. That check does
  not repeat `assistant.idle` if no foreground work has run since it was
  announced, but still runs outstanding abort aftermath before settling.
  A failed run can leave untouched work for a fresh cycle, but never restores
  the item that failed. A retirement-hook failure is reported without
  bypassing the same queue and background checks for idle. See
  [#415](https://github.com/intergalactive/galaxy/issues/415).

## Consequences

The processing state is internal. This adds neither queue RPCs nor new
background notification producers. Policy owners can resume their own pause
without clearing another owner's pause.

## 2026-12-24 update: late aborts and retirement faults

The idle claim rechecks pending stop under the event writer. If an abort
would otherwise commit a normal idle, reject the pair, run abort aftermath
outside the writer, and try to settle with the aborted flag. A pending
suspend still prevents settlement.

Report an aftermath failure without repeating the hook or bypassing the
queue and background-work checks. Retry a failed idle coordination once
without repeating an already recorded foreground idle or a policy hook
already attempted. If the retry fails, keep the epoch open for a later wake
rather than claiming idle without a recorded event pair.

Replay remembered admissions according to the stop state at reservation
release, not the stop that triggered retirement. This includes the admission
that started the cycle if a stop or pause interrupted its scan and FIFO work
remains. Retain the admission order when a resume wake shares the same rescan.
A pause can prevent reservation, block a reserved scan from starting, or
block it under the FIFO writer; keep the order pending until the last pause
releases. Before running a deferred decline retry, recheck FIFO work; an
empty retry does not announce foreground idle again.
If a stop remains pending, keep the wake for the next resume without
scheduling a retry loop. If queued work prevents the idle claim from seeing
a new abort, schedule idle-only recovery even without a FIFO admission wake.
Recheck partial-clear survivors against the stop state after retirement,
since their admission wakes may precede the cutoff.

The stop hook supplies a stable identity for each pending abort. Record that
identity before invoking aftermath and pass it to the hook. A wake for the
same abort cannot repeat cleanup, but a new abort does not need the worker
to have seen the previous request clear.
