# ADR-0091: Model catalog record and metadata synthesis

- **Status:** Accepted
- **Date:** 2026-12-22

## Context

A provider model can have three different IDs: the selection ID users see,
the behavior ID Galaxy uses for policy and capabilities, and the native ID
sent on the wire. Catalog metadata must preserve these distinctions even
when providers publish incomplete or malformed records.

## Decision

- Keep a typed runtime record for catalog fields, separate from request
  identity. Read list entries independently: skip an invalid entry, discard
  only the malformed sub-object when possible, and ignore unknown fields.
  Undecodable property names invalidate the containing record or sub-object.
  Normalize adaptive thinking on the list boundary, using the canonical row
  for successful Ollama tag rewrites but retaining the requested version for
  nearest-version matches. Retain declared prices,
  billing and policy for future consumers; billing and policy are exclusive
  to GitHub Copilot catalogs, and plan usage has no token prices.
  Keep explicitly declared reasoning efforts as metadata; request policy
  separately determines which efforts can be sent.
- Synthesize a record from each configured provider model. Use the selection
  ID in the record and look up the behavior ID in the static catalog. An
  explicit `modelId` bridges differing spellings without changing the native
  `wireModel`. Ordinary lookup includes exact matches, Ollama tag rewrites,
  and the other established catalog matching rules.
- Use the static row's available metadata, then override it field by field
  with declared capabilities and explicit token limits. The explicit limit
  wins when both configuration forms declare it. Use a 200,000-token
  context default and no prompt limit where one is not known. Use a text-only
  default for unknown models; keep the local profile for unknown models on
  local endpoints. The local tier fallback is for models with no static row;
  a matched row without a tier stays unclassified unless overridden. Leave
  image media types and per-image byte limits absent when not declared.
- Resolve an explicit selection within its named provider only. A bare ID,
  including a slash when its first segment is not a provider name, selects
  the matching entry with the lowest provider ordering.

## Consequences

Catalog matching never adds a provider model or changes a wire ID. The
registry can supply records for configured models without a network call.
Endpoint discovery, discovery-specific normalization and routing, and
consumption of price, billing and policy data remain separate.

The runtime does not ingest catalog overlay files yet. When ingestion is
added, validate incoming row IDs before applying them: repeated overlay IDs
are invalid, a single matching built-in ID replaces its row, and duplicate
normalized versions are rejected against the merged set. Lifecycle dates
are display data; existing statuses and start/end ranges are retained.
