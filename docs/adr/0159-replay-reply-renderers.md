# ADR-0159: Render replay replies through wire-specific leaves

- **Status:** Accepted
- **Date:** 2026-12-27

## Decision

Replay matches canonical requests. A registry selects the reply renderer by the
live wire ID. A wire with no registered renderer has no replay support. The
Anthropic leaf emits Messages SSE, a buffered Messages response, or an HTTP
error. It uses the live wire model and gives each successful reply a new message
ID, including when the provider uses message threads.

The caller supplies conversation-scoped call ID state and the reverse mappings
from matching the current request. Generated call IDs persist across turns.
Agent aliases expand only in the top-level ID fields of `read_agent` and
`write_agent` arguments, not in ordinary text.
Text and reasoning deltas contain at most 64 UTF-16 code units without splitting
a surrogate pair. Each tool call has one argument delta. Recorded usage drives
the input and output counters and optional cost; thinking summaries carry no
signature.

## Consequences

Replay can exercise the same SSE decoder and Anthropic stream reducer as live
calls. The renderer does not dispatch requests; the transport integration is
described in [ADR-0165](0165-replay-proxy-in-the-model-transport.md). Other wire
leaves can register independently.
