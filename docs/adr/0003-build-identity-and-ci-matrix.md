# ADR-0003: Central Version Source, Compile-Time Build Identity, OS-Matrix CI, and Spike Governance

- **Status:** Accepted
- **Date:** 2026-12-16

## Context

Galaxy ships unsigned per-target executables (`galaxy-runtime`, `galaxy`, and
`IdentityProbe`) across eight platform targets (`linux-x64`, `linux-arm64`,
`linux-musl-x64`, `linux-musl-arm64`, `osx-x64`, `osx-arm64`, `win-x64`,
`win-arm64`) in both NativeAOT (`aot`) and self-contained ReadyToRun (`r2r`)
forms. Build identity must be embedded without reflection, remain deterministic
across repeated clean builds, and be readable before any other static
initializer runs. At the same time, CI must prove that OS-gated tests actually
run on at least one leg, record the exact hosted vs cross-build-only runner
topology, and mechanically validate spike verdicts and result artifacts.

## Decision

1. **Single Central Version Source (`version.props`):**
   - Maintain `<VersionPrefix>` in one canonical MSBuild file at the repository
     root (`version.props`), imported at the top of `Directory.Build.props`.
   - Derive `<GalaxyFullVersion>` (and default `<Version>`) from
     `$(VersionPrefix)` plus optional `-$(GalaxyVersionSuffix)` /
     `-$(VersionSuffix)`.

2. **Compile-Time Build Identity (`Galaxy.Base.BuildIdentity`):**
   - Generate `$(IntermediateOutputPath)BuildIdentity.g.gs` during
     `Galaxy.Base` compilation via target `_GalaxyGenerateBuildIdentity` in
     `Directory.Build.targets` (`BeforeTargets="_GsharpPartitionForeignCompile;CoreCompile"`).
   - Emit all identity fields as `public const string` literals:
     `OrganizationName` (`"intergalactive"`), `PackageName` (`"Galaxy"`),
     `VersionPrefix`, `Version`, `Commit` (from `GalaxyGitCommit`,
     `GITHUB_SHA`, `git -c safe.directory=* rev-parse HEAD`, or `"unknown"`),
     `Rid` (effective target `<rid>` or `"portable"`), `BuildForm` (`"aot"`,
     `"r2r"`, or `"jit"`), and `CiRunId` (from `GalaxyCiRunId`,
     `GalaxyBuildRunId`, `GITHUB_RUN_ID`, or `"local"`).
   - Because all fields are compile-time `const` strings with no timestamps and
     no static constructor (`.cctor`), any other type's static initializer reads
     the shipped identity on first access without seeing uninitialized defaults,
     zero reflection is used, and repeated Release builds on the same commit
     and run ID produce byte-identical assemblies.
   - Propagate effective `GalaxyBuildRid` and `GalaxyBuildForm` across
     `ProjectReference` hops in `Directory.Build.targets` when publishing for a
     specific RID or build form so RID-agnostic libraries (`Galaxy.Base`)
     receive the executable's target identity without requiring RID-specific
     NuGet restores on libraries.
   - Ship `tools/IdentityProbe` (`IsAotCompatible=true`, zero-reflection JSON
     via `Utf8JsonWriter`) to print the embedded identity and exit `0`.

3. **Eight-Target Unsigned Matrix CI (`.github/workflows/ci.yml`) and Runner Record (`ci/runners.md`):**
   - **2026-12-23:** [ADR-0114](0114-pr-rid-selection.md) keeps the eight-target
     catalog and full-run requirements but selects PR legs by risk.
   - Build, test (on native legs), and publish `galaxy-runtime`, `galaxy`, and
     `IdentityProbe` in both `aot` (`PublishAot=true`) and `r2r`
     (`SelfContained=true`, `PublishReadyToRun=true`, single-file) forms for
     all eight `<rid>`s, naming artifacts with `<rid>` and build form. Package
     Unix binaries in `.tar.gz` archives before artifact upload to preserve
     POSIX executable bits.
   - Verify build identity output on native legs from `IdentityProbe`,
     `galaxy --build-identity`, and `galaxy-runtime --build-identity` across
     both `aot` and `r2r` forms.
   - Verify executables are not OS-signed:
     - On `osx-arm64`, assert `codesign -dv` reports `Signature=adhoc` and
       `TeamIdentifier=not set` with no `Authority=`.
     - On `osx-x64`, assert `codesign -dv` reports either `Signature=adhoc`
       (`TeamIdentifier=not set`) or `code object is not signed at all` (the
       empirical output of Apple's `ld -ld_classic` on x86_64 NativeAOT), with
       no `Authority=`.
     - On Windows (`win-x64`, `win-arm64`), assert
       `(Get-AuthenticodeSignature <exe>).Status -eq 'NotSigned'`.
   - Record every target's verified runner mode (`native` or
     `cross-build-only`), runner label, substitute host, and P14 OS sandbox
     backend runner requirements in `ci/runners.md` using a machine-readable
     Markdown table parsed directly by `galaxy-spikecheck`. CI also validates
     `.github/workflows/ci.yml` and `.github/workflows/spike.yml` matrix
     definitions against `ci/runners.md` via `--check-workflow` so runner
     topology cannot drift.

