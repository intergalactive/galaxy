# ADR-0157: Hand off terminal model errors to the session queue

- **Status:** Accepted
- **Date:** 2026-12-27

## Decision

- Plan terminal errors after the attempt and retry policy have finished. Use
  the existing provider classification and sanitized display copy; do not
  classify credit signals again in the run driver. Provider metadata is
  separate from display text. Only bounded ASCII identifiers and parameter
  paths go through the attempt-local redactor for publication. Match
  context-limit phrases in all parsed envelope messages without changing
  which message the display gate allows.
- Carry the handled outcome on the run result and its completed drain step.
  Only a terminal non-credit 429 pauses the queue. Unexpected exceptions
  still escape through the drainer's existing error path.
- Own the delay at session scope, not on a request or connection. Release
  only the rate-limit pause on timeout or foreground abort, leaving any
  other queue pause intact. The drainer can retire the foreground cycle
  while the timer runs, without marking the entire session idle if items
  remain. Pause release wakes only a FIFO drain so an already-settled
  session does not publish another idle event.
