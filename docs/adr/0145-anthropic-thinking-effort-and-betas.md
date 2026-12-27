# ADR-0145: Resolve Anthropic thinking and betas at request construction

- **Status:** Accepted
- **Date:** 2026-12-26

## Decision

Resolve `max_tokens` in request order (explicit override, request options,
model cap, 8,192). Resolve Claude caps and manual budgets from the model ID,
not its configuration slot, and apply the server clamp to the model cap
where specified. Select the first matching thinking row before serializing
temperature and `output_config`, keeping structured output compatible with
effort. A zero-token cache keep-alive does not enter the generation table.
In the disabled-thinking row, leave absent effort unset and cap explicit
`xhigh` or `max` effort at `high`.

Validate configured output limits at provider registration. Zero in capability
limits means absent; invalid catalog output limits are also absent. Only
look up the server limit for models whose policy permits a server clamp.

Keep the signed tool-result safeguards from ADR-0132 when using manual
thinking. Omit manual thinking if the last assistant turn has a tool call
without a leading thinking block. The builder explicitly registers a beta
only when it writes the corresponding thinking field. The dispatcher joins
those registrations and owns the version and beta headers.

[Anthropic rejects forced tool choice with manual thinking][tool-choice].
On models that support forcing, preserve the forced choice and omit
default-only manual thinking. Reject an explicit request for both locally
with S06-093. `auto` and `none` do not change thinking selection.

The session can record a confirmed block-binding rejection per provider and
wire model. Spec 06a §11.3 does not identify the provider error that confirms
such a rejection, so automatic classification and retry are not implemented.

## References

- Spec 06 §6.3.1, §6.3.2, and §6.3.3.
- Spec 06a §11.1, §11.2, and §11.3.

[tool-choice]: https://platform.claude.com/docs/en/build-with-claude/thinking/reference/tool-use#tool-choice
