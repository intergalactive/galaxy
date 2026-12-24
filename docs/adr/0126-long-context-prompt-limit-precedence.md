# ADR-0126: Long-context prompt limit precedence

- **Status:** Accepted
- **Date:** 2026-12-24

## Context

06 §17.2 gives the configured long-context limit precedence over the behavior
model's static value. 06 §14.10 permits GitHub Copilot's catalog to supply
this limit from `billing.token_prices.long_context.max_prompt_tokens`, and
puts Copilot catalog values ahead of the static table.

## Decision

For a supported `long_context` selection, use the first positive limit:
the configured `capabilities.limits.max_long_context_prompt_tokens`,
the GitHub Copilot catalog's long-context billing limit (that provider type
only), the behavior model's static tier limit, or the ordinary prompt limit.
Validate configured values as whole numbers in the unsigned 32-bit range
(06 §14.4); zero is absent for resolution. Keep the validated override separate
from discovery metadata. A discovered capability is not a budget source; only
the Copilot billing field is eligible under the catalog exception.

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
