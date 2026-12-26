# ADR-0092: Tool vocabulary and component boundaries

- **Status:** Accepted
- **Date:** 2026-12-22

## Context

The runtime needs one vocabulary for the tools it offers and the calls it
executes, independent of provider transport. Policy and session planning must
be deterministic; access to files, the network, and clocks belongs to adapters.

## Decision

Put tool planning and invocation coordination in the `Galaxy.Runtime.Tools`
runtime leaf, except for the pure built-in catalog shared through `Galaxy.Base`
([ADR-0139](0139-builtin-tool-eligibility.md)). Keep provider wire codecs in Core.
Do not have Core depend on the leaf. The leaf depends only on the interface
string catalog.

| Component | Boundary |
| --- | --- |
| Built-in catalog and policy | Descriptors declare tools; policy selects eligible descriptors and variants from explicit session facts. |
| External and MCP metadata | Source adapters project definitions to session entries. External projection defaults an absent or null parameters schema to an empty object schema, rejects non-objects, and recursively strips runtime deferral state from projected client fields outside the schema. Trusted rehydration stays internal to the runtime leaf. |
| Session planning and tool search | Compose, filter and plan deferral from explicit inputs. Search execution is separate from the pure planning step. |
| Phase sequencer and session invoker | The sequencer coordinates call occurrences and results. The invoker is the effect boundary for gates, hooks, dispatch, and output processing. |
| File, shell, search, and large-output drivers | Own effectful operations behind the invoker. The verifier consumes committed edits. |
| Pending requests and host registry | Own external request/response lifetime and resolve session hosts outside planning. |

This foundation provides descriptor and metadata projection, call preparation,
and callback dispatch. Each occurrence of a repeated provider ID reaches the
invoker independently; neither occurrence is eligible for hook preapproval.
Nameless calls produce the catalogued invalid-input failure without invoking a
handler. Named calls must carry a string payload. Production scheduling, backend
registration, and provider integration are separate from this foundation.

## Alternatives considered

Reusing provider request DTOs as offered-tool entries would couple session
policy to wire formatting and let client-only and runtime-only fields mix.
Keying execution by tool-call ID would lose calls when a provider repeats an ID.

## Consequences

Planning can be tested without adapters. The architecture harness checks the
leaf's dependencies and rejects calls outside a reviewed allowlist. The
interface catalog records planned owners for future emissions without
introducing those emissions now.
