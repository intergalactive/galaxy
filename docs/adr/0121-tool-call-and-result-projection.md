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
- Pair durable completions by occurrence, within each call ID and caller.
  A direct completion has no caller and cannot answer a programmatic call.
  Assistant messages without a turn ID inherit the active turn until its
  matching end event. For a reused ID,
  assign exact-turn completions in arrival order to eligible occurrences in
  issue order, with precomputed failures preceding executable results in
  that turn. Then match as many remaining results as possible using
  augmenting paths. Untagged failures prefer precomputed failures if their
  candidates at arrival all belong to one known turn; other ties break by
  issue order and then completion order. These inferred matches are provisional.
  When interchangeable untagged results can answer every pending occurrence
  in the affected batch, pair them directly in issue and completion order
  instead of searching for augmenting paths.
  Retain failures with different cross-turn eligibility separately so
  rematching preserves that priority. Index pending groups by turn so a
  tagged result rematches its own groups, including any connected turnless
  calls. Scan separate turnless groups only if no compatible exact-turn
  occurrence exists and no suppression for that call ID and caller has a
  compatible turn and interaction. Suppressed calls, including those in
  rejected records, never enter the candidate groups or veto an exact match.
  Issuance does not trigger matching: an existing
  result cannot answer a later call.
  Retire fully answered groups once no cross-turn ambiguity remains. Only
  an exact-turn completion can reopen a fully answered provisional group.
  A result cannot answer a call with a different explicit turn. Successes
  only answer executable occurrences.
  Keep the call keys and known scopes of rejected durable assistant records
  in the projection, including when later live events extend it. A result
  must rule out every rejected scope for its key. For those keys, a turn ID
  alone cannot break a tie between separate occurrences of the same turn ID.
  For keys without a rejected occurrence, interaction-only results can pair in
  order within a single issuing assistant message, but not across messages.
  Keep precomputed results provisional until a durable completion matches.
  At a replayed resume boundary, synthesize placeholders unless work is
  still active or will continue. A late durable result replaces the
  placeholder for its occurrence, even if a newer occurrence has already
  completed. A completion never synthesizes results for running siblings.
- Use one pure repair function for the request copy and the reducer. It
  returns synthesis, move and drop counts, and keeps the original list when
  unchanged. Remove UI-only calls and their results but keep real assistant
  text. Only a result bound to a UI-only occurrence can match it. Match
  explicit programmatic results to the originating occurrence and turn,
  checking the ID and `responses_caller` even on an already bound result.
  Copy the caller on synthetic results. Keep programmatic calls in root
  history, but ignore `programToolCallId` completions and never consult a
  program's private journal (intergalactive/galaxy#420).
- Project inline images after text and omission notes. Use the default
  10 MiB limit until the asset path provides its session limit. Project PDFs
  as omissions until provider-specific document routing is available.

## Consequences

Live completion and log replay use the same event-to-message rules.
Missing results on outgoing requests do not change the durable log.
Abort, asset reconstruction and user shell command capture remain separate
from this slice.
