# ADR-0094: Anthropic Messages stream reduction

- **Status:** Accepted
- **Date:** 2026-12-22

## Context

The shared SSE parser frames events but cannot decide whether an Anthropic
message is complete or whether its tool arguments are safe to run. The same
stream also contains signed thinking blocks that must survive a native replay,
even when the user should not see the thinking text.

## Decision

- Reduce the six message and block events from the shared parser. Require
  `message_start` and `message_stop`, and resolve deltas against open provider
  block indexes. Block starts must be in ascending index order; gaps are
  allowed. Merge reported usage separately from canonical token arithmetic.
- Buffer tool input until block stop. After `message_stop`, check every
  assembled client tool call ID before running the shared argument checker.
  If any ID is missing or empty, fail the attempt without retry, appending
  the message, or dispatching siblings. A stream that never finalizes still
  follows incomplete-stream recovery.
  Keep failed calls in the assistant history with cleared arguments and a
  precomputed tool result; only the separately returned runnable calls can be
  dispatched. A missing or empty tool name with a valid ID becomes
  `invalid_tool_call` before truncation is considered. At an output-token or
  context-window limit, a named unclosed call or a terminal named call whose
  input needed a closing delimiter becomes a truncation failure. An exact
  interruption sentinel also blocks a terminal call with no input or any
  repaired input, even on a non-length stop. Without the sentinel, missing
  input alone does not imply truncation. Non-length suppression is stored
  on the call and excludes it from completion matching without reporting
  truncation. A closed call whose input could not be repaired keeps its
  failure; the event records a null function argument with redacted original
  input and parser detail so replay can restore the original failure without
  treating it as executable. Read
  [#331](https://github.com/intergalactive/galaxy/issues/331)
  conservatively: for terminal-call detection, ignore the exact interruption
  sentinel even if progress display is disabled.
- Delay thinking output only while it could still be the interruption
  sentinel. Keep the sentinel in native ordered content but omit it from
  display and the derived reasoning text. Assemble thinking and signatures
  from raw JSON fragments and decode thinking separately for display.
  Decode text, thinking, and client and server tool-input deltas as UTF-16
  code units so surrogate pairs can span provider fragments.
  Preserve signed bytes during history and request serialization, and
  retain ordinary tool placement in the ordered content. If event redaction
  changes a thinking block, discard the native envelope rather than replaying
  the altered block with its original signature. Copy untouched
  block members as raw JSON, and allow for response wrappers when parsing
  assembled blocks so they do not impose a lower tool-input depth limit.
  Use the runtime record limit for event validation, redaction, and replay
  so the event wrappers do not reduce that tool-input limit either.
  When history tool IDs are remapped, replace only their values in the
  matching native client tool blocks, including in the raw reasoning envelope written
  to history, so calls still match their results after reload.
- Derive the canonical cache creation lifetime (`5m`, `1h`, or `mixed`) from
  positive counts in `usage.cache_creation`. Assume `5m` only when the
  breakdown is absent and the aggregate cache creation count is positive.
  Leave the lifetime absent when no cache was written; do not include it in
  `providerReportedUsage`. Map `usage.output_tokens_details.thinking_tokens`
  to canonical reasoning tokens and `providerReportedUsage.reasoningTokens`
  without adding them to the reported output total. Do not infer missing
  provider counts or include advisor iteration accounting
  ([#332](https://github.com/intergalactive/galaxy/issues/332)).

## Alternatives considered

Parsing each tool fragment independently would fail for valid JSON split
across deltas. Streaming every fragment of progress immediately would make
the interruption sentinel impossible to suppress without retracting output.

## Consequences

EOF cannot promote a partial response to a completion. Text and tool deltas
remain incremental; thinking is delayed only while it could still be the sentinel.
Advisor lifecycle and pause/resume are separate work.

## Update — 2026-12-24 (UTC)

Join text and thinking surrogates within each open block, including its initial
string, before sending complete scalars to the shared chunk builder. This
prevents interleaved blocks from consuming each other's pending code units.
Repair any still-pending surrogate when its block closes, without counting
another token event. Use the same decoded text for the canonical response, but
keep the raw thinking and signature fragments for native replay.

Persist the normalized finish reason, any supplied refusal, and positional
tool-request metadata on the assistant event
([#419](https://github.com/intergalactive/galaxy/issues/419)). Missing names
stay empty in the event; the original arguments are diagnostic text subject
to normal redaction, never executable input. Only explicitly filtered
responses without text or calls use the refusal or S18-057 as content.
Append that text after any native thinking blocks so native replay retains it
without changing the original thinking or signature.
