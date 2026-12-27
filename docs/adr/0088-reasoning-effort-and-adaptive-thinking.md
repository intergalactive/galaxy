# ADR-0088: Reasoning effort and adaptive thinking

- **Status:** Accepted
- **Date:** 2026-12-22

## Context

The same model can advertise different reasoning controls on different
providers. The agent and CLI also need different defaults without
disagreeing about which values the provider accepts.

## Decision

- Resolve reasoning alongside [model policy](0078-model-policy-profiles.md),
  without altering the catalog or the selected wire model ID. Intersect
  static levels with declared levels. An absent or empty declaration is
  unknown and leaves the static list intact. The local profile uses only
  declared levels. Fixed-reasoning models ignore effort requests.
- Order efforts from `none` through `max`. When a level is unavailable,
  choose the closest lower effort or, failing that, the lowest higher one.
  Never clamp to `none`. Replace a configured `none` default with the first
  non-`none` static effort (declared effort on a local profile), or `medium`.
  The agent uses `medium` for an unspecified default pending
  [the fallback decision](https://github.com/intergalactive/galaxy/issues/318).
- For the CLI, prefer the exact row, then the settings family when there
  are no allowed levels, then normal catalog lookup, then `medium`. Callers
  can request a supported-only default. Summary visibility follows the
  session choice or model policy and is independent of the wire default
  (`detailed`).
- Normalize Anthropic capability declarations over a version-aware
  fallback. Keep block binding, progress display, native update defaults,
  and Haiku history and truncation rules independent. Gate progress display
  on `THINKING_DISPLAY_UPDATES`; match the interruption text exactly.
  Capture only that named display knob at host startup. It is off by default,
  accepts `1` or `true`, and does not override explicit session settings.
  [ADR 0138](0138-session-feature-flags.md) supersedes startup environment
  capture for this flag: its value now comes from resolved session flags.
- Translate a resolved `none` to disabled thinking on Anthropic and to the
  appropriate thinking-off extension on Ollama or llama-server. Do not send
  `none` as an effort on either of those APIs. Leave Responses and Gemini
  mappings, session settings validation and RPCs to their owning changes.

## Alternatives considered

Trusting provider declarations alone could enable levels the model cannot
use; ignoring them could send levels that a server explicitly excluded.
Using one blanket Claude rule would conflate adaptive support, history, and
display capabilities, which change independently.
