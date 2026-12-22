# ADR-0077: Model catalog lookup

- **Status:** Accepted
- **Date:** 2026-12-22

## Context

Provider model IDs do not always use catalog spelling. Metadata lookup should
recognize equivalent IDs and older siblings without changing the model sent
to the provider or treating inherited limits as provider-declared limits.

## Decision

- Try the exact row, a legacy alias, the nearest eligible version, a Claude
  identity match, and finally an Ollama tag rewrite. The rewrite requires a
  nonempty name and tag separated by exactly one colon, never rewrites `latest`,
  and only retries exact rows and explicit aliases.
- For OpenRouter, strip the variant and vendor prefix before searching and
  skip the Ollama rewrite. Leave the configured model ID unchanged.
- Exclude `gpt-4` and excluded rows from nearest-version matching, not from
  exact lookup. Match the family, major version, and variant, and never
  inherit a newer minor. Keep an exact-only query for metadata that must not
  be inherited.
- Use full lookup for endpoint preference and reasoning effort metadata.
  To suppress the missing-limits warning, require a row with limits via an
  exact lookup, an explicit legacy alias, or a Claude identity match. Nearest
  versions and rewritten tags only supply fallback metadata.
- A Claude identity requires the same family, version, and fast flag. Dates
  must be valid calendar dates and cannot occur with `-fast`. For refusal
  fallback, honor an exact row; otherwise require all matching identity rows
  to agree, including rows that have no fallback. Policy data and the request
  retry remain separate from lookup.

## Conservative choices

- Treat an omitted minor as zero. For equally near versions, pick the first
  ID in ordinal order.
- For multiple Claude identity rows, prefer undated rows, then spellings
  without a dashed minor, then ordinal ID order. Existing exact rows and
  explicit aliases still take precedence. Claude family names are one
  nonempty segment; older version-first spellings use explicit aliases.
- Keep explicit legacy aliases eligible for the limits warning, as before:
  they name a particular catalog row rather than inheriting another model's
  limits. For refusal fallback, an explicit alias target must also agree with
  any Claude identity matches.

## Fast-variant example

`claude-opus-4.8-fast` already has an exact catalog row. The negative match
means it must never resolve to the non-fast `claude-opus-4.8`, not that lookup
should reject the fast ID. The exact fast row therefore wins, and a dashed
alias still has to match a row with the fast flag.
