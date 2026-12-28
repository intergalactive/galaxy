# RID policy replay: exact blockers

This audit replays the 60-merge sample in [ADR-0183](adr/0183-default-pr-rids-for-managed-work.md).
It uses the 60 merged `main` PRs returned in GitHub PR-list order as of
2026-12-28 09:31:16 UTC. The path list is checked against the merge commit
and its first parent with rename detection disabled. Labels are the latest
available values, not a historical event timeline. The starting policy is
`86b4a327`. The rule counts below count distinct PRs within the 36
explicit-full cases; rules overlap, so their counts do not sum to 36.
The following trigger lists and judgments describe the historical
policies, not the [current whole-source audit](#whole-source-audit-replay).

## Explicit-full triggers in the starting policy

- `.github/workflows/*` (**11**): `.github/workflows/bench.yml` (#555, #612,
  #618); `.github/workflows/benchmark-matrix.yml` (#555, #612, #618);
  `.github/workflows/ci-target.yml` (#537, #541, #588, #598);
  `.github/workflows/ci.yml` (#535, #537, #547, #561, #574);
  `.github/workflows/main-ci-reporter.yml` (#561);
  `.github/workflows/pilot-validation.yml` (#541). Keep full.
- `ci/*` (**20**): `ci/Graph/Program.cs` (#547); `ci/checkpoint_p02.py`
  (#574); `ci/ci_metrics.py` (#541); `ci/classify_changes.py` (#575);
  `ci/clean_build_policy.py` (#537); `ci/compare_component_shadow.py`
  (#547, #549, #575); `ci/component-map.json` (#549, #575);
  `ci/component_shadow.py` (#547, #549, #575); `ci/prepare_pilot_sample.py`
  (#541); `ci/project-graph.json` (#547, #549, #555, #574, #575, #580,
  #586, #593, #595, #601, #603); `ci/publish-and-verify.ps1` (#537, #541,
  #607); `ci/publish-and-verify.sh` (#535, #537, #541, #591);
  `ci/report-startup.sh` (#555, #612, #618); `ci/report_main_failure.py`
  (#561); `ci/report_scheduled_failure.py` (#561); `ci/runners.md` (#607);
  `ci/test_checkpoint_p02.py` (#574); `ci/test_ci_metrics.py` (#541, #591,
  #607); `ci/test_component_shadow.py` (#547, #549, #575);
  `ci/test_prepare_pilot_sample.py` (#541); `ci/test_publish_forms.py` (#535,
  #537, #541); `ci/test_report_main_failure.py` (#561);
  `ci/test_schema_gates.py` (#535, #537, #547); `ci/test_test_tiers.py`
  (#536, #537); `ci/test_verify_startup_environment.py` (#535);
  `ci/verify-startup-environment.py` (#535); `ci/verify_test_tiers.py`
  (#536, #537). Only the generated `ci/project-graph.json` is exempt:
  it is advisory data, not CI code or policy. Its 11 hits co-occur with
  other explicit hits in this cohort.
- `*.gsproj` (**7**): `bench/Galaxy.Bench/Galaxy.Bench.gsproj` (#555);
  `src/Galaxy.Runtime.Core/Galaxy.Runtime.Core.gsproj` (#593, #601, #603);
  `src/Galaxy.Runtime.Replay/Galaxy.Runtime.Replay.gsproj` (#595);
  `src/Galaxy.Runtime.Tools/Galaxy.Runtime.Tools.gsproj` (#601, #603);
  `src/Galaxy.Runtime/Galaxy.Runtime.gsproj` (#595);
  `test/Galaxy.Architecture.Tests/Galaxy.Architecture.Tests.gsproj` (#586);
  `test/Galaxy.Base.Tests/Galaxy.Base.Tests.gsproj` (#580, #595).
  `ProjectReference` to an approved managed project and simple linked
  `src/Shared` source items can be reduced; package, target, property,
  conditional, or non-reviewed reference edits remain full.
- `.gitattributes` (**1**): `.gitattributes` (#580). Keep full: checkout bytes
  and line-ending policy.
- `src/Galaxy.Base/IO/*` (**1**):
  `src/Galaxy.Base/IO/UnixFilePermissions.gs` (#578). Keep full.
- `src/Galaxy.Base/Network/*` (**2**):
  `src/Galaxy.Base/Network/RetryDelay.gs` (#557);
  `src/Galaxy.Base/Network/WireResponse.gs` (#557, #579). Retry math and
  managed error-envelope parsing are eligible; socket error mapping is not.
- `src/Galaxy.Runtime.Core/Hosting/*` (**1**):
  `src/Galaxy.Runtime.Core/Hosting/StandaloneSessionHost.gs` (#604).
  The standalone session adapter is managed; the PR still touches actual
  local persistence and host paths.
- `src/Galaxy.Runtime.Core/Network/*` (**8**):
  `src/Galaxy.Runtime.Core/Network/EngineFetch.gs` (#538, #548, #555,
  #557, #559, #595); `src/Galaxy.Runtime.Core/Network/FetchStream.gs`
  (#555, #559); `src/Galaxy.Runtime.Core/Network/ProviderHttpClient.gs`
  (#555, #557, #559, #595, #622, #640). Model/turn assembly, request
  headers, and managed response adaptation are eligible. Dialing, hop
  changes, stream cancellation/lifetime, TLS and socket-error mapping are not.
- `src/Galaxy.Sdk/Connection/*` (**2**):
  `src/Galaxy.Sdk/Connection/ClientConfiguration.gs` (#531, #576);
  `src/Galaxy.Sdk/Connection/SdkClientConnection.gs` (#531, #576);
  `src/Galaxy.Sdk/Connection/SdkModelsList.gs` (#531). Model-list mapping
  is managed. Keep the real socket/stream connection and OS-specific
  path/secret-store configuration full.
- `test/Fixtures/*` (**3**): `test/Fixtures/AnthropicStreams/replay-reply.sse`
  (#580); `test/Fixtures/Architecture/RethrowFixture/RethrowFixture.cs`
  (#554); `test/Fixtures/SdkTrimProbe/Program.cs` (#576). The first is data;
  the second is a managed IL fixture. The SDK trim probe remains full.
- `test/Galaxy.Architecture.Tests/NativeCatalogTests.gs` (**1**):
  `test/Galaxy.Architecture.Tests/NativeCatalogTests.gs` (#536). Keep full.
- `test/Galaxy.Base.Tests/IdleStartupTests.gs` (**1**):
  `test/Galaxy.Base.Tests/IdleStartupTests.gs` (#600). Keep full.
- `test/Galaxy.Base.Tests/StandaloneTcpTests.gs` (**1**):
  `test/Galaxy.Base.Tests/StandaloneTcpTests.gs` (#596). Keep full.
- `test/Galaxy.Runtime.Replay.Tests/NativeReplayTrimTests.gs` (**1**):
  `test/Galaxy.Runtime.Replay.Tests/NativeReplayTrimTests.gs` (#536).
  Keep full.

Neither generated contracts, ADRs, string catalog data nor the
async-discipline suppression file hit an explicit-full rule. The
suppression file still guards added/deleted platform signatures.

## Source-guard triggers in the starting policy

These are all exact paths that triggered the guard in the 15 source-only
cases. A path may have more than one finding because the original scanner
looked at both complete blobs, rather than the edited portion.

| Path | PRs | Judgment |
| --- | --- | --- |
| `src/Galaxy.Base/Replay/RecordingReader.gs` | #570 | Real cross-platform recorded origins and path semantics; keep full. |
| `src/Galaxy.Runtime.Core/Agent/SendRequests.gs` | #589, #592 | Actual path validation exists; managed request edits separate from it need not force full. |
| `src/Galaxy.Runtime.Core/Agent/UserMessageTemplate.gs` | #544, #569 | Real Windows path, separator and relative-path logic; keep full. |
| `src/Galaxy.Runtime.Core/Events/SessionEventDelivery.gs` | #589 | `Process` is the managed runtime scope, not the OS process API. |
| `src/Galaxy.Runtime.Core/PromptPreparation/SessionPromptInputs.gs` | #572, #589, #592 | Contains actual OS metadata selection. Keep changes to it full, not unrelated prompt assembly. |
| `src/Galaxy.Runtime.Core/Scopes/ConnectionScope.gs` | #589 | `Process` is a managed scope; the matched member call does not launch a process. |
| `src/Galaxy.Runtime.Core/Scopes/LiveSession.gs` | #563, #589 | Real OS-specific tool facts coexist with managed session state and event logic. |
| `src/Galaxy.Runtime.Core/SessionCreate.gs` | #589 | OS branch and path selection changed; keep full. |
| `src/Galaxy.Runtime.Core/SessionToolSurface.gs` | #589 | OS-specific built-in tool fact handling changed; keep full. |
| `test/Galaxy.Architecture.Tests/RequestPipelineTests.gs` | #589 | In-process runtime and fixture paths, not an OS process. Real host observations still use the hunk guard. |
| `test/Galaxy.Architecture.Tests/SystemPromptPurityTests.gs` | #539 | Reads managed build output by fixture path, not host path semantics. |
| `test/Galaxy.Base.Tests/BuiltinToolPlanTests.gs` | #567 | Existing managed probe launch and golden reads; edited synthetic tool-plan cases do not alter the probe. |
| `test/Galaxy.Base.Tests/PreparedPromptContextTests.gs` | #589 | OS environment-name branch exists; only changes separate from it can be reduced. |
| `test/Galaxy.Base.Tests/Protocol/SessionHostTests.gs` | #589 | Accesses the in-process managed host via the `Process` property. |
| `test/Galaxy.Base.Tests/Protocol/SessionKernelTests.gs` | #563, #589 | Managed assertions use temp settings fixtures; actual path and OS changes still guard. |
| `test/Galaxy.Base.Tests/ProviderDispatchTests.gs` | #562, #566, #568, #572, #589, #608, #620 | Process, absolute-path and fixture I/O cases exist; unrelated model dispatch scenarios do not change them. |
| `test/Galaxy.Base.Tests/RecordingReaderTests.gs` | #570 | New fixture exercises relocated origins; keep full with the reader. |
| `test/Galaxy.Base.Tests/SystemPromptAssemblerTests.gs` | #572, #589, #539 | Reads golden prompt data; prompt changes are managed. |
| `test/Galaxy.Base.Tests/UserMessageTemplateTests.gs` | #544, #569 | Genuine UNC, Win32 limits and path fixture coverage; keep full. |
| `test/Galaxy.SchemaGen.Tests/SessionEventUnionTests.gs` | #608 | File also contains a real NativeAOT fixture; #608 edited separate managed schema assertions. |
| `test/Galaxy.StringCatalog.Tests/VerificationTests.gs` | #539, #610 | Exact catalog-map reads and managed checks do not alter host file lookup semantics. |
| `tools/Galaxy.StringCatalog/Program.gs` | #539 | Catalog-map read is data; other CLI path/build-artifact operations still guard. |

## Refined replay

| Result | Deployed baseline | Starting PR policy | Refined PR policy |
| --- | ---: | ---: | ---: |
| Full | 60 | 54 | 37 |
| Reduced | 0 | 6 | 23 |

The 17 additional reduced merges are #538, #539, #562, #563, #566,
#567, #568, #572, #579, #592, #601, #608, #610, #620, #622, #630
and #640. The 28 PRs with a phase slice in the title went from one
to 11 reduced. That count includes cross-cutting slices, not just
ordinary managed changes. The other 17 still have a concrete full
reason:

- CI scripts or workflow edits: #555, #574, #612, #618.
- Checkout normalization or package dependency edits: #580, #593.
- Unix permissions, path normalization or local persistence:
  #544, #578, #604.
- OS-specific built-in tool or prompt facts: #548, #589, #603.
- SDK connection and trim coverage: #531, #576.
- Real provider transport hop, cancellation or routing changes:
  #557, #559, #595. #595 also has unreviewed runtime-registration paths.

The four omitted legs cost a historical median of **106 runner-minutes**
(90–131). This is not a hosted post-change measurement. The existing
Linux-once clean-build tier could apply to more eligible reduced PRs under
that proposal.

## Reviewed exact-path replay

| Result | Deployed baseline | Starting PR policy | Hunk-guard policy | Exact-path policy |
| --- | ---: | ---: | ---: | ---: |
| Full | 60 | 54 | 37 | 59 |
| Reduced | 0 | 6 | 23 | 1 |
| Reduced among the 28 P03-titled merges | 0 | 1 | 11 | 0 |

After review, a file containing host-sensitive behavior stays full even
when nearby edits look portable. Of the 59 full plans, 58 touch an
out-of-scope path, and one is forced by `ci:full`. The only reduced merge
was #581, with the three default RIDs. The most frequent out-of-scope paths
were `test/Galaxy.Architecture.Tests/async-discipline-suppressions.txt`
(27 PRs), `test/Galaxy.Base.Tests/ProviderDispatchTests.gs` (19), and
`src/Galaxy.Runtime.Core/Agent/ModelClient.gs` (15); counts overlap.

The exact map still covers generated schema and contract inputs, catalog
data, and `ci/project-graph.json`. It excludes mixed files such as provider
transport, host environment selection, and replay path normalization.
A link to `src/Shared/WindowsProcessStructures.gs` stays full even when
only the project file changes. At the historical median the single
eligible merge represents about **106 runner-minutes** saved across this
sample, not a hosted post-change guarantee.

## Whole-source audit replay

| Result | Deployed baseline | Exact-path policy | Whole-source audit |
| --- | ---: | ---: | ---: |
| Full | 60 | 59 | 51 |
| Reduced | 0 | 1 | 9 |
| Reduced among the 28 P03-titled merges | 0 | 0 | 3 |

The nine reduced merges were #539, #551, #554, #581, #610, #619, #623,
#625, and #631. Each omitted `linux-arm64`, `linux-musl-x64`, `osx-arm64`,
and `win-arm64`. At the historical median of 106 runner-minutes per
eligible PR, the replay models **954 runner-minutes saved**, or **848
more** than the exact-path policy. This is not an observed hosted saving.

Of the 51 full runs, 18 matched a hard path or file-type rule, 31
triggered the whole-source audit, one changed project metadata outside
the safe cases, and one was forced by `ci:full`. Source files with real
platform behavior force full even when the patch touches unrelated lines:
`ProviderDispatchTests.gs` contains real sockets and TLS tests;
`SessionPromptInputs.gs` selects OS-specific home variables; and
`ProviderHttpClient.gs` maps socket exceptions. The audit no longer
treats suppressions, new paths with recognized file types, or
ordinary managed deadlines and cancellation as platform signals.

The replay reads each merge commit and its first parent with the current
[classifier](../ci/classify_changes.py) and
[platform audit](../ci/audit_rid_platform.py). It compares Git's
rename-disabled path list with GitHub's merged PR file list before
applying the captured labels.
