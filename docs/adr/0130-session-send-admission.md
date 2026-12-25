# ADR-0130: Admit sends through the session queue

- **Status:** Accepted
- **Date:** 2026-12-25

## Decision

The send admission component belongs to a live session, not a connection. It
captures both the registry and queue-clear generations before preparing a
message. Under the queue writer, it checks that fence before choosing a lane
and committing the item. Even idle sends must enter the FIFO before the
single-flight drainer can invoke the run driver.

An immediate send can join a live consumer. When there is no consumer and
an older send is still preparing, the immediate send waits for the earlier
admission decision rather than buffering steering for a turn that might
never start. It checks the fence again on retry.

A send with `wait: true` waits for the drain that actually consumes it. A
declined pop does not settle it, and clearing a pending item ends its wait
without running it. Background completions admitted during initial
processing can withhold their pending preview and wake the drainer when the
last background lease is released.

An explicit `null` mode is equivalent to omission. `interrupt` is rejected
until the runtime can interrupt a live attempt. This decision does not add
send RPC handlers or advertise new protocol capabilities.
