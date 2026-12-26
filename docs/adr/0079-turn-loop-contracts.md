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
  `[]`. One malformed entry rejects the whole list. A bad session option
  returns invalid params (`-32602`) and publishes nothing; an invalid setting
  reports an invalid value and is ignored.
  Settings writes preserve retry-list number tokens, so editing an unrelated
  key cannot make a rejected list take effect.
- `GALAXY_AGENT_ERROR_CODES_TO_RETRY` belongs to the CLI's session option
  builder, not the runtime's environment registry. The CLI maps it to
  `errorCodesToRetry` only if no explicit option is present. An empty or
  whitespace-only value counts as unset: the CLI sends no retry option, so
  the setting applies. Reject malformed comma-separated input rather than
  silently dropping entries.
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
  notation, as statuses or inclusive range bounds. Interpret `[start]` as
  `[start, 599]`. A null bound or descending range such as `[599, 500]` is
  malformed. Both the loader and the Draft 2020-12 settings schema reject
  descending ranges. The schema encodes their order with reusable status-bit
  checks, without editor-specific keywords.
- Keep provider result classifications and interruption reasons as internal
  labels. An abort before provider dispatch has no provider result class
  or provider failure telemetry. Connection and configuration failures
  are reported separately; see [ADR-0085](0085-turn-loop-and-cancellation.md).

These retry and pre-dispatch decisions were confirmed in
[#292](https://github.com/intergalactive/galaxy/issues/292).

The session publication and CLI option seams do not implement session RPCs
or dispatch retries themselves. The loop driver, session handlers, and CLI
session commands consume these seams separately.
