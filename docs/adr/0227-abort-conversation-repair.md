# ADR-0227: Repair tool pairs at the abort boundary

- **Status:** Accepted
- **Date:** 2026-12-31
- Slice: P03.113

## Context

[ADR-0222](0222-tool-phase-cancellation-and-ordering.md) seals admission and
drains accepted tool results on cancellation. It leaves unfinished calls for
conversation repair. The event log must also restore valid history if execution
stops immediately after the durable `abort` row.

## Decision

- Apply the same repair in the live and replay reducers on a root user `abort`.
  Remove the aborted response's trailing text and reasoning, recover missing
  assistant calls from root execution starts, and pair calls with results.
  Complete results are retained. The repair does not run for suspension or
  withdrawal, which do not write an `abort` row.
- Cancel running tools immediately, but write the abort report after the sealed
  phase drains accepted completions. The `abort` row then pairs unresolved
  calls with durable S18-019 results, not replay placeholders. Late ordinary
  completions cannot overwrite them. Before `assistant.turn_end`, write a
  correlated synthetic completion for each repair. Only these completions
  can refine the already-paired result to S05-001. Check registrations for
  removed external tools; treat built-in and MCP names from the run's actual
  prepared surface as present. Rebuilds need no current tool configuration.
- Keep the phase interruption diagnostic in structured runtime logging with
  call IDs and elapsed time. Do not write per-activity `agent.interrupted`
  events. Log counts for results discarded by repair and for orphan or
  duplicate results discarded after the abort report.
- A stage that withholds publication, including a future edit verifier, leaves
  a committed start unanswered and needs no special result or rollback path.

## Alternatives Considered

Writing the abort report before the drain would force replay either to
overwrite an interrupted result with a late completion or to lose an accepted
result. Emitting synthetic completions within the phase would likewise race
with real results already admitted before cancellation.

## Consequences

Synthesis neither retries a tool nor undoes its side effects. If the process
stops between the `abort` row and synthetic completions, rebuild uses S18-019
for still-unanswered calls, because no final availability check was recorded.
A process that stops during the drain before the abort report is durable
leaves an unfinished run, handled by the normal unfinished-run recovery.
