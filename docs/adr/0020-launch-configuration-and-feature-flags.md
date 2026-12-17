# ADR-0020: Launch Configuration Model, Explicit-Configuration Guard, and Feature-Flag Registry

- **Status:** Accepted
- **Date:** 2026-12-17

## Context

Galaxy follows an explicit-configuration model: the runtime reads no home
directory (`GALAXY_HOME`, `~/.galaxy`, or OS `SpecialFolder` paths), no
ambient credentials, and no feature-flag environment variables. Every option
that controls data storage, user-authored configuration sources, secret
storage, offline egress, and logging is supplied explicitly by the launcher
and remains fixed for the engine's lifetime. At the same time, feature flags
require a single static catalog shared across the runtime and CLI, built-feature
marks tied to link-time seam registrations, deterministic three-step
resolution, runtime-scope provider gates that per-session overrides cannot
alter, and immutable per-model-run snapshots.

## Decision

- **Immutable Launch Configuration:**
  [LaunchConfiguration](../../src/Galaxy.Base/Configuration/LaunchConfiguration.gs)
  in `Galaxy.Base` models every runtime launch option with typed, init-only
  fields and `ImmutableArray<string>` collections defensively copied by
  `LaunchConfigurationBuilder`. Missing options default strictly to off, none,
  or in-memory (`SecretStoreKind.Memory`, `Offline = false`,
  `LogDirectory = nil`, `FileLoggingEnabled = false`, `ProxyMode.Environment`,
  `RuntimeLogLevel.Info`).
  [EngineScope](../../src/Galaxy.Runtime.Core/Scopes/EngineScope.gs) stores
  the configuration in a P7 `SetOnce<LaunchConfiguration>` slot initialized at
  engine start; any subsequent write attempt throws `InvalidOperationException`.

- **Operational-Knob Accessor and Compiled-IL Guard:**
  [OperationalKnobEnvironment](../../src/Galaxy.Base/Configuration/OperationalKnobEnvironment.gs)
  is the single runtime type permitted to call
  `Environment.GetEnvironmentVariable(string)`. Its strongly-typed
  `OperationalKnob` enum and static `AllowedKnobNames` allowlist cover only
  explicit runtime operational knobs (including the test-only clock hook used
  by [RuntimeClock](../../src/Galaxy.Base/Time/RuntimeClock.gs)) and reject
  `GALAXY_HOME`, home-directory variables, credentials, and all feature-flag
  names with `ArgumentException`. A separate one-way
  `RefreshRedactionValues` entry point feeds live values of known secret
  environment variables directly to the secret-redaction filter callback
  without exposing them as configuration.
  [ExplicitConfigurationGuard](../../test/Galaxy.Architecture.Tests/ExplicitConfigurationGuard.gs)
  scans all compiled runtime product assemblies (`Tier.Base`, `Tier.Core`,
  `Tier.Leaf`, `Tier.Assembly`, `Tier.Host`) via `Galaxy.Architecture.Metadata`
  and fails on any call or delegate load (`ldftn`/`ldvirtftn`) targeting
  `Environment.GetEnvironmentVariable` outside `Galaxy.Base`'s
  `OperationalKnobEnvironment`, or targeting
  `Environment.GetEnvironmentVariables`,
  `Environment.ExpandEnvironmentVariables`, or `Environment.GetFolderPath`
  anywhere in runtime assemblies. Client assemblies (`Galaxy.Cli`) remain
  exempt because the CLI maps user environment conventions into explicit
  runtime options.

