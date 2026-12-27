# ADR-0130: Admit sends through the session queue

- **Status:** Accepted
- **Date:** 2026-12-25

## Decision

The send admission component belongs to a live session, not a connection. It
captures both the registry and queue-clear generations before preparing a
message. The event writer acquires a route lease before taking the queue
writer. Under the queue writer, admission validates the fence against local
session state without reacquiring the registry lock. Even idle sends must
enter the FIFO before the single-flight drainer can invoke the run driver.

An immediate send can join a published, incomplete run task. After staging
the queue event, the drainer checks the same task and appends the steering
entry under the lock used to retire that consumer. If the task has completed
or retired, the send falls back to FIFO. When an older send is still
preparing, the fallback waits for the earlier admission decision and checks
the fence again on retry.

An idle send with `wait: true` starts the drain inline under session ownership;
an idle send without a wait schedules it. The caller observes its receipt
independently of the drain. Clearing a pending item ends its wait even during setup.
Cancelling the wait does not cancel admitted work. An error in the consuming
drain is returned to both FIFO and steering waiters. A declined pop may be
restored only if no full clear intervened. When abort cleanup clears the queue,
retirement replays admission wakes only for work newer than that clear.
After the run driver returns, immediate sends join the FIFO even while
post-run hooks still hold the reservation. Background completions admitted
during initial processing can withhold their preview until the last background
lease is released.

An explicit `null` mode is equivalent to omission. `interrupt` is rejected
until the runtime can interrupt a live attempt. This decision does not add
send RPC handlers or advertise new protocol capabilities.
