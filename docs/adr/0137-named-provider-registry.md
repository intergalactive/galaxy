# ADR-0137: Named provider registry and model queries

- **Status:** Accepted
- **Date:** 2026-12-25

## Context

A session may use a single explicit provider or a layered set of named
providers. The model catalog describes behavior, not an inference service.

## Decision

- Read `providers.json` only in the runtime's named configuration directories.
  Do not infer a configuration source from the working directory, repository,
  or workspace. Do not rewrite files. Session rows precede files in the
  declared source order. The first name and selection ID win; a duplicate
  within one file is an error. A single `provider` uses neither named rows
  nor files.
- Keep the registry and its credentials scoped to the session. `models.list`
  uses only the runtime's configuration sources; `session.model.list` and
  `session.model.getCurrent` use the session's registry and selection. No
  credentials or provider configuration are returned in the model records.
- Split a selection at the first slash only when the prefix names a provider.
  Bare IDs choose a provider in registry order. Within the chosen provider,
  prefer an exact ID to an alias. Keep selection, behavior and wire IDs separate.
- Validate configured model limits before synthesis. Zero falls through;
  direct values precede nested values, which precede static defaults.
  Inference uses the selected catalog entry's output limit, including entries
  synthesized from the provider itself, subject to the model policy cap.
  An explicit Anthropic generation limit cannot exceed that cap; a cache
  keep-alive still sends zero. A configured long-context prompt limit supplies
  the tier override; prices do not supply limits.
- Skip GitHub Copilot and Claude Agent rows and the models that reference them.
  When their gates are off, emit the gate's warning once per skipped provider
  per registry build. Forcing the flag on does not enable either provider.
- Do not add provider mutation, model switching, gated inference, or fallback
  inference. The resume contract can describe provider rows independently of
  a host implementing resume.
