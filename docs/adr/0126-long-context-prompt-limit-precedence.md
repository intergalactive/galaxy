# ADR-0126: Long-context prompt limit precedence

- **Status:** Accepted
- **Date:** 2026-12-24

## Context

06 §17.2 gives the configured long-context limit precedence over the behavior
model's static value. 06 §14.10 permits the GitHub Copilot catalog to supply
a limit ahead of the static table. [Issue #470](https://github.com/intergalactive/galaxy/issues/470)
settles conflicting catalog values and explicit `null` in configuration.

## Decision

For a supported `long_context` selection, use the first positive limit:
the configured `capabilities.limits.max_long_context_prompt_tokens`,
the normalized GitHub Copilot catalog limit, the behavior model's static tier
limit, or the ordinary prompt limit. Configured values must be whole numbers
from 0 through 4,294,967,295 (06 §14.4), including values supplied by the SDK.
Omission or zero skips the source; explicit `null` is invalid.

Only the GitHub Copilot catalog reader normalizes a tier limit. It takes the
first valid positive value from `capabilities.limits.max_long_context_prompt_tokens`,
then `billing.token_prices.long_context.max_prompt_tokens`. The capability wins
in either numeric order. Unusable values fall through. Budget resolution reads
the normalized value, not billing metadata.

Substitute before output reservation and applicable caps (06 §17.2, 07 §8.1).
Tier support and default selection do not depend on the presence of a limit.
A reported served window constrains the budget only when the check is on, not
in shadow mode (06 §15.1). Resolve the prompt fallback without the served window
so applying the cap cannot increase the budget.

## Alternatives Considered

Putting the catalog exception above configuration would bypass the explicit
override. Putting it below the static value would contradict the Copilot
catalog's field-by-field precedence over the static table.

## Consequences

06a §5.1 has no built-in static tier values today. Do not copy the ordinary
prompt limit or context window into the static tier field, or infer a tier
limit from any other pricing data.
