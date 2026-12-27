# ADR-0125: Shadow affected-component selection before narrowing CI

- **Status:** Accepted
- **Date:** 2026-12-24

## Context

The [CI timing study](https://github.com/intergalactive/galaxy/issues/433#issuecomment-8043188721)
found a possible reduction for reviewed low-risk PRs. A file glob alone
cannot tell us which consumers, generators, linked tests, or native
evidence a change affects.

## Decision

Compute a **shadow plan** in the existing classification job using the
verified PR base, the merge-base diff (including both sides of renames),
and current event labels. No job, publish form, build, test, deadline, or
required evidence consumes this plan. Main, merge queue, and scheduled
product rules remain unchanged. The full-mode override remains `ci:full`;
on such a PR the artifact records a separate, clearly identified
counterfactual with that label removed for comparison only.

The reviewed snapshot unions MSBuild `ProjectGraph` edges for tracked
project roots, SDK-discovered target frameworks, Debug/Release, and
Release RID and publish-form evaluations on Linux. It does not claim
Windows/macOS host evaluation or completeness for arbitrary targets.
The [component map](../../ci/component-map.json) adds non-reference
ownership, and the RID policy applies the highest risk found in paths and
old/new blobs. Start with exact reviewed managed paths. New, unknown,
platform-sensitive, or changed policy/build inputs imply full coverage.
Stale or unavailable input yields no usable narrowing candidate. Keep
complete Release compilation and existing mandatory evidence in the
candidate; never use coverage or absent reports as proof of safety.
The PR shadow plan and the main-push graph check run in an isolated
advisory job with no product or gate dependencies. PR plans use a
SHA-verified base worktree outside the PR checkout. The main-push
check uses the same input list as the fingerprint, including the RID
definition. The classifier never evaluates a PR's MSBuild files.

## Validation before activation

Use the [shadow runbook](../verify/ci-component-shadow.md) to compare at least
30 distinct full-matrix PRs under one reviewed policy where the candidate
would omit observed work that the deployed policy would run without a
`ci:full` override, plus synthetic
change fixtures. Retain the report for failed and unclassifiable attempts
as well as greens. Require zero missed failures, explain any evidence
gaps before counting an attempt, review per-component hit rates, and
independently review every allowlist entry. Activating any part of the
plan requires a separate decision and a documented full-mode rollback;
on a missed signal, revert the affected narrowing immediately.

## Update (2026-12-26)

Require graph freshness through the existing `gate`. A separate job
checks the snapshot fingerprint on PR and merge-queue checkouts, and
evaluates the complete graph only when a graph input or the snapshot
changed. Fingerprint tracked repo-local imports observed across
evaluation contexts as well as declared project/build inputs. This checks
the merged tree, including interactions with newer base changes. The
[runbook](../verify/ci-component-shadow.md) documents regeneration.
Only `gate` depends on validation; PR evaluation never runs on the
classifier's runner or delays product job startup. The shadow planner
still reads only verified base policy. Fallback artifacts retain the
PR's Git identity when available so the report can show why they did not
qualify.

### Managed prompt RID-only shadow pilot

Evaluate a separate exact-file prompt allowlist in shadow mode before
widening the deployed policy. It keeps complete compilation and all
suites on each candidate RID. Unknown inputs, platform changes, and
unreviewed companions remain full. Keep both publish forms on retained
publish RIDs and leave Wire selection unchanged. The
[runbook](../verify/ci-component-shadow.md#managed-prompt-rid-pilot)
describes the resulting artifacts. No settings, runner allocation, or
required evidence change. The validation threshold above still applies.

## Update (2026-12-27): Broad RID shadow and directory promotion

Record `shadow-broad` alongside the exact-file candidate. For owned
product inputs outside the full-risk paths and platform guards, it
proposes the default PR RIDs plus requested RIDs and records the affected
component closure. CI and tooling paths have explicit full-coverage
owners. No job consumes the broad candidate.

A product directory joins `ci/rid-change-map.json`'s enforced `reduced`
list only after **10 distinct qualifying full PRs with zero missed
failures on omitted RIDs** for that directory under one broad policy
digest. A qualifying observation comes from a gap-free, full seven-RID
first attempt where the candidate would omit a RID the deployed policy
would have run without `ci:full`. A promotion requires a separate
reviewed PR citing collector output and the directory's policy digest.
Do not pool digests, count retries, or promote from missing evidence.
This threshold applies to directory-level RID promotion only, not suite
or publish-form narrowing. Main-push and nightly full matrices and
automatic P0 reporting remain the backstop.
