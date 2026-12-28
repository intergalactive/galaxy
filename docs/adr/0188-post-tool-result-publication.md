# ADR-0188: Post-tool result publication

- **Status:** Accepted
- **Date:** 2026-12-28
- Slice: P03.86

## Decision

Project tool starts from the committed assistant chunks, before the turn hands
off to dispatch. Each chunk's starts follow that chunk in request order.
Invalid and precomputed requests take the same path as executable requests.
The start reports the already-redacted assistant arguments, not a second
parse of raw provider input.

The tool-phase callback emits the internal message before the completion
receipt. Both sinks are synchronous and may enqueue records; the sequencer
still owns completion-order acceptance and call-order message assembly. On
post-processing failure, the callback's current envelope becomes a failure
placeholder. It keeps the call identity so replay can pair it, but does not
expose the unfinished result. The sequencer still drains other accepted work
and propagates the original error. The publication callback also withholds
unprocessed siblings during that drain; it publishes nothing after a turn
abort. P03.87 connects this boundary to the turn's
conversation and request-refresh logic.

Native shell identity is restored after result rewriting. Model-facing
images are retained across non-vision turns, and the request builder applies
vision gating and the request-wide cap without mutating that retained result.
Anthropic nests usable images in the tool result; Chat relocation remains
separate. The post-processing callback validates the encoded binary and
accepts a model-specific image resizer. The shared decoding and re-encoding
backend is owned by the attachment pipeline's image-processing work.

Progress, shell output, external completion and tool-set invalidation are
ephemeral. External requests and start/complete receipts are durable.
Diagnostics from image preparation are internal and ephemeral. Publication
uses the generated catalog allowlist rather than matching event prefixes.

The ownership benchmark uses the production publication callback with
in-memory sinks. PRs report time, allocation and cold start. The pinned job
records the same series and applies the 10% p50 and 15% p95 tolerances when a
reviewed baseline for its runner is present.
