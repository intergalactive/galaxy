# ADR-0177: Stable async-discipline suppression keys

- **Status:** Accepted
- **Date:** 2026-12-27

## Context

[ADR-0008](0008-executors-owned-tasks-and-async-discipline.md) requires a
separate, justified suppression for each conservative false positive. An
unrelated edit can move later IL offsets in large async methods, forcing
independent changes to rewrite the same suppression lines and rerun CI
([#433](https://github.com/intergalactive/galaxy/issues/433)).

## Decision

- Keep the rule, assembly, logical declaring type and full metadata method
  signature, and distinguish source bodies from async state-machine bodies.
  Keep generic arity, signature header and required parameter count: the
  same parameter types alone need not distinguish metadata signatures.
- Anchor call findings to the callee's metadata type, name and signature,
  including generic instantiation, and the call's one-based ordinal among
  all calls of that identity in the body. For a callee that occurs more
  than once, also hash a bounded window of its straight-line argument and
  receiver producers, the call itself and its next instruction in the
  block. Resolve metadata operands to names where possible, omit branch
  displacements, and hash only the operation family for local and argument
  loads and stores. Inserting an unrelated local need not change a key.
  The window catches a swap of inline arguments even when the call's
  ordinal and offset stay the same. If two or more calls to the same
  callee have identical fingerprints, append their IL offsets to their
  keys. Include calls that have no finding when detecting collisions.
  Of the 479 migrated entries, 57 use a repeated-callee fingerprint,
  including 16 that also use an IL offset.
- The specific diagnostic event and an ordinal distinguish multiple
  findings at one call. For findings without a resolved call, use the
  diagnostic event and its occurrence among like findings in the body.
  Keep [ADR-0149](0149-stable-async-closure-suppressions.md)'s creator path
  and body fingerprints for closures, with event ordinals within the
  fingerprinted body. Diagnostics retain offsets for locating findings.
- Require exactly one current finding and a reason for each key. Fail on
  duplicate, ambiguous, stale, and unsorted entries. A count limit would
  let one approval cover interchangeable calls; one entry per call keeps
  reasons separate and detects when a different existing call starts
  producing a finding. The bounded window avoids churning suppressions on
  edits that only move a call, but does not track values loaded from outside
  the window or across control-flow joins. Colliding windows can churn
  when their offsets move, and cannot distinguish a reorder that leaves
  the same fingerprints at the same offsets. Review affected suppressions
  when changing those inputs or inserting, deleting, or reordering calls to
  the same callee.

## Regeneration

From the repository root:

```sh
MSBUILDDISABLENODEREUSE=1 dotnet build Galaxy.slnx -nr:false
GALAXY_REGENERATE_ASYNC_SUPPRESSIONS=1 dotnet test test/Galaxy.Architecture.Tests \
  --no-build --filter FullyQualifiedName~SolutionProductAssembliesRespectAsyncDisciplineAndNullableComparisonRules
```

The test writes `artifacts/async-discipline-suppressions.candidate.txt`
without modifying the checked-in file or bypassing any checks. It can
still fail while the checked-in file is stale. Review the diff and any
removals. Fix genuine violations in code; add a reason only for a reviewed
false positive. Replace the checked-in file with the reviewed candidate,
then rerun without the flag. New findings have blank reasons. Unsuppressible
or ambiguous findings still fail and do not produce candidate entries.

The candidate carries over reasons from exact, unambiguous current keys
or legacy IL-offset keys. The normal check accepts only current keys.
For a pending change with legacy suppressions, regenerate against the
outputs that produced those legacy keys before rebasing the product edits,
or use the migrated main file and regenerate after rebasing, reviewing
any newly unmatched findings against the pending change's original reasons.
