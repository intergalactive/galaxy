# ADR-0078: Model policy profiles and build

- **Status:** Accepted
- **Date:** 2026-12-22

## Context

Models share policy profiles but can override individual options, prompts,
efforts, and output caps. Lookup metadata, slot eligibility, and the behavior
of an exact model ID are separate concerns.

## Decision

- Embed the policy tables alongside the model catalog. Parse the options
  into immutable maps without reflection-based serialization. Resolve profile
  inheritance once, merging each option map by key and replacing entire
  values within the map. Remove null client options from the final policy.
- Build an exact row even if it is not eligible as a slot key. Keep update
  encodings exact-only. Keep advisor identifiers and ranks as data for
  later consumers.
- Represent models that borrow tuning with explicit source IDs. Their own
  catalog rows still supply efforts and their policy rows supply update kinds.
- Apply overlays to the legacy key, nearest key, or input key in that order.
  Keep the Anthropic default distinct from the `claude-default` profile:
  the key builds the Sonnet 5.5 policy with a 48,000-token cap and no refusal
  fallback. Other keys copy the normal fallback only when the existing session
  flag is off; the retry path will handle the alternate value separately.
- Expose the pre-clamp cap separately from the policy for models that use
  the request builder's default or the Anthropic default. Do not select
  slots, change wire IDs, or apply server-reported limits in the policy builder.

## Conservative choices

- Without a model row or supplied policy key, choose the local profile for
  off-vendor endpoints. The caller supplies that endpoint classification;
  policy building does not infer a provider from an ID. A Claude-identity-only
  match can supply a prompt override or an agreeing fallback, but does not
  on its own select a policy profile.
- A catalog marker that delegates efforts to the vendor leaves the profile
  list intact; it does not invent an explicit effort list. A fixed row
  clears the list.
- Open-weight family entries apply to concrete catalog rows, not arbitrary
  future IDs with the same prefix.

## Open points

- GPT-6.2 Astra/Sol, GPT-6.3 Astra, and Gemini 4 Neon/Hydrogen use the declared
  source tunings until they have their own.
- Claude caps are the same across providers. Whether direct Anthropic
  access should relax them is deferred.

## Decision update — 2026-12-22

The [owner's decision](https://github.com/intergalactive/galaxy/issues/291)
supersedes the interim rule for IDs without exact rows. A legacy alias,
nearest version, Claude identity match, or Ollama spelling uses the matched
row's policy and system-message profiles, overlays, and output cap. The
overlay key follows the matched row or its declared tuning source. Claude
identity candidates must still agree before a refusal fallback is used.

The provider classifies its endpoint once from its type and base URL and
passes the result into policy and slot resolution. With no catalog match,
the slot supplies the fallback policy. Claude caps apply on every provider,
including direct Anthropic, and leave room for the thinking budget. The
effort and concrete-family rules above are unchanged.
