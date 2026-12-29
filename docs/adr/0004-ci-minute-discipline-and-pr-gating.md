# ADR-0004: CI Minute Discipline and PR Gating

- **Status:** Accepted
- **Date:** 2026-12-17

## Context

[ADR-0003](0003-build-identity-and-ci-matrix.md) defines the evidence required
from the eight native targets in [the runner record](../../ci/runners.md).
Repeating every executable publish for a test change, or provisioning macOS
for a Windows-only spike, spends runner minutes without testing the change.
This decision narrows PR work, not the release checks on `main`.

## Decision

[CI](../../.github/workflows/ci.yml) groups runs by workflow and PR number
(otherwise ref). [Spike runs](../../.github/workflows/spike.yml) use a
separate group that also includes the spike ID. Only a newer PR run cancels
an in-progress run. A push to `main` never cancels a running build.

**2026-12-23:** [ADR-0114](0114-pr-rid-selection.md) supersedes the product
RID selection and lightweight PR scope below. Recognized maintainer labels
can add legs, and merge-queue runs use the full catalog.

| Event or PR change | Build, test, TRX and OS coverage | Publish, verify and upload executables | SpikeCheck |
| --- | --- | --- | --- |
| Push to `main`, manual dispatch, or any future scheduled run | All 8 | All 8 | Yes |
| PR with an unavailable or inconclusive diff | All 8 | All 8 | Yes |
| PR containing only lightweight paths | No | No | Yes |
| Other PR touching a publish input | All 8 | All 8 | Yes |
| Other PR, including tests or tools outside `IdentityProbe` | All 8 | No | Yes |

The Ubuntu `changes` job compares the merge base of the PR event's base and
head SHAs with the head. It reads NUL-delimited names with rename detection
disabled so a move counts as a deletion and an addition. Missing history,
checkout or classification failure, and empty diffs default to full CI.

- Lightweight paths are `spikes/**`, `docs/**`, Markdown files and numbered
  spike callers matching `^\.github/workflows/spike-s[0-9]+[^/]*\.yml$`.
  Shared workflows such as `spike-target.yml` run the product matrix,
  including `Galaxy.Tools.Tests`. The Markdown exception does not apply to
  `ci/runners.md`, `.github/pull_request_template.md` or root `license*.md`
  files (case-insensitive). Editing or deleting the template runs the
  [R3 checklist test](../../test/Galaxy.Architecture.Tests/RepositoryTests.gs)
  without enabling publishing. The
  [root license check](../../test/Galaxy.Base.Tests/NoticeAndLayoutTests.gs)
  still runs when a PR adds `LICENSE.md`.
- Within that matrix, any change to `ci/**`, root `Directory.Build.*`,
  `Directory.Packages.props`, `version.props`, `global.json`, `Galaxy.slnx`,
  `.github/workflows/ci.yml`, `src/**` or `tools/IdentityProbe/**` enables
  publishing. This includes all product libraries, not just entry points:
  [ADR-0001](0001-dotnet-11-and-gsharp-toolchain.md) explains why `gsc`
  does not run `ILLink.RoslynAnalyzer` during `dotnet build`.

The Unix, Alpine and Windows scripts stage native TRX before the optional
publish phase. Product and spike tests use VSTest's 10-minute hang watchdog
without memory dumps. On a hang, use the blame sequence XML in the existing
result artifact to identify tests that started but did not finish; TRX is
included when available. Native product jobs have a 30-minute overall limit
(40 minutes on macOS Intel); jobs called via reusable workflows are bounded
in the workflows that actually allocate runners.

`os-coverage` runs after a successful or failed matrix unless
cancelled. Full runs retain both unsigned `aot` and `r2r` builds of all three
executables, `IdentityProbe` and entry-point identity checks, `codesign` and
Authenticode checks, smoke tests and executable uploads. Independent
`spikecheck` validates runner topology, both matrices and repository verdicts
even when the product matrix is skipped.

### Spike scope

[ADR-0042](0042-spike-workflows-run-on-toolchain-changes.md) limits spike
workflow triggers to spike and toolchain paths.

Callers may set `os_scope` to `all` (default, eight RIDs), `unix` (Linux,
musl and macOS, six RIDs; e.g. S3), or `windows` (two RIDs; e.g. S4).
Preflight rejects any other input before fan-out. The `spike` matrix keeps
all eight rows and passes each row and its scope decision to the reusable
[target job](../../.github/workflows/spike-target.yml). Its job-level `if`
skips excluded targets **before** allocating a runner. `WorkflowMatrixValidator`
checks the full matrix and follows the row into the runner and container
bindings in the target workflow.

The aggregate calls `galaxy-spikecheck --repo-root . --require-complete-spike
<id> --os-scope <scope>` with the downloaded results. It requires exactly
one JSON result per included RID and none for excluded RIDs. The matching
`VERDICT.md` must cover all eight: excluded targets record `not-run`, while
included native targets record `pass`, `pass-with-workaround` or `fail` with
CI evidence. Existing cross-build-only restrictions, failure ownership and
same-run consistency checks still apply. Other spikes keep their own verdicts.

## Alternatives Considered

- Workflow path filters can suppress `spikecheck` and leave required checks
  pending. Classify changes inside the workflow instead.
- A matrix job's own `if` is evaluated before matrix expansion, so it cannot
  inspect `matrix.os_family`. Step conditions would still allocate runners.
  Passing a boolean to a called job avoids both problems.

## Consequences

PR authors get narrower feedback. A packaging regression outside the publish
inputs may first surface on `main`; update the list when adding a build input
or entry point. Use manual dispatch to request full validation before merge.

### Local preflight update (2026-12-29)

Batch local review fixes, necessary base syncs and generated-file fixes
before pushing one reviewed candidate. Use the
[local preflight](../../CONTRIBUTING.md#before-pushing-a-pr-candidate) on
the exact integration tree and record the base, head and tree IDs. Refresh
local results and independent review when that candidate changes. Local
checks do not change triggers, labels, waiver rechecks, or the required
`gate`. There is no hook; use diagnostic pushes for hosted-only faults.

## Amendment — 2026-12-19

[ADR-0054](0054-ci-gate-phase-exit-and-scheduled-failures.md) makes `gate` the
single CI result. It checks the matrix, OS coverage, runner and verdict checks,
Schema and Wire conformance, along with evidence from exited phases.
Docs-only PRs still get `gate` without the product matrix. Classification now
selects Wire conformance and treats the Toolchain checks caller as lightweight.
The benchmark schedule, publishing rules and runner scopes are unchanged.

## Update (2026-12-24)

[ADR-0003](0003-build-identity-and-ci-matrix.md#update-2026-12-24) retires the
Intel Mac target. Spike scopes are subsets of the seven-RID matrix; `unix`
still includes Apple Silicon. Pinned nightly benchmarks run on Linux and
Windows x64; hosted Apple Silicon benchmarks remain advisory. The required
`gate` is unchanged.

## Update (2026-12-25)

Initial CI runs still cancel superseded work within the same PR. Stack
updates can deliver two `pull_request` runs for the same head
([example](https://github.com/intergalactive/galaxy/actions/runs/51873007513)).
A manual retry uses a group scoped to its run ID and attempt, so it cannot
cancel a sibling run or the first run for a newer revision. Retry only one
run for the current head, after its active checks have finished. The
required `gate` and non-PR concurrency are unchanged.

## Concurrency update (2026-12-29)

[ADR-0204](0204-admit-every-main-ci-push.md) isolates each main push in its
own concurrency group so later pushes cannot replace pending verification.
PR supersession and PR retry isolation are unchanged.
