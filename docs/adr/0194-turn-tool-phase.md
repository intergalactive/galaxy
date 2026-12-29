# ADR-0194: Connect tool phases to the turn loop

- **Status:** Accepted
- **Date:** 2026-12-29
- Slice: P03.87

The runtime assembly connects the phase sequencer to the turn driver without
adding a Core dependency on the tools leaf. The host retains effect admission.
The existing external call-start claim still checks the owner that advertised
the tool, even after a registration changes. No external round trip or new
built-in effect is enabled by this composition.

Starts come from assistant chunks. Precomputed failures settle before
dispatch; all other completions are published as accepted. The conversation
projection pairs each receipt immediately, without synthesizing for pending
siblings. `newMessages` follow the results and are recorded as context receipts
in completion order. If the phase aborts, neither that delivery nor refresh
runs; already published results remain, and outgoing pair repair can fill
unanswered calls. P03.113 owns abort-log reconstruction.
Hook context, skill delivery, mode notices and persistent instruction updates
retain their own producers.

The resolved session flag and bound Claude identity enable the repair adopted
in [#649](https://github.com/intergalactive/galaxy/issues/649). For an Anthropic
reply on that path, validate the prepared arguments against the advertised
schema before admitting the effect. Do not feed repair or alias changes back
as effective assistant arguments. Only a genuine effective-call change
rewrites the working assistant message.

08 §6.8 keeps the turn-start built-in and external entries, but the explicit
P03.87 test requires `session.tools.set` to change the next request. We treat
that RPC as a deliberate replacement of the frozen external block, not as
implicit rediscovery. It cannot retroactively make a tool callable for the
previous request. Retain the turn-start built-in inputs and discovered MCP
block; MCP rediscovery and paired rebuilding remain later work. Use the
RPC's existing invalidation and do not emit it a second time when the new
projection is adopted.
