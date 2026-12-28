# ADR-0188: Post-tool result publication

- **Status:** Accepted
- **Date:** 2026-12-28
- Slice: P03.86

## Decision

Prepare tool starts from each redacted assistant chunk before the turn hands
off to dispatch. Commit each chunk and its starts in request order under one
writer admission, with one cancellation check before the batch is published.
Invalid and precomputed requests take the same path as executable requests.
The start reports the already-redacted assistant arguments, not a second
parse of raw provider input. `shellToolInfo` describes the invocation, not the
tool definition (03 §5.4, 08 §7.10). Leave it absent until the per-command
analyzer can supply the write-redirection flag (P05.08; 09a §5.6) and
possible paths (P05.09–P05.11; 09a §7); see
[#661](https://github.com/intergalactive/galaxy/issues/661).

The tool-phase callback prepares the internal message and completion receipt
before admitting them as one pair against turn abort. The owner receives the
admitted pair in one synchronous callback and records or enqueues the message
before the receipt. The sequencer still owns completion-order acceptance and
call-order message assembly. On post-processing failure, the callback's
current envelope becomes a failure
placeholder. It keeps the call identity so replay can pair it, but does not
expose the unfinished result. The sequencer still drains other accepted work
and propagates the original error. Settle accepted edits with the owner
independently of publication. Publish only withheld placeholders on the
failure drain and no results after a turn abort. P03.87 connects this boundary
to the turn's conversation and request-refresh logic.

Native shell identity is restored after result rewriting. Model-facing
images are retained across non-vision turns, and the request builder applies
vision gating and the request-wide cap without mutating that retained result.
Anthropic nests usable images in the tool result; Chat relocation remains
separate. The callback bounds base64 decoding and checks framing in both inline
representations, including PNG chunk CRCs. External references are checked
without fetching.
Per 06 §19.3, the attachment pipeline owns decoding and re-encoding; its
production backend is P08.05; see
[#660](https://github.com/intergalactive/galaxy/issues/660). Until then,
oversized images are withheld unless the caller supplies a resizer.

Progress, shell output, external completion and tool-set invalidation are
ephemeral. External requests and start/complete receipts are durable. Reads
accept older external requests containing only `requestId`; new writes also
require `sessionId`, `toolCallId` and `toolName`. Image diagnostics are
internal and ephemeral. Publication uses the generated catalog allowlist
rather than matching event prefixes.

The ownership benchmark uses the production publication callback with
in-memory sinks. It adds no PR workload. The nightly pinned job records time,
allocation and cold start, but this workload is report-only until results
from a reproducible pinned run are reviewed and committed. No values were
seeded; the approved 10% p50 and 15% p95 tolerances remain registered.
