# ADR-0001: .NET 11, G# SDK Toolchain, Layering, and Trim/AOT Discipline

- **Status:** Accepted; Tier 2 dependency list superseded by [ADR-0014](0014-event-envelope-persistence-and-stability.md).
- **Date:** 2026-12-16

## Context

Galaxy's runtime, CLI, TUI, and core libraries are written in G# on .NET and
target self-contained / NativeAOT distribution across Linux (glibc and musl),
macOS, and Windows on x64 and arm64. Starting the repository requires pinning
exact SDK versions, enforcing deterministic compilation, establishing strict
one-way project layering, and enforcing trim/AOT compatibility from the very
first commit so reflection-based patterns never take root.

## Decision

1. **Pinned SDKs (`global.json`):**
   - Pin `.NET SDK` to `11.0.101` (`rollForward: latestPatch`,
     `allowPrerelease: false`) and target `net11.0` across runtime libraries,
     executables, tests, and fixtures by default. See [ADR-0023](0023-dotnet-sdk-options-validation-and-errors.md)
     for the SDK package's consumer targets.
   - Pin `Gsharp.NET.Sdk` to `0.6.85` under `msbuild-sdks`. This version bundles
     the `gsgen` source-generator host (`tools/gsgen/gsgen.dll`) and targets
     `.NET 11` cleanly.
   - SDK bumps are standalone pull requests validated against the full test and
     spike suites.

2. **Centralized, Deterministic Build Configuration:**
   - Manage NuGet package versions centrally in `Directory.Packages.props`
     (`ManagePackageVersionsCentrally=true`).
   - Enable `Deterministic=true`, portable PDBs (`DebugType=portable`),
     `ContinuousIntegrationBuild=true` under CI, and `TreatWarningsAsErrors=true`
     globally in `Directory.Build.props`.
   - Enforce LF line endings via `.gitattributes` and `.editorconfig`.

3. **Strict One-Way Project Layering:**
   - Tier 1 (`src/Galaxy.Base`, `src/Galaxy.Base.Strings`): `Galaxy.Base.Strings`
     has zero project references. `Galaxy.Base` references only
     `Galaxy.Base.Strings` (amended 2026-12-18 by
     [ADR-0024](0024-content-length-and-ndjson-framing.md); bases may depend on
     other bases under [ADR-0005](0005-layering-exposure-and-seam-registry.md)).
   - Tier 2 (`src/Galaxy.Runtime.Core`): references `Galaxy.Base` only.
   - Tier 3 (`src/Galaxy.Runtime`): references `Galaxy.Base` and
     `Galaxy.Runtime.Core` (and optional feature leaves added later).
   - Executables: `src/galaxy-runtime` references `Galaxy.Runtime`;
     `src/Galaxy.Cli` (assembly `galaxy`) references `Galaxy.Base` only and
     never references `Galaxy.Runtime*`. Neither runtime library nor
     `galaxy-runtime` ever references `Galaxy.Cli`.

4. **Trim and NativeAOT Discipline on All `src/` Projects:**
   - Every project under `src/` builds with `IsAotCompatible=true`,
     `IsTrimmable=true`, `EnableTrimAnalyzer=true`, `EnableAotAnalyzer=true`,
     `EnableSingleFileAnalyzer=true`, and
     `JsonSerializerIsReflectionEnabledByDefault=false`. The SDK and string
     catalog's `netstandard2.0` compatibility targets are the exceptions to
     trim/AOT support.
   - Explicitly set `ILLinkWarningLevel=5`, `ILLinkTreatWarningsAsErrors=true`,
     `IlcTreatWarningsAsErrors=true`, `TrimmerSingleWarn=false`, and
     `IlcSingleWarn=false`.
   - **Empirical G# SDK behavior:** `Microsoft.NET.Sdk.targets` imports
     `Microsoft.NET.Sdk.Analyzers.targets` only for `Language == C#` or `VB`,
     which leaves `EffectiveAnalysisLevel` unset on `.gsproj` projects (causing
     `ILLink` to default to `--warn 0` unless `ILLinkWarningLevel=5` is set) and
     prevents Roslyn `ILLink.RoslynAnalyzer.dll` from running during `gsc`
     `CoreCompile`. Full IL-level trim and AOT diagnostics (`IL2026` and
     `IL3050`) are enforced via `IlcCompile` (`ilc`) and trimmed publish
     (`illink`), both emitting exact `.gs` file and line locations and failing
     builds under warnings-as-errors.

5. **Third-Party Attribution and Root Licensing:**
   - Keep `NOTICE` at the repository root containing the verbatim MIT license
     notice from `github.com/microsoft/copilot-sdk`.
   - Omit any root `LICENSE` file while the repository remained private; on
     `2026-12-17`, when the repository became public, added root `LICENSE`
     under the MIT License (`Copyright (c) 2026 intergalactive`).

## Alternatives Considered

- **Targeting `.NET 10` (`net10.0`):** Rejected because `.NET 11.0` (`11.0.101`)
  is GA with the same EOL date (`2028-11-14`) while avoiding a later migration
  and exposing `.NET 11` runtime and G# metadata improvements from day one.
- **Relying solely on `IsAotCompatible=true` without `ILLinkWarningLevel=5`:**
  Rejected because `Microsoft.NET.Sdk.targets` skips `EffectiveAnalysisLevel`
  computation for non-C#/VB languages, silently reducing `ILLink` warning level
  to `0` on `.gsproj` projects.

## Consequences

- Two clean Release builds of all product projects produce byte-identical
  assemblies (verified by SHA-256 comparison in tests). Note that `gsc`
  `0.6.85` currently writes the absolute PDB path into the PE CodeView debug
  directory even under `ContinuousIntegrationBuild=true`, so cross-directory
  path-independent reproducibility requires upstream `PathMap` / CodeView
  filename normalization in `gsc` ([DavidObando/gsharp#6577](https://github.com/DavidObando/gsharp/issues/6577))
  before the reproducible release build in `P25.02`.
- Reflection-based `System.Text.Json` serialization fails both runtime execution
  (`InvalidOperationException`) and IL trim/AOT analysis (`IL2026` and `IL3050`).
- Upstream G# SDK support for build-time trim/AOT diagnostic analysis (equivalent
  to `ILLink.RoslynAnalyzer`) remains desirable so `dotnet build` catches
  `IL2026`/`IL3050` prior to `IlcCompile` or publish
  ([DavidObando/gsharp#6576](https://github.com/DavidObando/gsharp/issues/6576), first dependent slice `P01.02`).
