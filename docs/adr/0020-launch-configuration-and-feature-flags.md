# ADR-0020: Launch Configuration Model, Explicit-Configuration Guard, and Feature-Flag Registry

- **Status:** Accepted
- **Date:** 2026-12-17

The environment-access decision below was superseded by
[ADR-0025](0025-environment-knob-registry.md). Launch configuration and
feature-flag decisions remain in effect.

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

- **Operational-Knob Accessor and Compiled-IL Guard (superseded by ADR-0025):**
  The original `OperationalKnobEnvironment`
  was the dedicated runtime accessor for the 22 operational-knob environment
  variables of `01 §11.1`, rejecting `GALAXY_HOME`, home-directory variables,
  credentials, out-of-scope knobs, and all feature-flag names with
  `ArgumentException`. Separately authorized test infrastructure (the
  release-stripped `GALAXY_TEST_CLOCK` hook in
  [RuntimeClock](../../src/Galaxy.Base/Time/RuntimeClock.gs)) stayed isolated in
  its own accessor rather than widening the operational-knob allowlist. For
  `09 §18.1` secret redaction, `OperationalKnobEnvironment` exposed only an
  internal one-way `IRedactionEnvironmentSink` registration (`SetOnce`) and a
  zero-argument public `TriggerRedactionRefresh()` method over the fixed 16
  known secret variable names — never taking arbitrary variable names or raw
  callbacks from callers.
  The original `ExplicitConfigurationGuard`
  scanned all compiled runtime product assemblies (`Tier.Base`, `Tier.Core`,
  `Tier.Leaf`, `Tier.Assembly`, `Tier.Host`) via `Galaxy.Architecture.Metadata`
  and failed on any call or delegate load (`ldftn`/`ldvirtftn`) targeting
  `Environment.GetEnvironmentVariable` outside `Galaxy.Base`'s
  `OperationalKnobEnvironment` or `RuntimeClock::CreateForProcess`, or
  targeting `Environment.GetEnvironmentVariables`,
  `Environment.ExpandEnvironmentVariables`, `Environment.GetFolderPath`,
  `ProcessStartInfo.Environment`, or `ProcessStartInfo.EnvironmentVariables`
  anywhere in runtime assemblies. Client assemblies (`Galaxy.Cli`) remain
  exempt because the CLI maps user environment conventions into explicit
  runtime options.

- **Static Feature-Flag Catalog and Built-Feature Marks:**
  [FeatureFlagCatalog](../../src/Galaxy.Base/FeatureFlags/FeatureFlagCatalog.gs)
  (paired with the transcribed
  [catalog.json](../../src/Galaxy.Base/FeatureFlags/catalog.json) data file,
  using the exact `experimental_description` field name)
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
  evaluates flags in three steps: (1) either built-in defaults resolved against
  `isExperimentalMode` or a host-supplied base map (exclusive step-1 sources;
  omitted entries in a host base map default to `false`), (2) merged settings
  inputs (`memory.enabled`, `toolSearch`, `contextManagementTools`,
  `subagents.contextManagementTools`, `enabledFeatureFlags`, and managed
  policy), and (3) per-session overrides. Lookups and overrides are
  case-insensitive across canonical names and aliases, and unknown names are
  ignored. The runtime-scope provider gates (`GITHUB_COPILOT_PROVIDER` and
  `CLAUDE_AGENT_PROVIDER`) resolve once per `EngineScope` (`SetOnce<RuntimeProviderGates>`)
  from steps 1–2 only and latch atomically before any session is admitted so
  every session on the engine observes identical gate values; policy fails
  closed when managed policy is `Undetermined`, availability fails open when
  `Unknown`, and neither launch options nor per-session overrides can alter
  either gate. `SessionScope` serializes flag-service publication with
  synchronous and asynchronous teardown so no published service can escape
  disposal. `FeatureFlagService` drains observer notifications through a
  FIFO serialized publisher loop outside the state lock (preserving strict
  monotonic revision order under concurrent and reentrant updates, guarded by
  current-service checks) and returns O(1) immutable `FeatureFlagSnapshot`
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
- Placing `LaunchConfiguration`, the [environment knob registry](0025-environment-knob-registry.md),
  `FeatureFlagCatalog`, `FeatureFlagRegistry`, and `FeatureFlagResolver` in
  `Galaxy.Base` allows both the runtime and `Galaxy.Cli` to share one exact
  catalog and gate-resolution implementation without violating layering rules.
- Subsequent slices add CLI/argv parsing, startup validation, `connect`
  `runtimeConfiguration` reporting, and settings-file ingestion onto these
  immutable foundations without changing their invariants.
