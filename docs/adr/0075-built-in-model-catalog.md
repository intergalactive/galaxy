# ADR-0075: Built-in model catalog

- **Status:** Accepted
- **Date:** 2026-12-22

## Context

Provider configuration needs consistent model metadata without making a network
request. The runtime also needs a common baseline for future model selection and
provider-specific capabilities.

## Decision

- Embed one text resource and parse it once into immutable rows and indexes.
  The hand-written reader requires no generated serializers or dynamic code.
  List membership, lifecycle references (including redirects), and aliases
  must point to rows. Aliases retain their published spelling and compare
  ordinally; each row also exposes its aliases.
- Derive prompt limits for Anthropic, OpenAI and Google, except for the five
  explicit overrides. Derive tiers from model lines and retirement status.
  Configuration warnings now read this baseline; endpoint hints never change
  the configured wire.
- Keep enumerated efforts, no setting, fixed reasoning, and vendor fallback
  distinct. A vendor ceiling applies on the matching hosted provider or when
  a gateway identifies the vendor. Pre-reasoning GPT generations never get a
  ceiling. Provider-declared capabilities, richer lookup and model availability
  are handled separately.

## Conservative choices

- Preserve the explicit prompt limits and partial limit cells in the other
  vendors' rows; do not extend the subtraction rule to those rows. A row with
  all limits absent is metadata only. A partial row exposes the limits it
  has without inferring the missing values.
- Keep the explicitly classified Qwen and Gemma rows despite the general
  rule that other vendors' rows have no tier. Do not assign a tier to the
  rolling `chat-latest` row or the open-weight GPT-OSS rows.
- Preserve lifecycle dates and redirects without evaluating the current date
  or changing a model id. The Claude 3 retirement span is a group range, not
  an exact date for each id; undated Gemini redirects remain undated.
- Use an explicit Responses flag for the configuration warning, even if the
  row lists endpoints. Otherwise treat an endpoint list with Responses but
  no Chat Completions as a preference; use the GPT generation rule only if
  there is no endpoint list.

## Open decisions carried forward

- **C7:** Opus 4.5 retains no effort setting. Whether to send effort alongside
  its thinking budget remains open.
- **C9:** `gpt-6.2-astra` remains ineligible as an automatic default.
  `gpt-6.1-sol` is still the first OpenAI default candidate when available.
- **C18:** Galaxy's endpoint, Responses, effort-default, ranking and vendor
  fallback choices remain provisional. The xAI, Moonshot AI, DeepSeek, Qwen,
  Gemma 4, Llama and Mistral rows remain unverified. The GPT-6.2 rows exclude
  `none`; their exact effort lists beyond that remain unverified.
