# ADR-0122: Anthropic Messages request content

- **Status:** Accepted
- **Date:** 2026-12-24

## Context

The canonical conversation keeps instruction segments, attachment parts, and
tool results in order. Anthropic Messages has distinct system and content
blocks, and uses the user role for tool results.

## Decision

- Keep leading instruction segments in top-level `system`. Dropped turns
  do not end that prefix. Keep later
  instructions in place only when the model declares the capability and
  every later instruction directly follows an emitted user or tool turn.
  Otherwise hoist all instructions in their original order. If a Messages
  endpoint rejects an actual inline instruction, retry once with all
  instructions hoisted. Until the rejection signal is specified
  ([question #426](https://github.com/intergalactive/galaxy/issues/426)), require
  HTTP 400, an `invalid_request_error`, and an explicit diagnostic about
  system messages not being accepted in conversation.
- Translate ordered parts without fetching URLs. Omit empty text parts from
  user turns, including the placeholder before an attachment-only prompt.
  Allow PDFs in tool results
  only when the planned route lists their MIME type. Default the document
  title to its filename, allow an explicit `file.title`, and emit citations
  only when enabled on the file ([question #421](https://github.com/intergalactive/galaxy/issues/421)).
  Use S06-084 and S06-085 when an attachment cannot be represented.
- Merge adjacent user turns only within the same tool-result category.
  With cache control off, join plain text with three line feeds. Keep blocks
  separate when caching is on. A marked compaction instruction joins the
  last tool result's content, or remains a user message if there is no
  preceding tool result.
- Consume private controls before the shared outbound JSON scrubber runs.
  The scrubber removes reserved metadata from request envelopes. It checks
  reasoning bookkeeping on the request and its conversation items, not inside
  caller-supplied output schemas, tool schemas, or tool arguments. Native
  tool inputs also stay opaque during canonical conversation serialization.

## Consequences

Request conversion depends only on canonical tool messages and parts, not on
the tool-result event projection. Assistant replay, tool declarations and
response conversion can build on this request path. Native advisor text and
automatic system cache marker placement and TTL are not implemented here.
