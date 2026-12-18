# P00 checkpoint scope audit

Reviewed on 2026-12-18 (UTC): all 23 open Galaxy issues and the 11 spike
verdicts and nine ADRs on `main` at
[`b0f023f`](https://github.com/intergalactive/galaxy/commit/b0f023fd04c567568ced0bc8abc6592ef82fd1ea).
See the [P00 checkpoint](P00.md) for the exit decision and accepted risks.

## Open Galaxy issues

| Issue | Title | P00 disposition |
| --- | --- | --- |
| [#7](https://github.com/intergalactive/galaxy/issues/7) | Track non-blocking G# toolchain gaps discovered during P00 | Recorded: S1 cancellation and analyzers; cross-directory builds. |
| [#24](https://github.com/intergalactive/galaxy/issues/24) | Define bounded JSON-RPC admission refusal semantics | Excluded: P02.02 protocol behavior, not S1 evidence. |
| [#25](https://github.com/intergalactive/galaxy/issues/25) | Define launch-time containment for conformance driver descendants | Excluded: conformance driver ownership, not the P00 child-process test harness or scoped S3 contract. |
| [#26](https://github.com/intergalactive/galaxy/issues/26) | Define a reliable macOS PTY cleanup confirmation contract | Recorded: merged S3 passed the narrower ADR-0033 contract; full drain remains open in #40. |
| [#27](https://github.com/intergalactive/galaxy/issues/27) | Unblock wrapper integration: G# GS9998 after assembly metadata rewrite | Excluded: P02.12 integration depends on an assembly rewrite outside P00. |
| [#28](https://github.com/intergalactive/galaxy/issues/28) | Define wrapper diagnostics for line breaks and invalid log levels | Excluded: P02.12 wrapper diagnostics. |
| [#29](https://github.com/intergalactive/galaxy/issues/29) | Define callback outcome when an open connection cannot enqueue | Excluded: P02.05 callback publication. |
| [#30](https://github.com/intergalactive/galaxy/issues/30) | Define teardown behavior when engine connection cleanup fails or stalls | Excluded: engine connection lifecycle, not spike process cleanup. |
| [#31](https://github.com/intergalactive/galaxy/issues/31) | Define SDK routing errors for malformed callback session IDs | Excluded: SDK callback routing. |
| [#32](https://github.com/intergalactive/galaxy/issues/32) | Define optional status.get host diagnostics contract | Excluded: optional runtime API diagnostics, not the build identity probe. |
| [#33](https://github.com/intergalactive/galaxy/issues/33) | Define SDK stderr pump shutdown ownership and timeout outcome | Excluded: SDK stderr pump behavior. |
| [#34](https://github.com/intergalactive/galaxy/issues/34) | Define SDK child environment logging and Windows case collision rules | Excluded: SDK launch environment policy. |
| [#35](https://github.com/intergalactive/galaxy/issues/35) | Define standalone SDK ownership for exact startup diagnostics | Excluded: portable SDK diagnostics. |
| [#36](https://github.com/intergalactive/galaxy/issues/36) | Define connect logging directory when process file logging is disabled | Excluded: runtime connect response policy. |
| [#37](https://github.com/intergalactive/galaxy/issues/37) | Windows Arm64: child-process clock tests time out without phase diagnostics under concurrent test load | Recorded: P00 harness reliability risk. |
| [#38](https://github.com/intergalactive/galaxy/issues/38) | Define atomic writer behavior for a symlink whose target does not exist | Excluded: the shared atomic writer was not in the tested commit. |
| [#40](https://github.com/intergalactive/galaxy/issues/40) | Define sufficient macOS evidence for a full PTY process-tree drain | Recorded: outside the scoped S3 guarantee. |
| [#41](https://github.com/intergalactive/galaxy/issues/41) | Define permission and ownership preservation for atomic file replacement | Excluded: the shared atomic writer was not in the tested commit. |
| [#42](https://github.com/intergalactive/galaxy/issues/42) | Define SQLite statement-limit and cancellation latency bounds | Recorded: residual S11 latency risk. |
| [#43](https://github.com/intergalactive/galaxy/issues/43) | Define the contract schema authoring profile for code generation | Excluded: typed code generation, not the P01.06 schema bundle that merged early. |
| [#49](https://github.com/intergalactive/galaxy/issues/49) | Decide how phase-exit jobs are triggered and required | Recorded: owner action for the dispatch-only gate. |
| [#50](https://github.com/intergalactive/galaxy/issues/50) | P01.01: generate the typed registration list instead of maintaining it by hand | Excluded: P01.01 registration generation. |
| [#51](https://github.com/intergalactive/galaxy/issues/51) | Add runtime differential coverage for transitive MethodImpl and forwarded interface dispatch | Excluded: P01.01 dispatch coverage. |

## G# gaps and observations

| Source | Gap or observation | P00 disposition |
| --- | --- | --- |
| [S1](../../spikes/S1-transport/VERDICT.md#g-gaps) | [DavidObando/gsharp#6575](https://github.com/DavidObando/gsharp/issues/6575): when a caller passes distinct cancellable tokens to an async iterator's `@EnumeratorCancellation` parameter and to `.WithCancellation(...)`, the G# compiler overwrites the parameter with the latter token. Cancelling the direct token has no effect. | Recorded: link the tokens explicitly with `CancellationTokenSource.CreateLinkedTokenSource` and pass only the linked token; first dependent slice P02.02. |
| [S1](../../spikes/S1-transport/VERDICT.md#g-gaps), [S8](../../spikes/S8-tree-sitter/VERDICT.md#g-gaps), [ADR-0001](../adr/0001-dotnet-11-and-gsharp-toolchain.md#consequences), [ADR-0004](../adr/0004-ci-minute-discipline-and-pr-gating.md) | [DavidObando/gsharp#6576](https://github.com/DavidObando/gsharp/issues/6576): Roslyn diagnostic analyzers do not run during `.gsproj` builds. | Recorded: enforce trim/AOT diagnostics at publish; first dependent slice P01.02. |
| [ADR-0001](../adr/0001-dotnet-11-and-gsharp-toolchain.md#consequences), [ADR-0006](../adr/0006-contract-schema-bundle-and-lint.md) | [DavidObando/gsharp#6577](https://github.com/DavidObando/gsharp/issues/6577): absolute CodeView PDB paths. | Recorded: cross-directory reproducibility risk for P25.02. |
| [S5](../../spikes/S5-keychain/VERDICT.md#g-gaps) | [DavidObando/gsharp#6592](https://github.com/DavidObando/gsharp/issues/6592): C#-style `partial` `@LibraryImport` fails. | Recorded: use blittable `@DllImport` and explicit symbol resolution; no waiting slice. |
| [S9](../../spikes/S9-quickjs/VERDICT.md#g-gaps) | [DavidObando/gsharp#6578](https://github.com/DavidObando/gsharp/issues/6578): implicit unmanaged callback conversion fails. | Recorded: pass `nint(&Method)`; first dependent slice P07.22. |
| [S10](../../spikes/S10-kestrel-ws/VERDICT.md#g-gaps) | [DavidObando/gsharp#6593](https://github.com/DavidObando/gsharp/issues/6593): ASP.NET Core generators fail to load. | Recorded: use a plain `RequestDelegate`; no waiting slice. |
| [S1](../../spikes/S1-transport/VERDICT.md#compiler-analyzer-and-concurrency-primitive-findings) | `await` inside `lock` is rejected (`GS0575`). | Excluded: intentional safety rule, not a gap. |
| [S2](../../spikes/S2-json/VERDICT.md#g-gaps) | `GS0640` auto-property initialization and `GS0380` sealed-base constructor conventions. | Excluded: documented coding conventions; generated DTOs and dispatch passed the spike. |
| [S11](../../spikes/S11-sqlite-yaml/VERDICT.md#g-gaps) | `map` keyword and `$$` interpolation escaping. | Excluded: syntax conventions, not outstanding toolchain defects. |

S3, S4, S6, and S7 report no outstanding G# gap. S8 introduces no new one.
The other ADRs introduce no distinct outstanding G# gap.
