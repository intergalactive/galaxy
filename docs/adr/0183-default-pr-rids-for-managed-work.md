# ADR-0183: Default to three PR RIDs for reviewed managed inputs

- **Status:** Accepted
- **Date:** 2026-12-28

## Context

[ADR-0114](0114-pr-rid-selection.md) defined three default PR RIDs, but
the exact-file policy kept routine managed changes on all seven. All 25
PR runs in the [timing sample](https://github.com/intergalactive/galaxy/issues/433#issuecomment-8147024358)
used the full plan. This decision promotes the reviewed scopes below;
the component shadow remains advisory and the promotion rules in
[ADR-0125](0125-shadow-affected-component-selection.md) still apply to
future promotions.

## Decision

- Reduced risk covers listed managed model, protocol, prompt, provider,
  and test roots; schema, generated contracts, conformance and fixture
  data; and the managed schema, settings, and string-catalog tools. Rules
  constrain file kind and depth. Known docs-only paths still skip the
  product matrix. `ci/project-graph.json` is advisory generated data;
  all other CI changes and workflow changes stay full.
- A project edit can be reduced only when the difference is limited to
  approved plain project references or linked managed `src/Shared`
  sources. Changes to package references, conditions, targets, native
  items, tooling settings and checkout configuration stay full.
- Check both revisions for platform APIs. Managed pipelines and runtime
  `Process` members are not OS pipes or process APIs. For reviewed mixed
  fixtures and managed adapters, check changed hunks and nearby context
  instead of promoting unchanged platform code elsewhere in the file.
  Check additions and removals in Architecture's metadata baselines.
  Provider-turn assembly and wire-error parsing may differ inside their
  reviewed sections, but changes outside those sections stay full.
- Unknown paths, nonregular inputs, native code, direct socket and TLS
  mechanisms, process/PTY, packaging, and host-sensitive code or tests
  stay full.
- The verified base SHA remains the sole PR policy. `ci:full` forces
  seven legs, and `ci:<rid>` adds a leg. Main, merge queue, scheduled,
  manual, and release behavior, the required `gate`, and the deduplicated
  main/nightly issue reporters are unchanged.

## Alternatives Considered

Defaulting every path to three RIDs would lose protection for new build
inputs and unmapped platform surfaces. Activating component shadow would
broaden the change to a different planner. Keep both fail-safe path
classification and independent shadow evidence.

## Consequences

On the same 60-merge sample (2026-12-26 08:36 through 2026-12-28
09:31 UTC), the deployment baseline was **60 full / 0 reduced**. The
first version of this change gave **54 / 6**; the refined version gives
**37 / 23**. The remaining 37 comprise 23 explicit rules, 12 platform or
project-content guards, one unmapped case and one `ci:full`.
[The replay audit](../ci-rid-replay.md) records the exact rule hits,
source paths and decisions. Replay does not reconstruct label history
or show failures on omitted legs.

The omitted four legs consumed 106 native runner-minutes at the median
(90–131) in 14 earlier green full PR runs, before the PR publish-form
change. That is the historical saving per eligible PR at the same job
durations, not a hosted post-change guarantee. Use `ci:full` immediately
for a suspected missed signal; revert this map and guard change to roll back.
