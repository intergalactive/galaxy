# ADR-0213: Reap on connection loss and time out idle sessions

- **Status:** Accepted
- **Date:** 2026-12-30
- Slice: P03.103

## Context

02 §7.5 defines what happens when a connection closes and when a session sits
idle. Connection close already closed commit gates, cancelled the connection
lifetime, unregistered callbacks and reaped orphaned sessions. It also
rejected the pending external tool calls that the connection owned
(ADR-0208). It did not re-resolve the prompts of the sessions that it left, and
the runtime had no idle timeout. The runtime parsed `--session-idle-timeout`
and the SDK passed it, but nothing used it.

## Decision

### Connection close

Every close path (EOF, transport error, framing fault, or dispose) runs the
same cleanup:

1. Close the commit gates and cancel the connection lifetime.
2. Unregister network callbacks, hook registrations and transform bindings.
3. For each subscribed session, remove the connection's registrations, reject
   the pending external tool calls that it owns, and re-resolve its prompts
   through the host's `ResolveDetachedPromptsAsync` seam. That seam is a
   no-op until the host owns prompts.
4. Reap the session with *LastOwnerDetached* when this was its last
   non-extension owner and the session is not retained. The decision is
   fenced by the observed generation.

Extension connections, supervised-host connections and borrowed attachments
(02 §6.3) never reap.

The connection owns these callbacks:

| Callback | Owner | Implementation / teardown and replacement coverage |
| --- | --- | --- |
| External tool | Registrar | Session tool registrations, keyed by owning connection; covered by `ExternalToolRoundTripTests` |
| Client command | Declarer | Not implemented; tested when its slice lands |
| `systemMessage.transform` | Declarer | Not implemented; tested when its slice lands |
| `providerToken.getToken` | Last configurer | Not implemented; tested when its slice lands |
| sessionFs provider | Registrar | Not implemented; tested when its slice lands |
| `documentation.lookup` | The connection that set `hasDocumentationHandler` | Not built yet |

Closing a connection releases only the entries that it owns. In the pending
request table, the first valid answer wins and later answers fail
(02 §11.2 and §8.2); ADR-0208 already implements that rule.

### Idle timeout

`--session-idle-timeout <seconds>` takes whole seconds. A value of 0, or no
flag, disables the sweep. When the timeout is positive, each engine runs one
sweep on the engine clock. Its period is the timeout capped at 5 minutes. Each
tick reads every live session with its route generation, and tries to time out
the sessions whose last activity is at least one timeout old.

An attempt holds the session's lifecycle and close locks. Under the session
gate, it checks that all of these are true:

- the engine is running and nothing has claimed the session's close;
- the session is committed and live;
- its generation still matches the one the tick observed, so a stale tick
  never closes a same-id replacement;
- the session is not retained;
- the session is not ownerless.

A session with active work is touched and skipped. Active work is a running
turn, queued work that blocks idle, background work (a lease taken with
`SessionQueueDrainer.BeginBackgroundWork`, such as a background agent or
shell), or an admitted request in flight. Being the
foreground session does not exempt a session (04 §7.9). Otherwise the attempt
retires admission, stops the turn driver and closes the session with
*TimedOut*. Attached clients do not prevent the close, and they receive
`session.shutdown` before routing stops. The host sees the close through the
new `TimeOutSessionAsync` hook.

Routed session requests and dispatched callbacks refresh a session's
activity. One attempt per session runs at a time. A failed attempt, or a
failed tick, is logged at warning level and never stops the sweep. The sweep
creates its timer with `ExecutionContext` flow suppressed, so ticks never
inherit or keep alive the async-local values of the code that started the
engine. Engine shutdown disposes the sweep
and cancels its attempts.

### Interim choices

These points are not settled by the spec. Each is the most conservative choice
until an owner decides:

- **Interim:** a value that is not whole seconds (non-numeric, negative,
  fractional or too large) is ignored, and the last valid value wins. The
  runtime writes a warning to the runtime log, not a catalogued diagnostic. A
  missing value still fails with S01-003, like every other launch flag.
- **Interim:** `session.shutdown` for *TimedOut* uses `shutdownType`
  `routine`, because 03 allows only `routine` and `error`.
- **Interim:** "ownerless" means the launch configuration keeps ownerless
  sessions (`KeepOwnerlessSessions` is positive) and the session has no owner. Such
  sessions follow their own timer, which arrives later.
- **Interim:** in this phase, active work is a running turn, idle-blocking
  queued work, background work, or an admitted request. The check counts
  background leases already (04 §7.9), although no product code takes one yet;
  background agents and shells are counted as soon as they take a lease.
- **Interim:** a session times out when its idle time is greater than or equal
  to the timeout.
- **Interim:** the sweep runs for every engine whose launch configuration sets
  a timeout, including embedded engines.

## Consequences

- An idle session closes even while clients are attached; clients see
  `session.shutdown` with *TimedOut*'s `routine` type.
- Tests drive the sweep with a manual `TimeProvider`; `LastSweep` completes
  when every attempt from the latest tick has finished.
- Multi-subscriber sharing, reconnection, pending-request reconstruction and
  ownerless timers are later work.
