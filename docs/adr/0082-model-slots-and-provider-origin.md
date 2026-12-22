# ADR-0082: Model slots, client capabilities, and provider origin

- **Status:** Accepted
- **Date:** 2026-12-22

## Context

The behavior model ID, the model sent on the wire, and the provider endpoint
answer different questions. A model can have its own policy without being a
configuration slot. An OpenAI-compatible endpoint can be remote without being
run by OpenAI.

## Decision

- Resolve a model-entry slot from the behavior ID, the configured model family,
  the nearest catalog version, or a Claude alias, in that order. Try a nearest
  version only when there is no exact row. `--model-family` takes precedence
  over `service.agent.modelFamily` in named configuration sources.
  Repository settings, session options, and client or machine policy cannot
  supply this slot key.
- Use a vendor default on the matching hosted provider or when the gateway
  identifies the vendor. An uncatalogued ID with a known vendor prefix gets
  the local slot off that vendor's endpoints, including on another vendor's
  hosted endpoint. An unrecognized prefix on a hosted provider gets the
  default slot. Classify the endpoint once per provider from its type and base URL.
  For an `openai` provider over HTTPS, the exact host `api.x.ai` is xAI and
  `api.moonshot.ai` or `api.moonshot.cn` is Moonshot AI. Uncatalogued IDs
  with a matching prefix receive the vendor's default and effort ceiling
  ([#299](https://github.com/intergalactive/galaxy/issues/299)).
- A slot never replaces a catalog match's policy, system-message profile,
  overlays, or output cap. Prefer the exact row; otherwise use the row found
  by legacy alias, nearest version, Claude identity, or Ollama spelling.
  Claude identity candidates must agree on a refusal fallback
  ([#291](https://github.com/intergalactive/galaxy/issues/291)).
  Derive wire capabilities separately from the slot, the effective policy
  where required, and the behavior ID for explicit caching.
  Keep hosted search and `text` on the Responses wire. Start `text` with the
  model-entry profile, add the converter's format, and apply session
  verbosity last. Host tool overrides replace the
  entire policy override map, including when the supplied map is empty.
- Mark managed local providers `local_managed`. Mark OpenAI-compatible
  providers `local_user` only for loopback hosts or an explicit `serverKind`.
  Mark the rest `remote_user`. Origin classification does not change routing
  or enforce a local data boundary.

## Alternatives considered

Reusing profile flags for capability decisions would conflate policy inheritance
with wire support. Inferring origin from the policy slot would mark remote
OpenAI-compatible endpoints as local even without a loopback host or `serverKind`.

## Consequences

Provider planning can make deterministic decisions without contacting a model
service. Model IDs absent from the active catalog are tested with fixture rows
when necessary, not added back to the catalog. Existing transport availability
checks still apply.
