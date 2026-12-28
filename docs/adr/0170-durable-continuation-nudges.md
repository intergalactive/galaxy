# ADR-0170: Durable continuation nudges

- **Status:** Accepted
- **Date:** 2026-12-27

## Context

A continuation prompt stays in the model conversation after a truncated or
reasoning-only response. Rebuilding it from a trigger would let a wording
change alter resumed requests, and exposing it as a user event would make it
look like the person sent another prompt.

## Decision

Record the rendered prompt as a durable, internal `session.context_message`.
Keep `kind` open for readers and append the recorded content in event order.
A receipt does not count as an original user prompt. A replacement receipt
applies to the immediately preceding assistant message; contiguous assistant
chunks with that same non-empty API call ID belong to the same response.
With a missing or empty call ID, remove only the immediately preceding
message. Do not remove tool calls in this reasoning-only recovery path.

At acceptance, S18-025 specified a prose contract, not a verbatim paragraph.
The catalog owned one exact rendering for new receipts while canonical
wording was still open. The paragraph uses the literal S18-024 as its final
sentence. The S18-027 builder lives beside the model-facing tool-result
projection, outside system prompt assembly and tool planning. It uses the
catalog template and accepts the saved path and original byte count without
writing files. Its preview label uses the active profile's plain UTF-16 head
limit.

**2026-12-27 update:** [The wording decision](https://github.com/intergalactive/galaxy/issues/611)
adopts the existing paragraph as the exact S18-025 catalog literal. The
writer recognizes only that entire paragraph by ordinal equality, without
trimming. Replay still uses the stored content and replacement flag, even
if the stored wording differs from the current literal.

## Consequences

Live and replayed requests use the same reducer and recorded text. Older
readers skip the new internal receipt. The continuation classifier will emit
receipts in P03.58; the caller that spills tool output will use the renderer
in P03.102. Other context kinds can add placement rules in their own slices.
