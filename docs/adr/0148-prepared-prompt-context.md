# ADR-0148: Session-local prepared prompt context

- **Status:** Accepted
- **Date:** 2026-12-26

## Context

Spec 07 §4.1 requires the system prompt and model tool list to remain byte-stable
when preparation inputs do not change. Spec 03 §5.3b records the prompt in system
context once per run, not once per model attempt or turn.

## Decision

- Capture the implemented session and run inputs at the start of the run. Read
  `PATH`, the platform home key, and `GH_HOST` through registered knobs only.
  Neither clock nor interaction ID participates in prompt preparation. Input
  capture stays outside the pure assembler boundary.
- SHA-256 hashes UTF-8 canonical JSON: object keys sort ordinally, array order is
  retained, number spellings are normalized without rounding, and values retain
  the runtime JSON depth limit. The cache belongs to the session's turn driver.
- Fingerprint the effective model family and both session and per-model prompt
  configuration. Bind the run's requested model (or the session default) once
  and share that provider offering with inference. Its config
  takes precedence for append text (spec 07 §4.8.2). Ordered append blocks are
  joined with blank lines; cache layout and replace mode remain deferred.
- Fingerprint the registered redaction set's revision. At publication, use one
  snapshot to redact dynamic values before rendering and to filter the event.
  The model receives the recorded content. Only the runtime-authored event
  role is exempt; content and metadata are filtered.
- Cache the assembled message, empty tool list and recorded variables together.
  Emit a fresh `system.message` after the primary message and before the first
  assistant turn, even on a cache hit. The existing generated event contract
  and system-context reducer are used without widening the wire shape. Omit
  `gitCommitTrailer.coauthor` until a validated session option supplies it
  (spec 18 §10.1).

## Limits

Tool composition, provider cache-block layout and cold-resume behavior remain
with their owning slices. Spec 03 §5.3b names `promptVersion` but does not
define how it is assigned; this implementation leaves the optional field unset.
