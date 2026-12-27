# ADR-0157: Hand off terminal model errors to the session queue

- **Status:** Accepted
- **Date:** 2026-12-27

## Decision

- Plan terminal errors after the attempt and retry policy have finished. Use
  the existing provider classification and sanitized display copy; do not
  classify credit signals again in the run driver. Provider metadata is
  separate from the display text and goes through the attempt-local redactor
  before publication. Discard oversized or ambiguous metadata rather than
  copying it into durable history.
- Carry the handled outcome on the run result and its completed drain step.
  Only a terminal non-credit 429 pauses the queue. Unexpected exceptions
  still escape through the drainer's existing error path.
- Own the delay at session scope, not on a request or connection. Release
  only the rate-limit pause on timeout or foreground abort, leaving any
  other queue pause intact. The drainer can retire the foreground cycle
  while the timer runs, without marking the entire session idle if items
  remain.
