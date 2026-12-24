# ADR-0121: Tool call and result projection

- **Status:** Accepted
- **Date:** 2026-12-24

## Context

[ADR-0099](0099-model-visible-conversation.md) repairs tool pairs for a model
request without changing stored history. Now the reducer also needs to
project durable tool completions, including out-of-order results and reused
call IDs.

## Decision

- Define typed start and completion events. Keep extensible tool payloads as
  JSON; file edits preserve unknown kinds and fields. Tool execution emits
  these events in its own slice.
- Normalize calls in their issued order. At live and replay intake, use the
  empty-name sentinel for a missing tool name without changing the required
  wire field.
  A missing or empty ID rejects the event at intake without tightening the
  stable wire schema. Use optional finish reason,
  refusal text, and positional tool-request metadata for truncation and raw
  arguments rather than guessing from empty text or incomplete JSON
  (intergalactive/galaxy#419).
- Pair durable completions by occurrence. Assistant messages without a turn
  ID inherit the active turn until its matching end event. For a reused ID,
  match eligible calls in the completion's turn before falling back to
  calls without a turn. An untagged completion uses the earliest eligible
  pending turn; if another turn was also eligible, keep the match provisional.
  An exact-turn result can replace it and let the displaced completion
  match another call already issued at the time. Within a turn, failures
  prefer precomputed occurrences, while successes only answer executable
  occurrences. Preserve issue order within each group, and keep precomputed
  results provisional until completion.
  At a replayed resume boundary, synthesize placeholders unless work is
  still active or will continue. Later durable results replace these
  placeholders before filling newer occurrences. A completion never
  synthesizes results for running siblings.
- Use one pure repair function for the request copy and the reducer. It
  returns synthesis, move and drop counts, and keeps the original list when
  unchanged. Remove UI-only calls and their results but keep real assistant
  text. Only a result bound to a UI-only occurrence can match it. Match
  programmatic results by ID and caller, copy the caller on
  synthetic results, and ignore program-owned completions in root replay
  (intergalactive/galaxy#420).
- Project inline images after text and omission notes. Use the default
  10 MiB limit until the asset path provides its session limit. Project PDFs
  as omissions until provider-specific document routing is available.

## Consequences

Live completion and log replay use the same event-to-message rules.
Missing results on outgoing requests do not change the durable log.
Abort, asset reconstruction and user shell command capture remain separate
from this slice.
