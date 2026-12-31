# ADR-0081: PR publish matrix and CI time budget

- **Status:** Accepted
- **Date:** 2026-12-22

## Context

[Issue #282](https://github.com/intergalactive/galaxy/issues/282) tracks
product matrix timeouts. [An Intel macOS job][intel-timeout] used 13:02 for
build/catalog and ran out of its 40-minute budget during tests. [An Alpine
x64 job][musl-timeout] finished every suite but timed out during publish.
Recent jobs vary significantly by runner; the timeout is not a useful proxy
for typical runtime.

Logs from [a completed PR][pr-run] show 9:50 build, 19:47 test and 8:50
publish/verify on Intel macOS. Architecture, Base and SchemaGen were the
longest assemblies (5:45, 8:16 and 2:57). On the cancelled Alpine job the
same assemblies took 4:04, 7:55 and 2:20. The solution test invocation
already uses `--no-build`. The slow builds inside tests are a separate cost:
the process-runner tests rebuild the same unhooked Debug child executable
13 times. Other expensive tests intentionally perform clean builds or
exercise compiled NativeAOT outputs.

## Decision

- Keep all eight native builds, full test suites, diagnostics and required
  evidence. Build one unhooked Debug child fixture with the Base test
  project and let the process-runner tests start independent child processes
  from that read-only output. Keep the separate hook-enabled fixture and the
  clean Release build used to verify that hooks are compiled out.
- When PR path classification calls for a publish, publish and verify both
  NativeAOT and ReadyToRun for all three executables on one native RID per
  OS/libc family. The `bin-*` artifacts correspond to the same selection:

  | Family | PR publish/verify | PR build and test without product publish |
  | --- | --- | --- |
  | Linux glibc | `linux-x64` | `linux-arm64` |
  | Linux musl | `linux-musl-arm64` | `linux-musl-x64` |
  | macOS | `osx-arm64` | `osx-x64` |
  | Windows | `win-x64` | `win-arm64` |

  Keep the full-trim connection-token probe on its existing three RIDs
  (`linux-x64`, `linux-musl-x64`, `osx-arm64`) whenever publish paths change,
  even on Alpine x64 without a product publish.
- The required `gate` still checks the same jobs and evidence. A failed
  test, required probe, publish, verification or upload fails its native
  leg; no new job or successful skip can mask that failure.
- Preserve full publish coverage on main and other non-PR product runs.
  Leave the existing schema-only release-tag validation unchanged.
- Keep the existing 30-minute job limits and the 55-minute Intel macOS
  stopgap while collecting post-change samples. These are ceilings, not
  targets; compare job durations from start to completion (excluding queue
  time), the longest leg, and the sum of all eight native legs. Compare
  publish-bearing PR runs with other publish-bearing PRs, and keep aborted
  attempts separate from successful baselines. Revisit the Intel ceiling
  once the observed upper tail supports lowering it.

## First measurement

The [first PR run][first-pr-run] passed all eight native legs and `gate`.
Compared with the median of the three publish-bearing baselines cited in
the [PR description][ci-pr], the longest native leg fell from 36:39 to 26:56
and total native runner time fell from 175:26 to 148:08. Linux arm64 and
macOS arm64 were 40 and 49 seconds slower than their own baseline medians,
respectively, but both were within the baseline ranges. The Linux arm64
test-time increase was mainly outside the Base suite; macOS arm64 spent
less time in Base tests. This is one sample from before the main rewrite,
not a reason to lower the time limits yet.

## Update (2026-12-24)

The suites have grown since the first measurement. In a sample of 25
recent CI runs, successful `linux-musl-arm64` legs took 17 to 29 minutes, and
most of them took 28 or 29. Several legs on that RID and on `win-x64` were
cancelled at the 30-minute ceiling during publish and verify, after every test
suite had passed; [one example][win-timeout] is a `win-x64` leg. Both RIDs
carry the PR publish for their family, and `linux-musl-arm64` runs on every PR
that executes the product matrix. A cancelled leg wastes its full 30 minutes
and must be rerun.

Raise the ceiling to 45 minutes for `linux-musl-arm64` and `win-x64` only.
Other legs keep 30 minutes, and Intel macOS keeps 55 minutes. This is a
ceiling, not a target: reducing test and publish time remains the goal and
is tracked separately.

## Alternatives considered

Raising limits leaves the cost in place. Splitting publish into its own job
could overlap work, but needs extra provisioning and cannot reuse the
ordinary Release outputs as NativeAOT/ReadyToRun inputs: each publish has
its own RID, build identity and intermediate output tree. Running test
assemblies in parallel risks more contention between suites that already
spawn compiler processes. Dropping suites or replacing clean builds with
incremental ones would weaken the checks.

## Consequences

PRs get both publish forms and smoke checks per family, but architecture-
specific packaging regressions on the other four RIDs may first surface on
main. OS-specific and architecture-specific runtime tests still run before
merge on all eight native RIDs. Consumers of PR artifacts must choose a
representative RID; main still provides all eight.

## Update (2026-12-24)

[ADR-0003](0003-build-identity-and-ci-matrix.md#update-2026-12-24) retires
`osx-x64`, including its 55-minute job exception. CI no longer queues or runs
that leg or produces its publish artifacts. The rules for selecting publish
forms on the seven remaining RIDs are unchanged. Compare future measurements
against the seven-RID matrix; the eight-leg totals above remain historical.
The 45-minute ceilings for `linux-musl-arm64` and `win-x64` from the earlier
update still apply; removing the Intel leg doesn't shorten either of them.
`linux-x64`, which publishes every NativeAOT and ReadyToRun form, now also
reaches the 30-minute ceiling during publish after its tests pass (for example
[run 51658884329][linux-timeout]), so it joins the 45-minute group as a
stopgap. Separating publish-form selection is tracked in #433.

### Advisory timing and budgets

Measure product phases and available test results on every running native
leg before changing selection or setting enforcement thresholds. Publish
attempt-specific timing artifacts, and keep reviewed aggregate history in
the [CI budgets record](../ci-budgets.md). Group comparable first-attempt
successes separately from cancellations, failures and retry work. Budgets
are advisory; telemetry does not change `gate`, job ceilings, test selection
or publish coverage.

### Independent publish-form controls

The Unix and Windows product helpers take independent `RUN_PUBLISH_AOT`
and `RUN_PUBLISH_R2R` booleans. A missing form override falls back to the
legacy `RUN_PUBLISH` setting (both by default). CI supplies both booleans
from the existing policy, so this split does not yet defer any publish.
The full-trim connection-token probe stays separately selected. If
`RUN_CONNECTION_TOKEN_PROBE` is unset, it retains the legacy `RUN_PUBLISH`
default, independent of the two product form overrides.

`bin-<rid>` keeps its name and layout for consumers. Unix uploads
`galaxy-<rid>-<form>.tar.gz`; Windows uploads the `<form>/` trees. Only
selected forms appear. Each selected form still requires all three
executables, identity and smoke checks, native signing-status checks where
applicable, and notices. ReadyToRun still requires its regex sidecar.
Selecting neither form produces no binary artifact. Timing and cohort
evidence record the selected forms separately.

Before any PR deferral, verify both forms on all seven real native RIDs
and review the negative verification fixtures. Only a separate, reviewed
policy change may defer redundant ReadyToRun on low-risk PRs; risky
changes, main, and nightly retain their full coverage. Roll back form
deferral by selecting both forms wherever publish applies.

### macOS ARM64 publish headroom

Raise `osx-arm64` to 45 minutes for product CI, matching `linux-x64`,
`linux-musl-arm64`, and `win-x64`. The other supported RIDs stay at 30
minutes. In #504, 16 successful Mac PR legs took 20–29 minutes and six
legs hit the 30-minute ceiling during ReadyToRun publishing. This is a
stopgap to avoid reruns, not a budget target or a publish policy change.

### Linux musl x64 headroom

Raise `linux-musl-x64` to 45 minutes for product CI after repeated 30-minute
timeouts, including [run 51892389837](https://github.com/intergalactive/galaxy/actions/runs/51892389837).
The longer ceiling avoids reruns without changing test or publish selection.
`linux-arm64` and `win-arm64` retain their 30-minute ceilings.

## Update (2026-12-26): ARM64 job headroom

Raise `win-arm64` to 45 minutes and `linux-arm64` to 35 minutes. In a
sample of 30 completed main-push and nightly runs, Windows ARM64 had eight
annotation-confirmed 30-minute timeouts (including
[a nightly](https://github.com/intergalactive/galaxy/actions/runs/51739647396/job/159947364942));
seven successful legs took a median of 28:00 and a maximum of 29:53.
Linux ARM64 had [one confirmed timeout](https://github.com/intergalactive/galaxy/actions/runs/51880793787/job/160413450460);
14 successful legs took a median of 27:04 and a maximum of 29:42. Give Linux
five more minutes rather than matching the Windows ceiling. These limits
avoid reruns; neither changes the selected checks or publish forms.

## Update (2026-12-26): macOS ReadyToRun deferral

This historical policy and its rollback steps were superseded by
[ADR-0180](0180-nativeaot-only-pr-product-publishing.md).

For #504, opt in by setting the repository Actions variable
`CI_DEFER_MACOS_R2R` to `true` after verifying the seven-RID publish baseline
and reviewing the negative verification fixtures. With the variable set,
when the trusted base policy classifies a pull request as reduced and its
selected RIDs include `osx-arm64`, a publish on that leg produces only the
NativeAOT archive. The connection-token full-trim probe still runs when
publishing is selected. The deferral itself does not change tests or
publish selection on any other RID.

Full and unclassified PRs, main, scheduled runs, manual runs, and merge
groups keep their existing publish coverage. Use `ci:full` on a PR to
request the existing full plan. The upload step requires exactly the
selected archives or Windows form directories (including the expected
executables). One form cannot mask the other being missing.
The `bin-osx-arm64` artifact keeps its name; consumers must not assume
an R2R archive is present in reduced PR artifacts.

### Rollback

1. Pause merging and disable auto-merge for affected open PRs. Unset
   `CI_DEFER_MACOS_R2R` or set it to `false`. Changing the variable neither
   starts CI nor invalidates old successful checks.
2. Include PRs with prior deferred gates and PRs with queued or running
   runs or retries that could have evaluated the old switch. Disable
   auto-merge for any newly identified PRs and cancel those attempts;
   treat any that finish during rollback as stale.
3. For each affected open PR, apply `ci:full` to trigger a fresh full run.
   If the label is already present, remove and reapply it. Do not reuse
   or retry a pre-rollback run.
4. Before resuming merges or auto-merge on affected PRs, verify each
   fresh run is for the current PR head, was
   triggered after rollback, and has a green `gate`. Verify the Mac
   cohort shows both forms and its upload succeeded. A gate whose
   **macOS ReadyToRun was deferred** step ran is stale evidence, even if
   GitHub still accepts it for branch protection. The gate also rejects
   reused AOT-only Mac evidence when deferral is no longer permitted.

## Update (2026-12-26): Test cost inventory

Tag the 14 xUnit cases that took more than 30 seconds on at least one native
leg in the [sample PR](https://github.com/intergalactive/galaxy/actions/runs/51908952608),
[second PR](https://github.com/intergalactive/galaxy/actions/runs/51908735101),
or [main sample](https://github.com/intergalactive/galaxy/actions/runs/51907762026).
The `Cost` trait is metadata, not a requirement for discovery. Tests
without a trait still run. Keep existing test names and evidence mappings.

| Cost | Meaning |
| --- | --- |
| `CleanBuild` | Independent, two-clean-build determinism proofs for product assemblies and schema bundles. |
| `NativeParity` | A real native or full-trim fixture compared with managed behavior, including catalog, replay, YAML, contracts, and lifecycle. |
| `BuildContract` | Build identity, analyzer, compiler, and generator checks that retain their current per-leg coverage. |
| `Process` | An end-to-end process check, including a Release executable rejecting test-only hooks. |

This inventory does not filter tests. Before allowing the clean-build tier
to move to Linux x64 on a reduced PR, prove that the complementary selections
cover the full discovered test IDs and keep the other tiers on their
original legs. After building `Galaxy.slnx` in Release, run
`python3 ci/verify_test_tiers.py` to compare VSTest case IDs, including theory
rows. The verifier only permits the two reviewed determinism proofs to move;
new tests remain on secondary legs even if tagged `CleanBuild`.
The [#433 research](https://github.com/intergalactive/galaxy/issues/433#issuecomment-8043188721)
estimates a pilot target of 4–10 runner-minutes per eligible PR; test case
durations can overlap and are not measured runner savings.

## Update (2026-12-26): Opt-in Linux-once clean-build proofs

`CI_LINUX_ONCE_CLEAN_BUILD` must be explicitly `true`. Only a base-verified,
low-risk PR with the default three selected RIDs and no `ci:` override is
eligible. An absent or unrecognized base policy never opts in. Platform,
toolchain, workflow, and other full/fallback plans run all tests, as do
full or forced PRs, main, merge queue, nightly, and manual runs. Release
workflows retain their existing coverage.

Linux x64 runs the entire suite, including both independent CleanBuild
proofs. The secondary legs still build the entire solution. They exclude
only the two reviewed names when those cases carry `Cost=CleanBuild`.
Native parity, all other tiers, untagged cases, and new tests stay in
their existing leg. Before filtering, each pilot leg validates that the
VSTest-discovered ID multisets are disjoint and their union equals full
discovery. Linux x64 must report both proofs as passing in TRX. Each
secondary leg must report the exact verified selection in its fresh TRX,
including explicit skips with reasons. Execution-enumerated theories may
report multiple results for their single discovered ID, but never zero.
A discovery or execution mismatch fails the leg.
Checkpoint evidence requirements and publish selection do not change.

The required `gate` summary identifies Linux-once deferral and checks
that each expected RID has a successful matching tier record in the
current attempt. Leave the switch off until full and tiered evidence has
been compared on the pilot RIDs, including the same mandatory TRX and
checkpoint reports. Compare matched first attempts with full builds, and
record net runner-minutes including discovery overhead. The 4–10 minute
target is not an observed saving.

For rollback, pause merges, disable auto-merge on affected open PRs, and
turn the variable off. Include PRs with a prior deferred gate and those
with any queued or running run or retry that could have evaluated the old
switch. Cancel those attempts and treat any that finish during rollback
as stale. Variable changes do not invalidate existing green checks.
Apply `ci:full` (remove and reapply it if already present) to trigger
a fresh full run for each affected PR. Before resuming merges or
auto-merge, require a green `gate` with deferral `false` on each current
head from a run triggered after rollback. Do not reuse or retry a
pre-rollback run.

### One-run pilot validation

Keep both repository switches off. Once the workflow is on `main`, open a
same-repository draft PR based on current `main` with a docs-only change
so opening it does not start ordinary product jobs. A maintainer with
write access dispatches `pilot-validation.yml` **from `main`** once,
passing the draft's number and exact head SHA. The trusted workflow checks
that the SHA is the draft's head and that the sample is low risk. Each
product job verifies its checkout and first attempt before building,
with only read access, no inherited secrets, and no persisted credentials.
No validation job reports the required `gate` context.
This is a maintainer-operated tool. GitHub permits dispatch by anyone
with repository write access; there is no additional actor allowlist.
A fresh dispatch can repeat a pilot, so do not re-dispatch for a SHA
whose validation evidence already exists.

The comparison runs all tests and both forms on Linux x64, Linux musl
ARM64, Windows x64, and macOS ARM64. In the pilot, Linux x64 runs all
tests and verifies both passing clean-build proofs; Linux musl ARM64 and
Windows x64 verify the secondary TRX results. The Mac runs all tests and
publishes only NativeAOT. The workflow reuses a recent successful
first-attempt comparison only if it used the same PR head, trusted
workflow revision, four-RID cohort and still has the required artifacts.
Ordinary PR checks use a merge commit, not the dispatched head SHA.

Use the `Pilot validation outcome` check and each job's checkout SHA to
verify the pair. Compare per-RID job durations (excluding queue) and sum
runner-minutes for the same four jobs. Use TRX to confirm proof and
secondary coverage, and the Mac artifacts to confirm both forms in the
comparison and only NativeAOT in the pilot. Use offline negative
fixtures; do not rerun or dispatch a second pilot if evidence is missing.
Close the draft without merging. Approval to validate does not authorize
enabling either repository switch.

[intel-timeout]: https://github.com/intergalactive/galaxy/actions/runs/51013478851/job/157495714007
[musl-timeout]: https://github.com/intergalactive/galaxy/actions/runs/51063135505/job/157664445493
## Update (2026-12-27): Linux ARM64 at 45 minutes

Raise `linux-arm64` from 35 to 45 minutes, so every product CI leg now has
the same 45-minute ceiling. In 18 successful main-push and nightly legs from
2026-12-26 to 2026-12-27, Linux ARM64 took a median of 31.2 minutes and a
maximum of 33.8 minutes, leaving about 4% headroom. Then
[run 52095373320](https://github.com/intergalactive/galaxy/actions/runs/52095373320/job/161083681172)
hit the 35-minute ceiling.

Durations are bimodal. Two legs took 18–19 minutes, and the rest took
29–34 minutes. In the slow cohort, build, each test project, and
publishing are uniformly about 1.7 times slower than in the fast cohort,
while the test count grew only about 3%. The cause is runner speed, not
suite growth. As with the earlier raises, this limit avoids reruns and
changes neither the selected checks nor the publish forms. Shortening the
slow cohort's critical path is separate work.

## Update (2026-12-27): Overlap Linux ARM64 test projects

On native `linux-arm64` runners with at least four available logical CPUs,
allow two MSBuild workers in the existing `dotnet test --no-build` solution
invocation. Use one worker everywhere else or when the CPU count is unknown.
The limit applies to test projects, not to test cases or their child
compilers. It leaves headroom compared with one worker per core. The same
filters, test settings, per-project TRX, hang diagnostics, publish forms,
verification and gate still apply. Roll back by restoring `-m:1` if runner
contention, memory pressure or test flakiness offsets the savings.

In the [slow serial ARM64 baseline][arm64-serial], build took 9:52, testing
15:51 and product publish 7:15. A [second serial run][arm64-serial-advisory]
recorded 15:38 for testing, with ten readable TRX reports and 5,325 cases.
Architecture spent 4:39 of its 4:55 in the full-trim SeamHost catalog proof
on the slow baseline; the product-assembly async-discipline scan took 8
seconds. Caching metadata would not address that bottleneck.
With two workers, a [hosted ARM64 PR job][arm64-two-workers] took 9:47 for
testing, with ten readable TRX reports and passing P02 evidence. That is one
full-tier observation without product publish, not an end-to-end estimate.
SchemaGen's generated-contract and full-trim event probes exercise different
programs and options from the product publish. Keep those proofs and both
determinism builds isolated. Do not overlap testing with product publish:
even where output trees are independent, the native compiler and test
fixture builds compete for the same resources.

Compare `test` to `test_evidence` in the phase journal and check the suite
inventory from advisory telemetry and TRX; sums of test durations are not
wall clock. Compare hosted jobs with similar build times before attributing
savings to this change. Do not compare the full main-push publish wall
clock directly with a PR run that skips product publish. Keep the
45-minute ceiling pending more hosted samples.

## Update (2026-12-27): Headroom for four product legs

[ADR-0180](0180-nativeaot-only-pr-product-publishing.md) supersedes this
section's macOS ceiling for PRs only.

[The Windows x64 incident][win-x64-timeout-594] reached the 45-minute job
ceiling after 12:17 building and 23:03 testing, in the last ReadyToRun
publish before verification. GitHub still uploaded the test evidence.
The whole leg was slow, not hung. Raising the ceiling avoids discarding
that work; it does not make successful jobs faster or change selection.

Sample: the latest 22 main-push CI runs and four nightly runs as of
2026-12-27 14:46 UTC. Of those, 24 had concluded, with creation times from
2026-12-24 06:27 to 2026-12-27 12:43 UTC. Use successful first-attempt native
product jobs, even if their parent run did not succeed. Durations are job
start to completion, excluding queue time. The Windows x64 timeout is
reported separately rather than treated as a successful maximum.

| RID | Successful jobs | Median | Max | Jobs above 38:15 |
| --- | ---: | ---: | ---: | ---: |
| `linux-x64` | 20 | 30:10 | [42:44](https://github.com/intergalactive/galaxy/actions/runs/52103467261/job/161118281805) | 5 |
| `linux-arm64` | 18 | 31:04 | 33:50 | 0 |
| `linux-musl-x64` | 20 | 29:03 | [42:09](https://github.com/intergalactive/galaxy/actions/runs/52054231158/job/160952948927) | 3 |
| `linux-musl-arm64` | 20 | 34:02 | 37:21 | 0 |
| `osx-arm64` | 20 | 30:38 | [41:15](https://github.com/intergalactive/galaxy/actions/runs/52101385609/job/161102946509) | 1 |
| `win-x64` | 19 | 32:33 | [42:38](https://github.com/intergalactive/galaxy/actions/runs/52070524477/job/161005599177) | 5 |
| `win-arm64` | 18 | 33:37 | 36:40 | 0 |

Raise only the four RIDs above 38:15 (85% of 45 minutes) to 55 minutes.
That leaves at least 12:16 against successful sample maxima and about
10 minutes beyond the timed-out observation, whose actual completion time
is unknown. A 50-minute ceiling would put the two longest successful
maxima back above 85%. Keep the other three RIDs at 45 minutes. Use the
same ceiling for the job and its advisory cutoffs. Revisit after measuring
the upper tail with bounded test-project concurrency.

## Update (2026-12-27): Extend bounded test-project overlap to native runners

Supersede the Linux ARM64-only scheduling rule. Run up to two MSBuild
test projects on native Unix runners and `win-x64` with at least four
effective logical CPUs; otherwise use one worker. Keep `win-arm64` serial:
the [two-worker Windows ARM64 trial][win-arm64-embedded-timeout] timed out
in an embedded-host startup test and failed the required gate.

Unix uses `nproc` without OpenMP overrides or macOS `sysctl`. On Linux,
including Alpine, map the process cgroup through its controller mount and
use one worker if any visible ancestor's v2 `cpu.max` or v1 CFS quota is
below four CPUs, even if the affinity mask is larger. Windows jobs run
directly on a hosted VM, not in a Linux cgroup, and this workflow sets no
fractional Windows Job Object CPU limit. On `win-x64`, .NET's process-visible
logical CPU count measures that integer allocation. If Windows jobs gain a
fractional cap, revisit this check: [.NET rounds detected limits up][dotnet-cpu-count]
rather than applying Linux's floor.

Keep the `--no-build` solution invocation, tier checks, per-project TRX,
hang sequences, and failure propagation. The lifecycle event NativeAOT
probe uses a unique build tree for the JIT build and the NativeAOT publish,
including referenced projects. Product publishing still follows testing.
The Windows TCP admission and PID-reuse tests retain their assertions
after [#596](https://github.com/intergalactive/galaxy/pull/596) and
[#600](https://github.com/intergalactive/galaxy/pull/600).

In the [initial Windows x64 full PR run][windows-two-workers], testing took
17:02 versus 21:30 on a slow serial success. It was 45 seconds slower than
a same-base serial PR on a runner that built 4:06 faster. Both PR jobs
reported 5,408 cases in ten readable TRX files and verified both publish
forms. This is evidence of overlap, not a controlled estimate of average
savings. Keep the ceilings above while collecting more matched samples;
restore serial scheduling on an affected platform if contention or
flakiness offsets the benefit.

## Update (2026-12-27): Windows x64 tests run serially again

This update supersedes the Windows x64 part of the previous update. Windows
x64 runs test projects with one MSBuild worker again; Windows ARM64 was
already serial. Linux and musl legs keep the quota-aware overlap.

The first `main` run after the overlap landed failed on Windows x64. A
recorded-session event-order test hit its 15-second real-time drain bound;
the whole test took 36.84 seconds ([main failure][win-x64-overlap-main]).
On the same merged base, a PR run on the same leg failed two
provider-variable cases in 22.79 and 38.39 seconds. Each expected a
successful runtime startup with a nonzero server ID and observed zero; the
logs do not record a timeout ([PR failure][win-x64-overlap-pr]). Two other PR runs on that base
passed with two workers, so overlap is not an established cause. Neither
test has failed on serial Windows runs, and a red `main` outweighs the
saving. Restore serial scheduling until Windows contention is understood.
Re-enable overlap only with repeated green Windows runs and tests that do
not depend on short real-time bounds.

[win-x64-overlap-main]: https://github.com/intergalactive/galaxy/actions/runs/52147561089/job/161254672875
[win-x64-overlap-pr]: https://github.com/intergalactive/galaxy/actions/runs/52149189175/job/161255957153

[windows-two-workers]: https://github.com/intergalactive/galaxy/actions/runs/52125887064/job/161181341019
[win-arm64-embedded-timeout]: https://github.com/intergalactive/galaxy/actions/runs/52137303614/job/161217893418
[dotnet-cpu-count]: https://learn.microsoft.com/dotnet/api/system.environment.processorcount#remarks
[win-x64-timeout-594]: https://github.com/intergalactive/galaxy/actions/runs/52110311666/job/161134531353
[arm64-serial]: https://github.com/intergalactive/galaxy/actions/runs/52087445004/job/161058267431
[arm64-serial-advisory]: https://github.com/intergalactive/galaxy/actions/runs/52103467261/job/161118281768
[arm64-two-workers]: https://github.com/intergalactive/galaxy/actions/runs/52112647760/job/161139082624
[pr-run]: https://github.com/intergalactive/galaxy/actions/runs/51061266978
[first-pr-run]: https://github.com/intergalactive/galaxy/actions/runs/51077234891
[ci-pr]: https://github.com/intergalactive/galaxy/pull/297
[win-timeout]: https://github.com/intergalactive/galaxy/actions/runs/51587155620
[linux-timeout]: https://github.com/intergalactive/galaxy/actions/runs/51658884329/job/159683096499

## Update (2026-12-28): Windows x64 overlap rejected

We tried again to run two MSBuild test projects on Windows x64. The
experiment failed, so Windows x64 and Windows ARM64 stay serial. The
2026-12-27 serial update still applies.

Before the trial, these changes removed the failures that the serial update
cites and other Windows flakes found later:

- [#638](https://github.com/intergalactive/galaxy/pull/638) removed the
  event-order golden's 15-second drain cutoff and the provider audit's
  unrelated containment-helper launch.
- [#642](https://github.com/intergalactive/galaxy/pull/642) closed the stdio
  stage-channel accept race.
- [#643](https://github.com/intergalactive/galaxy/pull/643) replaced the peer
  drain's wall-clock wait with completion signals.

The acceptance bar was three green full workflow attempts on the same head,
each with a `win-x64` log that shows two MSBuild test workers. Two of four
attempts failed, each in a different short wall-clock bound:

- `SdkProcessLaunchTests.StdioLaunchUsesTheSelectedEnvironmentAndPipes` hit
  the 15-second bound of its `dotnet` child-process helper.
- In [run 52303134353][overlap-fail], three `EmbeddedHostStartTests` cases
  failed during `Start`. All three hit the suite's default five-second startup
  watchdog. The reported 5–10 s are elapsed test durations, not separate
  bounds.

Each fix exposed another bound, so the overlap is not worth the flake risk.
This change keeps one improvement: the SDK child-process helper now uses the
shared test watchdog. On timeout, it kills the probe and reports its output,
so a hang is distinguishable from slow startup. Cleanup is bounded
separately, and a cleanup failure is added to the original timeout instead of
replacing it.

Revisit overlap only after the Windows suites no longer use short real-time
bounds for work completion. Before that, replace the remaining bounds with
completion signals, using the shared watchdog as a backstop. The remaining
bounds are the `EmbeddedHostStartTests` five-second startup default, the conformance wire-tier and runner
subprocess scenarios, the SDK inherit-all probe, the containment fixture and
the native regex worker. Use the same three-green acceptance bar.

[overlap-fail]: https://github.com/intergalactive/galaxy/actions/runs/52303134353/job/161754808000

## Update (2026-12-29): Completion waits for the Windows test bounds

This change replaces the short real-time bounds that the 2026-12-28 update
lists. Each test now waits for its completion signal. The shared 30-second
`TestWatchdog` is only a backstop for a hang. Windows x64 and Windows ARM64
still run serially; this change does not alter the overlap setting.

| Site | Old bound | Now |
| --- | --- | --- |
| `EmbeddedHostStartTests` default startup wait | 5 s | Watchdog |
| `EmbeddedHostStartTests` version-probe descendant reaping | 5 s | Watchdog |
| Wire-tier stop-race and cancel-recovery observation waits | 5 s | Watchdog |
| Wire-tier teardown driver run and suite watchdog | 15 s, 30 s | Watchdog |
| Runner subprocess scenarios (driver drain, malformed line) | 10 s | Watchdog |
| Runner peer-cleanup scenario watchdogs | 15 s | Watchdog |
| Runner manual-clock observation deadline | 3 s | Watchdog |
| SDK inherit-all probe | 8 s | Outer watchdog; the probe names its stage |
| SDK stdio-launch and live-child dispose probes | 10 s, 5 s | Outer watchdog; stdio-launch names its stage |
| Containment fixture descendant read, host-group wait and owner release | 4–5 s | 30 s fixture constant |
| Native regex match budgets and worker waits | 5–10 s | Watchdog; the gate waits for the test |

The SDK probes and the containment fixture cannot reference the test
library. The SDK test's outer watchdog bounds each probe, kills its process
tree and reports its output. The containment fixture uses its own 30-second
constant that matches the watchdog. The product's probe deadlines still end
its waits first. The regex cases shared with the NativeAOT seam host take the
budget as a parameter.

These bounds stay, because they assert a product deadline or an intended
outcome:

- The peer deadline tests in `PeerEntryTests` check the peer's own
  `--timeout-ms` deadline.
- The regex budget test uses a 2 ms budget to expect `BudgetExceeded`.
- The containment hang mode sleeps for 120 seconds. That outlasts the
  product's 8-second probe deadline plus the 30-second reaping watchdog, so the
  test still fails if the product abandons the probe root. It previously slept
  35 seconds, which a 30-second reaping wait could no longer tell apart from a
  kill. The version-probe tests pass an explicit 20-second start deadline.

Other short bounds remain in tests that do not appear in the cited failures.
Examples are the `DotnetDriverTests` child-process timeouts, the Linux-only
host-group termination waits and the Unix SDK pipe probes. Convert them if
they fail under load.

Overlap stays off until hosted CI meets the same acceptance bar: three green
full workflow attempts on one head, each with a `win-x64` log that shows two
MSBuild test workers.

## Update (2026-12-30): Remaining short test bounds

This change sweeps the tests for the remaining real-time bounds of 10 seconds
or less, including those the 2026-12-29 update left. Each bound is either a
backstop on real work or an assertion of a product deadline. Backstops now use
the shared 30-second watchdog. Assertions stay as they are. Overlap stays off.

| Site | Old bound | Now |
| --- | --- | --- |
| `ServerShutdownTests` shared bound | 3 s | Watchdog |
| `ProviderDispatchTests`, `FramedJsonRpcConnectionTests` waits and gates | 10 s | Watchdog |
| `ExecutionTests`, `OutboundFrameWriterTests`, `HostEventTests`, `ProcessLoggingTests` | 5 s | Watchdog |
| `EventEmissionTests`, `ExternalizerTests`, `SendQueueTests`, `TurnLoopDriverTests` | 10 s | Watchdog |
| `EmbeddedHostStartTests` mock-host readiness | 8 s | Watchdog |
| `ChildProcessRunnerTests` root and orphan exit polling | 10–15 s | Watchdog |
| Darwin `chmod` helper waits | 10 s | Watchdog |
| SDK session-event, create-session, custom-tool, lifecycle and TCP waits | 5–10 s | Watchdog |
| `DotnetDriverTests` child-process timeouts and driver waits | 5–10 s | Watchdog |
| `RequestPipelineTests` teardown barriers and timer expectations | 5–10 s | Watchdog |
| `FetchTests` loopback connect timeout and stream backstops | 10 s | Watchdog; the expired-connection test also uses the shared 30 s watchdog instead of cutting the connect budget to 15 s |
| `BenchmarkTests` helper-stop wait | 5 s | Watchdog |
| Unix SDK pipe probes | 8–10 s | Outer watchdog; each probe names its stage |
| Containment fixture self-test output drain | 3 s | 30 s fixture constant; the pumps are independent of the 15 s startup and exit watchdog and are canceled during cleanup |
| Generated-contracts collection wait | 5 s | 30 s, matching the watchdog |

These bounds stay:

- Budgets passed to product code that runs on a manual clock. Examples are
  the outbound gate, bounded teardown, task-scope shutdown, lock acquisition,
  runtime-scope disposal, queue drain and session idle budgets. The test
  advances the clock, so wall-clock load cannot expire them.
- The `PeerEntryTests` and `RunnerTests` deadline checks, and the
  `FetchTests` idle timeout, which assert product behaviour.
- The default SDK trim probe's JSON-RPC engine keeps its 10-second bound.
  The [standalone NativeAOT invocation](0023-dotnet-sdk-options-validation-and-errors.md)
  has no SDK test driver to time it out.
- Cleanup waits whose result is ignored or only adds diagnostics to an
  existing failure, such as the SDK probe cleanup drain and the benchmark
  helper reaping.

Other bounds above 10 seconds, such as the 15-second hang limits and
per-class watchdogs, are left as they are.
