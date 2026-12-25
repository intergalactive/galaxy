# ADR-0087: Conversation Event Projection

- **Status:** Accepted
- **Date:** 2026-12-22

## Context

Live conversations and replay must agree without storing a second chat
transcript. Timeline text, model-facing prompt text, and attachment metadata
belong to the same event, but serve different readers.

## Decision

- Add the three conversation leaves through the additive event map, without
  changing the stable dispatch schema. Generate the attachment DTO as a closed
  `type` union. An unknown attachment skips its containing record on load; a
  frozen tagged-file line and an asset ID on the same entry are invalid.
- Fold durable events into immutable conversation state as they are recorded.
  Compute projection changes for the whole emission before committing any
  records. Replay validates durable observations, including internal binary
  assets, before folding the same state transitions in log order. Internal
  records are not exposed through public classification. System/developer
  slots, original instructions, and human approval evidence are separate from
  chat. Segmented system blocks replace invalid UTF-16 escapes before use.
  Child events cannot change root chat; asset and permission-recovery
  observations may update shared state and retain their durability across a
  child-to-root bridge.
- Root user messages may supply approval evidence only when `source` is
  absent, exactly `user`, or starts with `command-` or `schedule-`. A present
  empty, invalid, or unknown source never supplies evidence, including on replay.
  Host emission records a source string that cannot be decoded as empty,
  rather than repairing it into a potentially eligible label.
- Writers put only prompt text in `transformedContent`. They persist each
  rendered tagged-file line on its attachment and record native document
  negotiation separately. Live projection rejects an exact, standalone
  attachment suffix derived from the effective prompt's structured
  attachments, even if it is followed by whitespace; replay replaces that
  suffix with its own rendered block.
  Inline markup remains prompt text. The reducer never reads a path. When
  no frozen information exists, a legacy attachment falls back to `* <path>`
  and contributes no image or document part.
- Send admission uses the stricter `SendAttachment` union in
  [the schema](../../schema/session-events.schema.json), without tightening
  validation of already-recorded events. It retains unrecognized members of
  known variants and does not require runtime-produced attachment metadata.
  If a session reference has no label, admission freezes the referenced
  session's current name or, if unavailable, its ID. Replay renders that
  recorded label without looking up the referenced session.
- Persist arguments as JSON values for function calls and strings for custom
  calls. Interrupted replies never project tool calls; their trailing
  whitespace is distinct from the main text. Keep provider reasoning
  envelopes intact in canonical history, not in public model-independent
  fields. An envelope without `blocks` has an empty parsed block list,
  while its original representation remains unchanged. Chunks with different
  retained reasoning envelopes do not coalesce.
- Canonical history writes opaque provider JSON without decoding it. When
  arguments or extension payloads need compact JSON, remove only whitespace
  outside strings so escape sequences remain intact.

## Alternatives and consequences

Storing both live chat and the event log would introduce two authorities.
Reading attachment paths during projection would make replay depend on files
that may have changed or disappeared. Durable events remain authoritative,
and future emitters are responsible for freezing information the reducer
cannot obtain. Older records without frozen lines cannot restore historical
file counts.
