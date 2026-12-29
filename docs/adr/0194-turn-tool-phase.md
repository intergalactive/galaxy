# ADR-0194: Connect tool phases to the turn loop

- **Status:** Accepted
- **Date:** 2026-12-29
- Slice: P03.87

The runtime assembly connects the phase sequencer to the turn driver without
adding a Core dependency on the tools leaf. The host retains effect admission.
The existing external call-start claim still checks the owner that advertised
the tool, even after a registration changes. No external round trip or new
built-in effect is enabled by this composition.

Starts come from assistant chunks. Precomputed failures for committed starts
settle in insertion order, even if abort wins before the phase starts or
while a receipt is committing; this supersedes the earlier expectation that
main cancellation drops such a receipt. An
executable result is accepted when enqueued under the completion queue's
admission lock before cancellation. Abort seals
the queue and cancels outstanding work, but the consumer still records
accepted receipts in queue order. If an optional rewrite is interrupted,
record S08-004 rather than expose unfinished output. No refresh or context
injection runs on abort. Outgoing pair repair can fill unanswered calls;
P03.113 owns abort-log reconstruction.

The conversation projection pairs each receipt immediately, without
synthesizing for pending siblings. Canonical caller-bearing results retain
`responses_caller`; `programToolCallId` identifies child receipts that must
stay out of root history. `newMessages` follow the results and are recorded
as context receipts in completion order.
Hook context, skill delivery, mode notices and persistent instruction updates
retain their own producers.

The resolved session flag and bound Claude identity enable the repair adopted
in [#649](https://github.com/intergalactive/galaxy/issues/649). For an Anthropic
reply on that path, validate the prepared arguments against the advertised
schema before admitting the effect. Do not feed repair or alias changes back
as effective assistant arguments. Notes are only added if the host dispatches
the call, not when the call-start claim fails or the host has no handler.
Only a genuine effective-call change rewrites the working assistant message.

08 §6.8 keeps the turn-start built-in and external entries, but the explicit
P03.87 test requires `session.tools.set` to change the next request. We treat
that RPC as a deliberate replacement of the frozen external block, not as
implicit rediscovery. It cannot retroactively make a tool callable for the
previous request. Retain the turn-start built-in inputs while preserving
existing host MCP discovery on refresh; new MCP splice and paired rebuilding
remain later work. Track RPC invalidation separately from dispatch and carry
its revision with the replacement snapshot. An older request cannot announce
a tool change or acknowledge the invalidation.
