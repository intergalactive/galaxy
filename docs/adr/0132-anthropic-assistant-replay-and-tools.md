# ADR-0132: Anthropic assistant replay and tool choice

- **Status:** Accepted
- **Date:** 2026-12-25

## Context

Anthropic Messages reuses signed thinking blocks on later calls, including calls
after a tool result. The durable assistant event retains a provider-tagged
envelope, but ordered replay is only safe when the recorded blocks still match
the projected message. The request mapping does not define that comparison.

## Decision

- Replay native `orderedBlocks` verbatim only if their text and client tool-use
  blocks match the canonical sequence: text in order, then calls in order.
  Compare untrimmed text, tool IDs, names, and JSON inputs. Native thinking and
  server blocks do not count as canonical text or calls. An empty canonical
  content string is equivalent to null. If the projection loses a text
  boundary or an interleaving, do not guess it.
- On a mismatch, retain only the valid leading run of thinking blocks from
  the ordered sequence, or from `blocks` when there is no ordered sequence.
  Then write canonical text with trailing whitespace removed and canonical
  calls as `tool_use`. Skip empty messages. Ignore foreign reasoning and never
  treat an opaque string as an Anthropic signature. A model-change event that
  explicitly invalidates reasoning drops provider-bound envelopes from the
  projected history, including when rebuilding from events.
- When the wire requires consecutive assistant turns to merge, rebuild each
  signed turn in the merge from canonical text and calls. Preserve their
  order without moving signed blocks into the new message. With manual
  thinking enabled, do not rebuild a signed tool turn: move its complete
  run of matching results before intervening plain assistant text on the
  outgoing copy, as in canonical tool-pair repair, when a following user turn
  keeps the moved text from becoming a trailing assistant prefill. This
  preserves the original signed turn and puts its results immediately after
  it. If a required merge would still absorb a signed tool turn, or pair
  repair has already left trailing plain assistant text after its results,
  fail with a non-retryable configuration error before sending. Do not
  disable manual thinking to make the request sendable.
- Model projection normally emits paired results next to their calls.
  Since requests can supply their own messages, validate the final manual
  thinking turns as well: each signed client tool call needs exactly one
  result in the leading result blocks of the immediately following user
  turn. Reject invalid pairs locally rather than moving a result across user
  text during conversion.
- Convert canonical client tools to Messages definitions. A free-form tool
  becomes a function with one required string `input` (S08-050). The converter
  does not create hosted tools or a server-side tool-search definition.
- Before omission or conversion, validate the original forced choice against
  the resolved behavior and wire model IDs and projected callable tools.
  Verify the converted choice and offer before dispatch. Reject unsatisfiable choices
  with S06-093; do not send, retry, or substitute `auto`. Fable 5.1/5.2,
  Opus 5.5, and Sonnet 5.5 cannot honor forced choices, including via catalog
  aliases. On Messages, canonical `required` maps to `any`, and both named
  function and named custom choices map to `tool`.

## Consequences

Signed blocks that qualify for replay retain their original JSON bytes.
Changes to canonical text or tool inputs cannot silently reintroduce stale
client content. An explicit false parallel-tool hint applies only to `auto`,
`any`, or a named `tool`, and only when the wire body has tools.

## Open questions

- [#510](https://github.com/intergalactive/galaxy/issues/510) tracks defining
  when `orderedBlocks` still matches the canonical message.
