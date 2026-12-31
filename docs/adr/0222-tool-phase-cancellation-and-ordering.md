# ADR-0222: Seal the tool phase before reporting interruption

- **Status:** Accepted
- **Date:** 2026-12-30
- Slice: P03.112

## Context

[ADR-0182](0182-tool-phase-sequencer.md) separates completion order from
assistant call order. [ADR-0194](0194-turn-tool-phase.md) commits assistant
chunks and their starts before the phase and retains results already accepted
when the main run is cancelled. [ADR-0220](0220-attached-shell-lifecycle.md)
gives attached shell waits responsibility for confirmed process-tree cleanup.

## Decision

- The main run token seals result admission and cancels outstanding work.
  Cancellation takes precedence over results produced by cancellation.
  Already accepted occurrences drain in queue order, with the result message
  committed before observers see its completion. All starts precede all
  completions. History uses assistant occurrence order; unaborted phase
  injection follows all results and uses completion order.
- An aborted phase reports one internal `agent.interrupted` diagnostic with
  `activity: "tool_call"` after accepted results. Its elapsed time uses the
  phase clock at abort observation. Parallel `toolCallIds` and `toolNames`
  arrays identify each unanswered occurrence, including a call at a permission
  prompt. No completion is synthesized for these calls here. The turn driver
  owns the single main-run abort outcome; conversation repair is separate.
  [ADR-0227](0227-abort-conversation-repair.md) moves this diagnostic to
  structured runtime logging and specifies the separate repair.
- The phase stops waiting for ordinary unfinished workers. File operations
  receive cancellation at their await points. Shell launches and external
  requests still settle owned cleanup before the phase reports interruption:
  the shell lifecycle owns the tree and the external waiter owns its pending
  request (or hands settlement to the abort drain). S08-009 belongs to the
  cancelled external wait; it does not become an interrupted call's result.

## Alternatives Considered

Joining every worker makes the queue depend on an unrelated unfinished wait.
Dropping shell and external cleanup as well would allow the phase to settle
without confirming the owned tree or settling the pending request.

## Consequences

Cancellation does not undo completed side effects. The phase does not change
provider-failure attribution, register additional tool routes, or kill
already-backgrounded shell work.

[intergalactive/galaxy#819](https://github.com/intergalactive/galaxy/issues/819)
tracks the interim choices: queue admission is the boundary for retaining
results and committed precomputed results are already accepted; the diagnostic
uses assistant order and is omitted when no calls remain; abort suppresses tool
context injections and refresh; only owned shell and external request cleanup
is joined. This narrows the join-all policy in ADR-0182 on turn cancellation.
