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
- A repair placeholder initially uses S18-019. Accepted tool completions can
  replace placeholders while the sealed phase drains. Before `assistant.turn_end`,
  append synthetic failed completions for the remaining calls, using S05-001
  if the current tool surface confirms the tool is gone. The durable completion
  records the exact text so rebuilds need no current tool configuration.
- Keep the phase interruption diagnostic in structured runtime logging with
  call IDs and elapsed time. Do not write per-activity `agent.interrupted`
  events. Count discarded tool results separately in the repair log.
- A stage that withholds publication, including a future edit verifier, leaves
  a committed start unanswered and needs no special result or rollback path.

## Alternatives Considered

Repairing only after the drain would leave a journal ending at `abort` with
unanswered calls. Emitting synthetic completions within the phase would race
with real results already admitted before cancellation.

## Consequences

Synthesis neither retries a tool nor undoes its side effects. If the process
stops between the `abort` row and synthetic completions, rebuild uses S18-019
for still-unanswered calls, because no final availability check was recorded.