4. **`os-coverage` TRX Contract (`tools/Galaxy.OsCoverage`):**
   - Native CI legs stage per-project `.trx` files (even when tests fail) and
     upload them as `trx-<rid>` artifacts.
   - Downstream `os-coverage` downloads all TRX artifacts and runs
     `galaxy-oscoverage`. Any `<UnitTestResult outcome="NotExecuted">` whose
     `<Output><ErrorInfo><Message>` or `<Output><StdOut>` contains `[os-gated:`
     is tracked by assembly-qualified canonical test method identity
     (`<assembly>::<className>.<name>` from `<TestDefinitions>`, normalizing
     path separators across Windows/Unix and falling back to `testName` without
     theory argument suffixes) and **must** appear with `outcome="Passed"` or
     `outcome="Failed"` on at least one leg; otherwise `os-coverage` exits
     non-zero listing every uncovered OS-gated test.

5. **Spike Plumbing & Verdict Governance (`.github/workflows/spike.yml` + `tools/Galaxy.SpikeCheck`):**
   - Provide reusable `workflow_call` workflow `.github/workflows/spike.yml`
     running a spike project across the eight-target matrix matching
     `ci/runners.md`, emitting one JSON result artifact per target (`spikeId`,
     `rid`, `runnerMode`, `status`, `runUrl`, `commit`, `timestampUtc`,
     `metrics`), and validating results and verdicts via `galaxy-spikecheck`.
   - `galaxy-spikecheck` enforces:
     - `ci/runners.md` declares all 8 `<rid>`s with `native` or
       `cross-build-only` (requiring substitute host and reason for
       `cross-build-only`).
     - Every `spikes/*/VERDICT.md` records all 8 `<rid>`s with verdicts in
       `{pass, pass-with-workaround, fail, not-run}`.
     - Every non-`not-run` row cites a valid GitHub Actions CI run URL.
     - Every G# gap cites an upstream `DavidObando/gsharp` issue reference
       and records the first waiting slice (`Pnn.mm`). In a G# gaps table,
       use `None` when no planned slice requires the fix.
     - Spikes `S3`, `S4`, and `S5` never record `pass` or
       `pass-with-workaround` on any `cross-build-only` target.
     - Every `fail` verdict names both an Owner Decision and Blocked Phases.

## Alternatives Considered

- **Reading `AssemblyInformationalVersionAttribute` via reflection at runtime:**
  Rejected because reflection-based metadata lookups violate trim/AOT
  discipline, add startup overhead, and do not guarantee compile-time constant
  visibility during static initialization.
- **Hard-coding runner modes inside `galaxy-spikecheck`:** Rejected because
  duplicating runner topology across docs and code invites drift; parsing
  `ci/runners.md` keeps the runner record authoritative.
- **Matching TRX test results solely by raw `testName`:** Rejected because
  xUnit records a skipped `@OsTheory` without parameter arguments while
  executed theory rows include `(param: value)` suffixes; resolving canonical
  `<className>.<name>` from `<TestDefinitions>` handles both facts and
  theories accurately.

## Consequences

- Every published `aot` and `r2r` executable embeds verifiable version, commit,
  target RID, build form, and CI run ID metadata verified live on native legs.
- Silently unexecuted OS-gated tests cause CI failure in the `os-coverage` job.
- Future spike slices (`P00.03+`) reuse `.github/workflows/spike.yml` and are
  mechanically gated by `galaxy-spikecheck` against `ci/runners.md`.

## Update (2026-12-24)

Galaxy no longer supports Intel Macs (`osx-x64`) because Apple is ending
support for them. The supported build, test, publish, and spike matrix is now
`linux-x64`, `linux-arm64`, `linux-musl-x64`, `linux-musl-arm64`, `osx-arm64`,
`win-x64`, and `win-arm64`. Future packages target only these seven RIDs.
Historical spike verdicts and checkpoint evidence retain their original
targets. They do not define the live runner matrix.

NativeAOT and ReadyToRun can be selected independently. Every selected
form still verifies identity and runs its native smoke checks; the
[artifact layout and selection policy](0081-ci-publish-matrix-and-time-budget.md#independent-publish-form-controls)
remain separate from the seven-RID build and test matrix.

## Update (2026-12-26)

Verified reduced PRs can defer the unshipped macOS ReadyToRun form while
retaining NativeAOT and its build-identity checks. See the
[macOS ReadyToRun policy and rollback](0081-ci-publish-matrix-and-time-budget.md#update-2026-12-26-macos-readytorun-deferral).
