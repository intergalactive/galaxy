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
  and test roots; schema, generated contracts, and conformance data; and
  the managed schema, settings, and string-catalog tools. Rules constrain
  file kind and depth. Known docs-only paths still skip the product
  matrix. Unknown paths, project/build files, `ci/`, workflows, packaging,
  process, native, networking, and host-sensitive code or tests stay full.
- The classifier checks both revisions for platform APIs in reviewed
  sources. Managed pipelines are not OS pipes. A short list of fixture
  readers permits only read or join expressions rooted in repository or
  test-output fixtures. Architecture's two metadata baselines check
  additions and removals for platform signatures; unchanged lines are not
  evidence of a platform change.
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

Replay of the 60 latest merged PRs to main (2026-12-26 08:36 through
2026-12-28 09:31 UTC; #535 through #640 in merge order) moved six from seven
to three RIDs. Before: 60 full, zero reduced. After: 54 full, six reduced.
Of the remaining 54, 36 match explicit full rules, 15 hit platform
source guards, two have unknown paths, and one held `ci:full`. Before,
22 were full on unmapped paths alone; provider, agent, event, and
generated-contract paths were the largest unmapped groups. Replay uses
each merge commit and its first parent with rename detection disabled,
the PR's current labels, and both classifiers on the same inputs. It
does not reconstruct the historical label timeline or show failures on
omitted legs.

The omitted four legs consumed 106 native runner-minutes at the median
(90–131) in 14 earlier green full PR runs, before the PR publish-form
change. That is the historical saving per eligible PR at the same job
durations, not a hosted post-change guarantee. Use `ci:full` immediately
for a suspected missed signal; revert this map and guard change to roll back.
