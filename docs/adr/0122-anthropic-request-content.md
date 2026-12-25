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
  instructions hoisted on the outgoing copy for that logical call. Require
  HTTP 400, an `invalid_request_error`, and an explicit placement diagnostic
  ([decision #426](https://github.com/intergalactive/galaxy/issues/426)).
  Every location in the diagnostic must name an emitted inline instruction
  or its top-level `role`, using the post-merge indexes. Tool and effort
  updates are not instructions. The turn loop owns the retry delay, vetoes,
  budget and cancellation; hoisting does not earn recovery credit or change
  future calls. Later retryable API and transport failures retain the hoisted
  request and use the same turn budget, including the configured slow-stream
  limit. Retries keep the logical call ID and the latest continuation, and
  receive fresh request and correlation IDs. A repeated placement rejection
  is terminal.
- Translate ordered parts without fetching URLs. Omit empty text parts from
  user turns, including the placeholder before an attachment-only prompt.
  Allow PDFs in tool results
  only when the planned route lists their MIME type. Default the document
  title to its filename. A string `file.title` overrides it, with an empty
  string suppressing the title. Emit citations only for `file.citations: true`
  or `{enabled: true}`. Keep both controls canonical, but omit them on other
  wires ([decision #421](https://github.com/intergalactive/galaxy/issues/421)).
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
