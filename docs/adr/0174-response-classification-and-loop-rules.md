# ADR-0174: Response classification and loop rules

- **Status:** Accepted
- **Date:** 2026-12-27

## Decision

- Classify the merged, repaired completion before writing assistant events
  or handing the result to the tool phase. Unfiltered tool calls take
  precedence over length and clear the continuation streaks. A visible
  refusal is terminal when there are no calls; content filtering is always
  terminal and is marked in usage.
- Persist length and reasoning-only continuations through the existing
  history receipt. Recovery replaces the exhausted reasoning with the
  rendered nudge. At the length cap, omit the exhausted response entirely
  and fail with the catalog error. All other capped completions are emitted.
- Route empty retries through the same turn budget, clock and retry event
  as other retries. Do not append an assistant message for an attempt that
  will be re-issued. A completed answer of another kind breaks the streak.
- Use a bounded suffix of text and reasoning chunks and a KMP prefix
  table to detect repetition. On cancellation, also check the suffix of
  whitespace-separated words. Emit one ephemeral record per turn with
  only the turn ID: the loop rules name the event but do not prescribe a
  payload. Do not record repeated text or use detection to cancel I/O.
