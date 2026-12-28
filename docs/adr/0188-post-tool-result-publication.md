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
parse of raw provider input. Per [#661](https://github.com/intergalactive/galaxy/issues/661),
P03.86 takes an optional hint for the individual shell invocation, never
from the tool definition (03 §5.4, 08 §7.10). P05.11 owns wiring the analyzer
and its event-order golden. Until then, omit `shellToolInfo`, not the start.

The tool-phase callback prepares the internal message and completion receipt
before admitting them as one pair against turn abort. The owner receives the
admitted pair in one synchronous callback and records or enqueues the message
before the receipt. The sequencer still owns completion-order acceptance and
call-order message assembly. On post-processing failure, the callback's
current envelope becomes a failure placeholder. It keeps the call identity
so replay can pair it, but does not
expose the unfinished result. The sequencer still drains other accepted work
and propagates the original error. Settle accepted edits with the owner
independently of publication. Publish only withheld placeholders on the
failure drain and no results after a turn abort. P03.87 connects this boundary
to the turn's conversation and request-refresh logic.

Per [#628](https://github.com/intergalactive/galaxy/issues/628), durable
completions with usable references retain the names-only array
in emission order, including repeats, and the string fallback even on a
failed result. Live messages and replay use the same name rules without
consulting today's tool catalog. Missing or unusable references leave text
and binary projection unchanged (03 §5.4 and §8.2). P03.84 already shipped
the optional field without the experimental marker. This change keeps the
existing schema stability: lowering it on a published durable field is a
non-waivable compatibility failure.

Native shell identity is restored after result rewriting. Model-facing
images are retained across non-vision turns, and the request builder applies
vision gating and the request-wide cap without mutating that retained result.
Anthropic nests usable images in the tool result; Chat relocation remains
separate. The callback bounds base64 decoding and checks framing in both inline
representations, including PNG chunk CRCs. External references are checked
without fetching. Per [#660](https://github.com/intergalactive/galaxy/issues/660),
P08.05 owns production resizing through the shared attachment backend and its
end-to-end test (06 §19.3). P03.86 uses an injected resizer for validated
oversized inline images in either representation and revalidates the output.
Without that resizer, or if its output is invalid or still oversized, the
image is withheld.

Progress, shell output, external completion and tool-set invalidation are
ephemeral. External requests and start/complete receipts are durable. Reads
accept older external requests containing only `requestId`; new writes also
require `sessionId`, `toolCallId` and `toolName`. Image diagnostics are
internal and ephemeral. Publication uses the generated catalog allowlist
rather than matching event prefixes.

**Owner decision (2026-12-28):** `post_tool_use_result_ownership` runs only
in the nightly pinned job because CI compute is scarce. This supersedes
P03.86's “pull-request runs report only” bullet: PRs do not run the benchmark.
PR runs may be added later if more compute becomes available.

The benchmark uses the production publication callback with in-memory sinks.
The pinned job records time, allocation and cold start. It reports without
enforcing until a matching reproducible pinned baseline is reviewed and
committed; then it enforces the registered 10% p50 and 15% p95 tolerances.
No baseline values were seeded.
