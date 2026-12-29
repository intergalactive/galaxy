# ADR-0192: Plan file edits with a shared exact and fuzzy matcher

- **Status:** Accepted
- **Date:** 2026-12-28

## Context

P03.122 implements 08c-U017 and the matching part of spec 08 §11.3.
[ADR-0186](0186-file-effect-driver.md) owns normalized-path locks, lossy
decoding and conversion of planned text spans back to bytes. Matching must
run against the locked preimage; it must not read the file independently.

## Decision

- The runtime matcher returns changes, match kind and level, and 1-based
  inclusive ranges. The exact pass reports all occurrences, including
  overlapping ones, and accepts a range if the caller has disambiguated
  them. A range must still select exactly one occurrence. Exact replacements
  retain equal line bodies even when they gain or lose a terminator. They
  also retain equal prefixes and suffixes of changed spans. At a new join,
  normalize a lone CR if it would otherwise fuse with a following LF.
  Whole-line exact deletions include their terminating newline. Matching
  and patch anchors exclude a leading UTF-8 BOM without deleting it or
  shifting spans.
- Fuzzy search stops at the first qualifying level and fails on a tie.
  Consistent indentation means replacing one common leading prefix while
  keeping each nonblank line's relative indentation. A pattern terminator
  anchors its last line end, including an unterminated EOF; it does not
  imply another empty line. At partial-line leniency the match still
  addresses whole lines: omitted fragments on a changed line are not
  implicitly copied. Changed lines use the indentation in the replacement.
  Repeated context is dropped only at the specified levels and only if a
  nonempty pattern remains.
- The line diff pairs equal pattern and replacement lines; those lines
  are not regenerated from the replacement. If the bounded diff declines
  a large input, aligned equal lines and a common suffix are still kept.
  File blank lines skipped during matching stay outside the edited spans.
  The driver applies only those spans, using the detected line ending for
  new text. Unchanged context can therefore retain mixed endings and
  invalid UTF-8. Both the matcher and unified diff use the pure line diff
  under `Galaxy.Base.Text`; the execution boundary does not change.
- The patch API accepts parsed groups and returns a single hunk plan.
  A context anchor starts its group's window. A candidate must end before
  an available next anchor; the next group resolves its actual anchor only
  after that candidate. Exact context text wins over trimmed equality.
  EOF anchors are strict relative to the active blank-line tolerance.
  Groups consuming only an insertion use the
  window start (EOF for an EOF group). EOF insertion separates lines only
  when the already-planned output needs a separator. At an unterminated EOF,
  cleanup removes only a generated terminator, not an explicit new blank
  line. The matcher retries without a final empty pattern line, then, if
  necessary, retries the hunk once in first match order. First match is used
  for sorting only; an ambiguous group cannot authorize a change. Identical
  patch lines do not count as a fuzzy fallback; the result exposes the
  highest fallback level.
- The options resolver takes the session options, resolved model policy,
  and flag snapshot. Callers resolve once per tool invocation and reuse
  that value across all entries or groups. The matcher takes only the
  resolved values. The resolver uses existing local profile data and the
  local-origin policy overlay, not model-name heuristics.
  Nonlocal profiles inherit `editMissFeedback: false`; the flag is used
  when the policy has no value. Invalid optional values are treated as
  unset by this seam.
- Feedback is structured (the original lines and range), not rendered by
  the matcher. Similarity uses sets of case-sensitive identifier and number
  tokens. Punctuation-only pattern lines do not contribute to the mean or
  the exact-line tiebreaker. The earliest window wins any remaining tie.

## Integration boundary

This slice does not register either tool or emit the tool results/telemetry.
The tool integrators own error rendering through the string catalog, guards
on displaying the already-read feedback, and `execute_tool` attributes.
The policy resolver honors an explicitly supplied provider override map,
but named provider rows do not yet decode that field. No additional
settings or provider schema is introduced in this slice.
