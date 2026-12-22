# ADR-0079: Turn-loop configuration and state

- **Status:** Accepted
- **Date:** 2026-12-22

## Context

Create and resume need the same retry configuration. The turn driver also
needs a closed attempt result and a way to carry continuation state forward
without putting it in the session transcript. It builds on the
[feature flag resolver](0019-launch-configuration-and-feature-flags.md),
[settings layers](0056-settings-precedence-and-layers.md), and
[event emission](0073-live-event-emission-and-message-completion.md).

## Decision

- Resolve the loop configuration before publishing a session. An explicit
  `errorCodesToRetry`, including `[]`, replaces the registered
  `service.agent.retryPolicy.errorCodesToRetry` setting, which defaults to
  `[]`. A bad session option returns invalid params and publishes nothing;
  malformed settings use the existing settings diagnostics and fallback.
  Settings writes preserve retry-list number tokens, so editing an unrelated
  key cannot make a rejected list take effect.
- `GALAXY_AGENT_ERROR_CODES_TO_RETRY` belongs to the CLI's session option
  builder, not the runtime's environment registry. The CLI maps it to
  `errorCodesToRetry` only if no explicit option is present.
- Use five ordinary retries and one shared credit per turn, available for
  request-changing recovery after the ordinary budget is spent. The rate
  limit policy uses a base of 5 seconds, an extra of 1 second, and growth of
  2. A delay above 180 seconds (60 on `responses`) is outside the budget,
  even when a credit is available.
- Default `streaming` to false and `allowMultipleToolCalls` to true. Use the
  existing feature flag catalog for `STREAM_INTERRUPTION_RECOVERY` and
  `REASONING_EXHAUSTION_RECOVERY`, both off by default. Populate terminal
  tools from the selected tool metadata when resolving an actual turn.
- Keep attempt outcomes and failed runs closed and internal. Preserve both
  the credential-refresh and processor-request-change signals. An exhausted
  run retains its exact final retry outcome (API or non-API), retry count,
  and total wait; a final non-API failure does not carry stale API data.
- Pass the immutable continuation state to the next turn. Recompute the
  retry-budget flag there while carrying the continuation and interruption
  data. This is an in-memory handoff, not a persisted format.

## Conservative choices

- Accept integral JSON numbers from 100–599, including decimal and exponent
  notation, as statuses or range bounds. Interpret `[start]` as `[start, 599]`.
  Reject a null bound, a descending range, or any malformed entry rather
  than applying a partial list.
- Treat a set but blank CLI variable as an explicit empty list. Reject
  malformed comma-separated input rather than silently dropping entries.
- Keep provider result classifications and interruption reasons as internal
  labels. An outcome before provider dispatch can have no provider result
  class.

The session publication and CLI option seams do not implement session RPCs
or dispatch retries themselves. The loop driver, session handlers, and CLI
session commands consume these seams separately.