- **Static Feature-Flag Catalog and Built-Feature Marks:**
  [FeatureFlagCatalog](../../src/Galaxy.Base/FeatureFlags/FeatureFlagCatalog.gs)
  (paired with the transcribed
  [catalog.json](../../src/Galaxy.Base/FeatureFlags/catalog.json) data file)
  defines every canonical flag with its individual `Availability`
  (`On`, `Off`, `Experimental` — no group defaults), aliases, runtime-scope
  marker, and `ExperimentalDescription`. Any unlisted name is unknown and
  ignored. Feature slices mark the flags their built features consume by
  implementing `IFeatureFlagConsumer` on their
  [ADR-0005](0005-layering-exposure-and-seam-registry.md) `IFeatureHook`
  registration. [SeamRegistry](../../src/Galaxy.Runtime.Core/SeamRegistry.gs)
  validates each marked name against `FeatureFlagCatalog` at registration time
  and freezes an immutable
  [FeatureFlagRegistry](../../src/Galaxy.Base/FeatureFlags/FeatureFlagRegistry.gs)
  at `Build()`, exposed read-only on `SeamRegistry` and `ProcessScope`
  (R3 option 1; reviewed in
  [core-exposed.txt](../../test/Galaxy.Architecture.Tests/core-exposed.txt)
  with zero exposed `[ProcessGlobalMutator]` members). User-facing lists
  (`MarkedFlags`, `UserFacingFlags`, `UserFacingExperimentalFlags`) return
  only marked entries while unmarked catalog rows remain internal and still
  resolve normally.

- **Three-Step Resolver, Provider Gates, and Immutable Model-Run Snapshots:**
  [FeatureFlagResolver](../../src/Galaxy.Base/FeatureFlags/FeatureFlagResolver.gs)
  evaluates flags in three steps: (1) built-in defaults against
  `isExperimentalMode` (or a host base map), (2) merged settings inputs
  (`memory.enabled`, `toolSearch`, `contextManagementTools`,
  `subagents.contextManagementTools`, `enabledFeatureFlags`, and managed
  policy), and (3) per-session overrides. Lookups and overrides are
  case-insensitive across canonical names and aliases, and unknown names are
  ignored. The runtime-scope provider gates (`GITHUB_COPILOT_PROVIDER` and
  `CLAUDE_AGENT_PROVIDER`) resolve once per `EngineScope` (`SetOnce<RuntimeProviderGates>`)
  from steps 1–2 only; policy fails closed when managed policy is
  `Undetermined`, availability fails open when `Unknown`, and neither launch
  options nor per-session overrides can alter either gate.
  `FeatureFlagService` publishes ordered observer notifications guarded by
  current-service checks and returns O(1) immutable `FeatureFlagSnapshot`
  instances per model run so subsequent per-session overrides never mutate
  in-flight runs.

## Alternatives Considered

- **Runtime reflection or JSON parsing on startup for the catalog:** Rejected
  to keep startup allocation-minimal and completely free of NativeAOT/trim
  reflection metadata (`IL2xxx`/`IL3xxx`). Keeping `catalog.json` verified
  against the compiled static table by unit tests preserves a machine-readable
  artifact without runtime reflection.
- **Roslyn analyzer for explicit-configuration enforcement:** Rejected because
  G# builds do not rely on Roslyn analyzers; scanning compiled IL with
  `Galaxy.Architecture.Metadata` enforces the invariant uniformly across all
  runtime assemblies, including async state machines and closures.
- **Separate mutable flag-mark registry outside `SeamRegistry`:** Rejected
  because tying marks directly to P01.01 feature-hook registrations guarantees
  that compiled-out features never leak unmarked flags into user-facing lists
  and freezes marks alongside seam registration.

## Consequences

- Every runtime assembly stays free of direct environment and home-directory
  access, enforced automatically on every build by
  [RepositoryTests](../../test/Galaxy.Architecture.Tests/RepositoryTests.gs)
  and verified against negative fixtures in
  [ExplicitConfigurationGuardTests](../../test/Galaxy.Architecture.Tests/ExplicitConfigurationGuardTests.gs).
- Placing `LaunchConfiguration`, `OperationalKnobEnvironment`,
  `FeatureFlagCatalog`, `FeatureFlagRegistry`, and `FeatureFlagResolver` in
  `Galaxy.Base` allows both the runtime and `Galaxy.Cli` to share one exact
  catalog and gate-resolution implementation without violating layering rules.
- Subsequent slices add CLI/argv parsing, startup validation, `connect`
  `runtimeConfiguration` reporting, and settings-file ingestion onto these
  immutable foundations without changing their invariants.
