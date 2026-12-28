# ADR-0174: Response classification and loop rules

- **Status:** Accepted
- **Date:** 2026-12-27

## Decision

- Classify the merged, repaired completion before writing assistant events
  or handing the result to the tool phase. Refusals and content filters are
  terminal even when the same choice contains tool calls. Discard those
  calls before recording the response; mark content filtering in usage.
  For a split refusal with no visible text, the final chunk carries the
  refusal text.
  Other tool calls take precedence over length and clear the streaks.
- Persist length and reasoning-only continuations through the existing
  history receipt. Keep nudges in outgoing history without treating them
  as new user groups for attachment protection. Recovery replaces the
  exhausted reasoning with the rendered nudge. At the length cap, omit the
  exhausted response and fail with the catalog error. All other capped
  completions are emitted.
- Route empty retries through the same turn budget, clock and retry event
  as other retries. Do not append an assistant message for an attempt that
  will be re-issued. A completed answer of another kind breaks the streak.
- Use a bounded suffix of provider text and reasoning chunks and a KMP
  prefix table to detect repetition, even when delta publication is off.
  On cancellation, also check the suffix of
  whitespace-separated words. Emit one ephemeral record per turn with
  only the turn ID: the loop rules name the event but do not prescribe a
  payload. Do not record repeated text or use detection to cancel I/O.
