# ADR-0209: Inject steering into the running turn and salvage late steering

- **Status:** Accepted
- **Date:** 2026-12-29
- Slice: P03.114

Steering sends now reach the running root turn. As ADR-0130 requires, an
immediate send joins only a published, incomplete run task. A send admitted
before the drainer publishes the task falls back to the FIFO. Stage 5 of the
pre-request chain drains the steering lane before each fresh model attempt,
when the session has a current-run interaction ID. A repeated upload does not drain.
The drain runs after the earlier stages and before history is read, so the
consumed messages appear in the same request.

Each consumed entry becomes a durable `user.message` with
`delivery: "steering"`, the run's `interactionId`, the attempt's `turnId` and
the run's agent mode. Steering gets no preamble and no prompt hooks, and no
document or image staging. The model text is the prompt, after the
`<ide_selection>` block when a selection is attached. The writer supplies
`transformedContent` only when that text differs from the prompt or a display
prompt is set. The event core still fills it from `content` for every root
user message, as for any root prompt; this slice does not change that
default. This rule is interim, pending intergalactive/galaxy#722. The message carries the request slot F1. Because the drain runs after
the last tool results are recorded, steering follows them. The projection
keeps a run's F1 message in F1 only until a later message of the same run
answers it; after that it is ordinary run history (E). This keeps the
original order when the slot layout regroups messages.

Each consumed entry hands over the running turn's client turn ID. A steering
message without `clientTurnId` clears it. The value is run-scoped and
memory-only. Steering inherits the run's `responseFormat`, because a send with
`responseFormat` must use enqueue mode.

Consumed visible entries move to an in-flight list that the pending-messages
snapshot reports as `inFlightSteeringCount`. The list is cleared after the
next assistant message is recorded, at the end of the root run, at salvage
and at abort. The in-flight list counts as abortable pending work, so an abort
clears it even when nothing else is queued. A consumed entry is recorded even if the attempt is cancelled
after the take.

Entries that the run did not consume are salvaged when the run retires,
before the drainer chooses the next item. Visible user entries move to the
front of the FIFO in lane order with `delivery: "queued"`, so the next run
starts with them before older queued items. Salvage keeps each entry's send
waiter. Entries with `waitForNextTurn` stay in the lane. The drainer also
salvages when an epoch retires and treats a salvage as a reason to re-enter.
After an abort, late steering is salvaged to the FIFO front and waits there
for the next drain.

System-sourced steering (a hidden entry or `source: "system"`) is not
consumed, because `system.notification` is not yet defined. It is salvaged
behind queued work rather than ahead of it. No producer of redundant
background notifications exists yet, so dropping them is a no-op. This
handling of system and hidden steering is interim, pending
intergalactive/galaxy#722.

The queue-item and steering-entry state machines are explicit transition
tables. They are memory-only. Lane membership implies an entry's state, and
nothing persists it. Tests drive the real lane operations (pop, restore,
finish, withdraw, clear, take, consume and salvage) and check each observed
move against the tables.

Later slices own steerable-wait interrupts and `sendNow`, `notification`
hooks, durable in-flight state and plan markers on steering.
