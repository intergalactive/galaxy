package Galaxy.Base.Tests

import Galaxy.Base.Configuration
import Galaxy.Base.FeatureFlags
import Galaxy.Runtime
import Galaxy.Runtime.Core
import Galaxy.Testing.Common
import System
import System.Collections.Generic
import System.IO
import System.Linq
import System.Text.Json
import System.Threading
import System.Threading.Tasks
import Xunit

public class FeatureFlagRegistryTests {
    private data class ExpectedCatalogRow(
        Name string,
        Aliases []string,
        Availability FeatureFlagAvailability,
        IsRuntimeScope bool,
        RequiresExperimentalDescription bool
    )

    private class MarkedFeatureHook : ISessionConstruction, ISessionControl, INativeSessionExecution,
                                      IMethodInvocation, ILifecycleProvider, ICompaction, IFeatureFlagConsumer {
        private let id string
        private let flags []string

        public init(id string, flags []string) {
            this.id = id
            this.flags = flags
        }

        public prop FeatureId string -> id
        public prop ConsumedFeatureFlags IReadOnlyList[string] -> flags
    }

    private func ExpectedSpecRows() []ExpectedCatalogRow {
        let none = Array.Empty[string]()
        return []ExpectedCatalogRow{
            // Agent loop
            ExpectedCatalogRow("AUTOPILOT_NO_PROGRESS_STOP", none, FeatureFlagAvailability.Experimental, false, true),
            ExpectedCatalogRow("STREAM_INTERRUPTION_RECOVERY", none, FeatureFlagAvailability.Off, false, false),
            ExpectedCatalogRow("REASONING_EXHAUSTION_RECOVERY", none, FeatureFlagAvailability.Off, false, false),
            ExpectedCatalogRow("DECISIONS_API", none, FeatureFlagAvailability.Experimental, false, true),

            // Models
            ExpectedCatalogRow("THINKING_DISPLAY_UPDATES", none, FeatureFlagAvailability.Off, false, false),
            ExpectedCatalogRow("CLAUDE_OPUS5_REFUSAL_FALLBACK", none, FeatureFlagAvailability.Off, false, false),

            // Tools
            ExpectedCatalogRow("TOOL_SEARCH", none, FeatureFlagAvailability.Experimental, false, true),
            ExpectedCatalogRow("TOOL_SEARCH_DISABLED", none, FeatureFlagAvailability.Off, false, false),
            ExpectedCatalogRow("TOOL_SEARCH_ANTHROPIC", none, FeatureFlagAvailability.On, false, false),
            ExpectedCatalogRow("TOOL_SEARCH_OPENAI", none, FeatureFlagAvailability.On, false, false),
            ExpectedCatalogRow("GENERIC_CLIENT_TOOL_SEARCH", none, FeatureFlagAvailability.Off, false, false),
            ExpectedCatalogRow("BUILTIN_TOOL_DEFERRAL", []string{"galaxy_builtin_tool_deferral"}, FeatureFlagAvailability.Off, false, false),
            ExpectedCatalogRow("STABLE_MODE_TOOLS", []string{"galaxy_stable_mode_tools"}, FeatureFlagAvailability.Off, false, false),
            ExpectedCatalogRow("TOOL_CALL_REPAIR", none, FeatureFlagAvailability.Off, false, false),
            ExpectedCatalogRow("EDIT_RESULT_FEEDBACK", none, FeatureFlagAvailability.Off, false, false),
            ExpectedCatalogRow("EDIT_BATCHING_EXAMPLES_ABLATION", none, FeatureFlagAvailability.Off, false, false),
            ExpectedCatalogRow("REDUCE_USER_INTERVENTION_PROMPTS", none, FeatureFlagAvailability.Off, false, false),
            ExpectedCatalogRow("SHELL_SPILL_HEAD_TAIL", none, FeatureFlagAvailability.Off, false, false),
            ExpectedCatalogRow("SHELL_GUIDANCE_DEDUPE", []string{"galaxy_shell_guidance_dedupe"}, FeatureFlagAvailability.Off, false, false),
            ExpectedCatalogRow("SHELL_PASSWORD_PROMPTS", none, FeatureFlagAvailability.Experimental, false, true),

            // Agents
            ExpectedCatalogRow("STOP_AGENT", none, FeatureFlagAvailability.Off, false, false),
            ExpectedCatalogRow("EXECUTION_SUBAGENT", none, FeatureFlagAvailability.Off, false, false),
            ExpectedCatalogRow("REMOVE_TASK_SUBAGENT", none, FeatureFlagAvailability.Off, false, false),
            ExpectedCatalogRow("TASK_AGENT_LIST_PIN", none, FeatureFlagAvailability.Off, false, false),
            ExpectedCatalogRow("REPO_CONTEXT_SIDEKICK_AGENT", none, FeatureFlagAvailability.Off, false, false),
            ExpectedCatalogRow("REPO_CONTEXT_SIDEKICK_AGENT_FULL", none, FeatureFlagAvailability.Off, false, false),
            ExpectedCatalogRow("SESSION_SEARCH_SIDEKICK_AGENT", none, FeatureFlagAvailability.Off, false, false),

            // Context and memory
            ExpectedCatalogRow("galaxy-feature-agentic-memory", none, FeatureFlagAvailability.On, false, false),
            ExpectedCatalogRow("galaxy-feature-agentic-memory-disabled", none, FeatureFlagAvailability.Off, false, false),
            ExpectedCatalogRow("CONTEXT_MANAGEMENT_TOOLS", none, FeatureFlagAvailability.Off, false, false),
            ExpectedCatalogRow("CONTEXT_MANAGEMENT_TOOLS_SUBAGENTS", none, FeatureFlagAvailability.Off, false, false),
            ExpectedCatalogRow("CONTEXT_MANAGEMENT_TOOLS_ISOLATED", none, FeatureFlagAvailability.Off, false, false),
            ExpectedCatalogRow("COMPACTION_PROGRESS_DEADLINE", none, FeatureFlagAvailability.Off, false, false),
            ExpectedCatalogRow("DYNAMIC_INSTRUCTIONS_RETRIEVAL", none, FeatureFlagAvailability.Off, false, false),
            ExpectedCatalogRow("DYNAMIC_INSTRUCTIONS_RETRIEVAL_MCP", none, FeatureFlagAvailability.Off, false, false),
            ExpectedCatalogRow("CHILD_CUSTOM_INSTRUCTIONS", none, FeatureFlagAvailability.Off, false, false),
            ExpectedCatalogRow("EDIT_INSTRUCTION_DISCOVERY", none, FeatureFlagAvailability.Off, false, false),
            ExpectedCatalogRow("CHILD_ON_DEMAND_INSTRUCTION_STATE_ISOLATION", none, FeatureFlagAvailability.Off, false, false),

            // Transport
            ExpectedCatalogRow("WEBSOCKET_COMPACTION_FORK_LANE", none, FeatureFlagAvailability.Off, false, false),

            // MCP and extensibility
            ExpectedCatalogRow("MCP_APPS", none, FeatureFlagAvailability.Off, false, false),
            ExpectedCatalogRow("MCP_SKILLS", none, FeatureFlagAvailability.Off, false, false),
            ExpectedCatalogRow("MCP_TASKS", none, FeatureFlagAvailability.Off, false, false),
            ExpectedCatalogRow("MCP_REGISTRY_INSTALL", none, FeatureFlagAvailability.On, false, false),
            ExpectedCatalogRow("MANAGED_MCP_SERVERS", none, FeatureFlagAvailability.Off, false, false),
            ExpectedCatalogRow("EXTENSIONS", none, FeatureFlagAvailability.Experimental, false, true),
            ExpectedCatalogRow("DISABLE_ADDITIONAL_DIRECTORY_HOOKS", none, FeatureFlagAvailability.Off, false, false),

            // Sessions
            ExpectedCatalogRow("BACKGROUND_SESSIONS", none, FeatureFlagAvailability.On, false, false),
            ExpectedCatalogRow("WORKTREE", none, FeatureFlagAvailability.On, false, false),

            // Safety
            ExpectedCatalogRow("SANDBOX", none, FeatureFlagAvailability.On, false, false),
            ExpectedCatalogRow("AUTO_APPROVAL", none, FeatureFlagAvailability.On, false, false),
            ExpectedCatalogRow("FIDES_IFC", none, FeatureFlagAvailability.Off, false, false),

            // GitHub
            ExpectedCatalogRow("GITHUB_LAYER", none, FeatureFlagAvailability.On, false, false),

            // Diagnostics
            ExpectedCatalogRow("LIFECYCLE_DIAGNOSTICS_PERSISTENCE", none, FeatureFlagAvailability.Off, false, false),
            ExpectedCatalogRow("COLLECT_DEBUG_LOGS", none, FeatureFlagAvailability.On, false, false),

            // UI
            ExpectedCatalogRow("INLINE_IMAGES", none, FeatureFlagAvailability.On, false, false),
            ExpectedCatalogRow("INLINE_IMAGES_SIXEL", none, FeatureFlagAvailability.Off, false, false),
            ExpectedCatalogRow("CONCISE_TRANSCRIPT", none, FeatureFlagAvailability.Off, false, false),
            ExpectedCatalogRow("SESSIONS_SIDEBAR_TAB", none, FeatureFlagAvailability.On, false, false),
            ExpectedCatalogRow("VOICE", none, FeatureFlagAvailability.On, false, false),
            ExpectedCatalogRow("TASKBAR_PRESENCE", none, FeatureFlagAvailability.Off, false, false),

            // Local models
            ExpectedCatalogRow("LOCAL_MODELS", none, FeatureFlagAvailability.Experimental, false, true),

            // Providers (runtime-scope gates)
            ExpectedCatalogRow("GITHUB_COPILOT_PROVIDER", none, FeatureFlagAvailability.Off, true, false),
            ExpectedCatalogRow("CLAUDE_AGENT_PROVIDER", none, FeatureFlagAvailability.Off, true, false)
        }
    }

    @Fact
    public func CatalogEqualsEveryCanonicalRowAndCommittedDataFile() {
        let expected = ExpectedSpecRows()
        Assert.Equal(63, expected.Length)
        Assert.Equal(expected.Length, FeatureFlagCatalog.Count)
        Assert.Equal(expected.Length, FeatureFlagCatalog.Entries.Length)

        for i in 0 ... expected.Length {
            let exp = expected[i]
            let actual = FeatureFlagCatalog.Entries[i]
            Assert.Equal(i, actual.Ordinal)
            Assert.Equal(exp.Name, actual.Name)
            Assert.Equal(exp.Aliases, actual.Aliases)
            Assert.Equal(exp.Availability, actual.Availability)
            Assert.Equal(exp.IsRuntimeScope, actual.IsRuntimeScope)
            if exp.RequiresExperimentalDescription {
                Assert.False(string.IsNullOrWhiteSpace(actual.ExperimentalDescription), "Missing experimental_description for ${actual.Name}")
            } else {
                Assert.Null(actual.ExperimentalDescription)
            }
        }

        // Explicitly confirm required off-by-default rows.
        for name in []string{
            "MCP_SKILLS",
            "MCP_APPS",
            "INLINE_IMAGES_SIXEL",
            "CONCISE_TRANSCRIPT",
            "CLAUDE_OPUS5_REFUSAL_FALLBACK",
            "THINKING_DISPLAY_UPDATES"
        } {
            let entry = FeatureFlagCatalog.GetRequired(name)
            Assert.Equal(FeatureFlagAvailability.Off, entry.Availability)
            Assert.False(FeatureFlagResolver.Resolve(isExperimentalMode: true).IsEnabled(name))
        }

        // Verify committed catalog.json data file matches compiled catalog 1-to-1.
        let catalogPath = Path.Combine(
            RepoPaths.FindRepoRoot(),
            "src", "Galaxy.Base", "FeatureFlags", "catalog.json"
        )
        Assert.True(File.Exists(catalogPath), "Missing catalog data file: $catalogPath")
        using let doc = JsonDocument.Parse(File.ReadAllText(catalogPath))
        Assert.Equal(JsonValueKind.Array, doc.RootElement.ValueKind)
        Assert.Equal(FeatureFlagCatalog.Count, doc.RootElement.GetArrayLength())

        var index = 0
        for item in doc.RootElement.EnumerateArray() {
            let compiled = FeatureFlagCatalog.Entries[index]
            let propertyNames = HashSet[string](StringComparer.Ordinal)
            for entryProp in item.EnumerateObject() {
                Assert.True(propertyNames.Add(entryProp.Name))
            }
            Assert.True(propertyNames.Contains("experimental_description"), "catalog.json entry '${compiled.Name}' must use 'experimental_description'.")
            Assert.False(propertyNames.Contains("experimentalDescription"), "catalog.json entry '${compiled.Name}' must not use camelCase 'experimentalDescription'.")
            Assert.Equal(5, propertyNames.Count)

            Assert.Equal(compiled.Name, item.GetProperty("name").GetString())

            let jsonAliases = List[string]()
            for aliasElem in item.GetProperty("aliases").EnumerateArray() {
                jsonAliases.Add(aliasElem.GetString()!!)
            }
            Assert.Equal(compiled.Aliases, jsonAliases)

            let expectedAvailability = switch compiled.Availability {
                case FeatureFlagAvailability.On: "on"
                case FeatureFlagAvailability.Off: "off"
                case FeatureFlagAvailability.Experimental: "experimental"
                default: ""
            }
            Assert.Equal(expectedAvailability, item.GetProperty("availability").GetString())
            Assert.Equal(compiled.IsRuntimeScope, item.GetProperty("runtimeScope").GetBoolean())

            let descProp = item.GetProperty("experimental_description")
            let jsonDesc = if descProp.ValueKind == JsonValueKind.Null { nil } else { descProp.GetString() }
            Assert.Equal(compiled.ExperimentalDescription, jsonDesc)
            index += 1
        }
    }

    @Theory
    @InlineData("AUTOPILOT_STALL_STOP")
    @InlineData("QUEUED_COMMANDS")
    @InlineData("VIM_MODE")
    @InlineData("PROMPT_FRAME")
    @InlineData("WEBSOCKET_LOST_TURN_RECOVERY")
    @InlineData("TOTALLY_UNKNOWN_FLAG")
    public func UnknownFlagNamesAreIgnoredAndGateNothing(unknownName string) {
        Assert.False(FeatureFlagCatalog.IsKnown(unknownName))
        Assert.False(FeatureFlagCatalog.TryGet(unknownName, out _))

        let overrides = Dictionary[string, bool](StringComparer.OrdinalIgnoreCase)
        overrides[unknownName] = true

        let baseline = FeatureFlagResolver.Resolve()
        let withOverride = FeatureFlagResolver.Resolve(sessionOverrides: overrides)

        Assert.False(withOverride.IsEnabled(unknownName))
        Assert.False(withOverride.TryGetValue(unknownName, out let resolved))
        Assert.False(resolved)

        // No known flag changes when an unknown override is applied.
        for entry in FeatureFlagCatalog.Entries {
            Assert.Equal(baseline.IsEnabled(entry.Name), withOverride.IsEnabled(entry.Name))
        }

        // Applying an unknown override to a live service does not bump revision or notify observers.
        using let service = FeatureFlagService()
        var notifications = 0
        using let _ = service.Subscribe((_) -> { notifications += 1 })
        let _ = service.SetOverride(unknownName, true)
        Assert.Equal(0L, service.Revision)
        Assert.Equal(0, notifications)
        Assert.False(service.IsEnabled(unknownName))
    }

    @Fact
    public func AliasesAndMixedCaseLookupsAndOverridesActOnCanonicalFlags() {
        let overrides = Dictionary[string, bool](StringComparer.Ordinal)
        overrides["galaxy_builtin_tool_deferral"] = true
        overrides["sTaBlE_mOdE_tOoLs"] = true
        overrides["GALAXY_SHELL_GUIDANCE_DEDUPE"] = true
        overrides["GaLaXy-FeAtUrE-aGeNtIc-MeMoRy"] = false

        let snapshot = FeatureFlagResolver.Resolve(sessionOverrides: overrides)

        // Alias override turns canonical flag on; lookup works by canonical name and alias in any case.
        Assert.True(snapshot.IsEnabled("BUILTIN_TOOL_DEFERRAL"))
        Assert.True(snapshot.IsEnabled("builtin_tool_deferral"))
        Assert.True(snapshot.IsEnabled("galaxy_builtin_tool_deferral"))
        Assert.True(snapshot.IsEnabled("GALAXY_BUILTIN_TOOL_DEFERRAL"))

        // Canonical override is readable through its alias.
        Assert.True(snapshot.IsEnabled("STABLE_MODE_TOOLS"))
        Assert.True(snapshot.IsEnabled("galaxy_stable_mode_tools"))
        Assert.True(snapshot.IsEnabled("Galaxy_Stable_Mode_Tools"))

        // Third alias in catalog.
        Assert.True(snapshot.IsEnabled("SHELL_GUIDANCE_DEDUPE"))
        Assert.True(snapshot.IsEnabled("galaxy_shell_guidance_dedupe"))

        // Mixed-case hyphenated flag.
        Assert.False(snapshot.IsEnabled("galaxy-feature-agentic-memory"))

        // Sequential overrides via live service: alias and canonical name act on the same flag.
        using let service = FeatureFlagService()
        let _ = service.SetOverride("galaxy_builtin_tool_deferral", true)
        Assert.True(service.IsEnabled("BUILTIN_TOOL_DEFERRAL"))
        let _ = service.SetOverride("BUILTIN_TOOL_DEFERRAL", false)
        Assert.False(service.IsEnabled("galaxy_builtin_tool_deferral"))
    }

    @Fact
    public func ExperimentalFlagsFollowExperimentalModeWhileOnAndOffStayAtOwnDefaults() {
        let defaultSnapshot = FeatureFlagResolver.Resolve()
        let explicitFalse = FeatureFlagResolver.Resolve(isExperimentalMode: false)
        let experimentalOn = FeatureFlagResolver.Resolve(isExperimentalMode: true)

        let experimentalFlags = []string{
            "AUTOPILOT_NO_PROGRESS_STOP",
            "DECISIONS_API",
            "TOOL_SEARCH",
            "SHELL_PASSWORD_PROMPTS",
            "EXTENSIONS",
            "LOCAL_MODELS"
        }

        for name in experimentalFlags {
            Assert.False(defaultSnapshot.IsEnabled(name), "$name should be off when isExperimentalMode is absent.")
            Assert.False(explicitFalse.IsEnabled(name), "$name should be off when isExperimentalMode is false.")
            Assert.True(experimentalOn.IsEnabled(name), "$name should be on when isExperimentalMode is true.")
        }

        // On-by-default flags stay on in both modes; off-by-default flags stay off in both modes.
        Assert.True(defaultSnapshot.IsEnabled("SANDBOX"))
        Assert.True(experimentalOn.IsEnabled("SANDBOX"))
        Assert.False(defaultSnapshot.IsEnabled("MCP_APPS"))
        Assert.False(experimentalOn.IsEnabled("MCP_APPS"))
    }

    @Fact
    public func HostBaseMapReplacesStep1BuiltInDefaultsInsteadOfOverlayingThem() {
        // Omitting built-in 'on' flags (SANDBOX, VOICE, INLINE_IMAGES) and 'experimental' flags
        // (TOOL_SEARCH) must leave them false rather than silently inheriting built-in defaults.
        let hostBase = Dictionary[string, bool](StringComparer.OrdinalIgnoreCase)
        hostBase["MCP_APPS"] = true
        hostBase["galaxy_builtin_tool_deferral"] = true
        hostBase["GITHUB_COPILOT_PROVIDER"] = true
        hostBase["CLAUDE_AGENT_PROVIDER"] = true

        let resolved = FeatureFlagResolver.Resolve(
            isExperimentalMode: true,
            hostBaseMap: hostBase
        )

        Assert.True(resolved.IsEnabled("MCP_APPS"))
        Assert.True(resolved.IsEnabled("BUILTIN_TOOL_DEFERRAL"))
        Assert.False(resolved.IsEnabled("SANDBOX"))
        Assert.False(resolved.IsEnabled("VOICE"))
        Assert.False(resolved.IsEnabled("INLINE_IMAGES"))
        Assert.False(resolved.IsEnabled("TOOL_SEARCH"))
        Assert.False(resolved.IsEnabled("GITHUB_COPILOT_PROVIDER"))
        Assert.False(resolved.IsEnabled("CLAUDE_AGENT_PROVIDER"))

        // Steps 2 and 3 still layer on top of the host base map.
        let step2Map = Dictionary[string, bool](StringComparer.OrdinalIgnoreCase)
        step2Map["VOICE"] = true
        let step3Overrides = Dictionary[string, bool](StringComparer.OrdinalIgnoreCase)
        step3Overrides["SANDBOX"] = true
        let layered = FeatureFlagResolver.Resolve(
            isExperimentalMode: true,
            hostBaseMap: hostBase,
            settings: FeatureFlagSettingsInput.FromMap(step2Map),
            sessionOverrides: step3Overrides
        )
        Assert.True(layered.IsEnabled("MCP_APPS"))
        Assert.True(layered.IsEnabled("VOICE"))
        Assert.True(layered.IsEnabled("SANDBOX"))
        Assert.False(layered.IsEnabled("INLINE_IMAGES"))
    }

    @Fact
    public func Step2StructuredSettingsAndPrecedenceResolveCorrectly() {
        let enabled = Dictionary[string, bool](StringComparer.OrdinalIgnoreCase)
        enabled["MCP_TASKS"] = true
        enabled["FIDES_IFC"] = true

        let managed = Dictionary[string, bool](StringComparer.OrdinalIgnoreCase)
        managed["FIDES_IFC"] = false

        let settings = FeatureFlagSettingsInput(
            memoryEnabled: false,
            toolSearch: true,
            contextManagementTools: true,
            subagentsContextManagementTools: true,
            enabledFeatureFlags: enabled,
            managedFeatureFlags: managed,
            managedPolicyStatus: ManagedPolicyStatus.Valid
        )

        let step2Only = FeatureFlagResolver.Resolve(settings: settings)
        Assert.True(step2Only.IsEnabled("galaxy-feature-agentic-memory-disabled"))
        Assert.True(step2Only.IsEnabled("TOOL_SEARCH"))
        Assert.False(step2Only.IsEnabled("TOOL_SEARCH_DISABLED"))
        Assert.True(step2Only.IsEnabled("CONTEXT_MANAGEMENT_TOOLS"))
        Assert.True(step2Only.IsEnabled("CONTEXT_MANAGEMENT_TOOLS_SUBAGENTS"))
        Assert.True(step2Only.IsEnabled("MCP_TASKS"))
        // Managed policy wins over config source in step 2.
        Assert.False(step2Only.IsEnabled("FIDES_IFC"))

        // Step-3 session override takes precedence over step 2 for non-gate flags.
        let sessionOverrides = Dictionary[string, bool](StringComparer.OrdinalIgnoreCase)
        sessionOverrides["MCP_TASKS"] = false
        let withStep3 = FeatureFlagResolver.Resolve(settings: settings, sessionOverrides: sessionOverrides)
        Assert.False(withStep3.IsEnabled("MCP_TASKS"))
    }

    @Fact
    public func ProviderGatesIgnoreSessionOverridesAndResolveOncePerEngineFromSteps1And2Only() {
        // Default runtime gates are both off, and per-session overrides cannot open them.
        let sessionTryOpen = Dictionary[string, bool](StringComparer.OrdinalIgnoreCase)
        sessionTryOpen["GITHUB_COPILOT_PROVIDER"] = true
        sessionTryOpen["CLAUDE_AGENT_PROVIDER"] = true

        let blocked = FeatureFlagResolver.Resolve(
            isExperimentalMode: true,
            sessionOverrides: sessionTryOpen
        )
        Assert.False(blocked.IsEnabled("GITHUB_COPILOT_PROVIDER"))
        Assert.False(blocked.IsEnabled("CLAUDE_AGENT_PROVIDER"))

        // Step-2 settings map opening a gate applies to EVERY session on that engine,
        // and no per-session override (true or false) can change either gate.
        let process = ProcessScope(FeatureRegistrationCatalog.CreateRegistry())
        using let engineA = process.OpenEngine(LaunchConfiguration.ForDataDirectory("/engine/a"))
        using let engineB = process.OpenEngine(LaunchConfiguration.ForDataDirectory("/engine/b"))

        let step2OpenCopilot = Dictionary[string, bool](StringComparer.OrdinalIgnoreCase)
        step2OpenCopilot["github_copilot_provider"] = true
        let gatesA = engineA.ResolveProviderGates(FeatureFlagSettingsInput.FromMap(step2OpenCopilot))
        Assert.True(gatesA.GitHubCopilotProvider)
        Assert.False(gatesA.ClaudeAgentProvider)
        Assert.False(gatesA.PolicyFailClosed)

        // Provider gates are set once per engine.
        let _ = Assert.Throws[InvalidOperationException](() -> {
            let _ = engineA.ResolveProviderGates(FeatureFlagSettingsInput.Empty)
        })

        // Independent engine in same process keeps its own closed gates.
        let gatesB = engineB.ResolveProviderGates(FeatureFlagSettingsInput.Empty)
        Assert.False(gatesB.GitHubCopilotProvider)
        Assert.False(gatesB.ClaudeAgentProvider)

        using let sessionA1 = engineA.OpenSession(CancellationToken.None)
        using let sessionA2 = engineA.OpenSession(CancellationToken.None)
        using let sessionB1 = engineB.OpenSession(CancellationToken.None)

        let tryFlip = Dictionary[string, bool](StringComparer.OrdinalIgnoreCase)
        tryFlip["GITHUB_COPILOT_PROVIDER"] = false
        tryFlip["CLAUDE_AGENT_PROVIDER"] = true

        let flagsA1 = sessionA1.InitializeFeatureFlags(initialOverrides: tryFlip)
        let flagsA2 = sessionA2.InitializeFeatureFlags()
        let flagsB1 = sessionB1.InitializeFeatureFlags(initialOverrides: sessionTryOpen)

        // Engine A's gate is open for every session regardless of per-session overrides.
        Assert.True(flagsA1.IsEnabled("GITHUB_COPILOT_PROVIDER"))
        Assert.False(flagsA1.IsEnabled("CLAUDE_AGENT_PROVIDER"))
        Assert.True(flagsA2.IsEnabled("GITHUB_COPILOT_PROVIDER"))
        Assert.False(flagsA2.IsEnabled("CLAUDE_AGENT_PROVIDER"))

        // Later live override calls on the session service also leave gates untouched.
        let _ = flagsA1.SetOverride("GITHUB_COPILOT_PROVIDER", false)
        let _ = flagsA1.SetOverride("CLAUDE_AGENT_PROVIDER", true)
        Assert.True(flagsA1.IsEnabled("GITHUB_COPILOT_PROVIDER"))
        Assert.False(flagsA1.IsEnabled("CLAUDE_AGENT_PROVIDER"))

        // Engine B's gates remain off even with session overrides trying to open them.
        Assert.False(flagsB1.IsEnabled("GITHUB_COPILOT_PROVIDER"))
        Assert.False(flagsB1.IsEnabled("CLAUDE_AGENT_PROVIDER"))
    }

    @Fact
    public func OpeningSessionOrReadingEffectiveGatesFreezesEngineProviderGatesForAllSessions() {
        let process = ProcessScope(FeatureRegistrationCatalog.CreateRegistry())
        let step2OpenBoth = Dictionary[string, bool](StringComparer.OrdinalIgnoreCase)
        step2OpenBoth["GITHUB_COPILOT_PROVIDER"] = true
        step2OpenBoth["CLAUDE_AGENT_PROVIDER"] = true

        // 1. Opening a session before ResolveProviderGates freezes the engine's gates to Default (closed).
        using let engineA = process.OpenEngine(LaunchConfiguration.ForDataDirectory("/engine/freeze-open"))
        using let session1 = engineA.OpenSession(CancellationToken.None)
        let flags1 = session1.InitializeFeatureFlags()
        Assert.False(flags1.IsEnabled("GITHUB_COPILOT_PROVIDER"))
        Assert.False(flags1.IsEnabled("CLAUDE_AGENT_PROVIDER"))

        let _ = Assert.Throws[InvalidOperationException](() -> {
            let _ = engineA.ResolveProviderGates(FeatureFlagSettingsInput.FromMap(step2OpenBoth))
        })

        using let session2 = engineA.OpenSession(CancellationToken.None)
        let flags2 = session2.InitializeFeatureFlags()
        Assert.False(flags2.IsEnabled("GITHUB_COPILOT_PROVIDER"))
        Assert.False(flags2.IsEnabled("CLAUDE_AGENT_PROVIDER"))

        // 2. Observing EffectiveProviderGates directly also latches Default so later resolution fails cleanly.
        using let engineB = process.OpenEngine(LaunchConfiguration.ForDataDirectory("/engine/freeze-read"))
        let latched = engineB.EffectiveProviderGates()
        Assert.False(latched.GitHubCopilotProvider)
        Assert.False(latched.ClaudeAgentProvider)
        let _ = Assert.Throws[InvalidOperationException](() -> {
            let _ = engineB.ResolveProviderGates(FeatureFlagSettingsInput.FromMap(step2OpenBoth))
        })
    }

    @Fact
    public func ProviderGatesFailClosedOnUndeterminedPolicyAndFailOpenOnUnknownAvailability() {
        let configOpensBoth = Dictionary[string, bool](StringComparer.OrdinalIgnoreCase)
        configOpensBoth["GITHUB_COPILOT_PROVIDER"] = true
        configOpensBoth["CLAUDE_AGENT_PROVIDER"] = true

        // 1. Policy fails closed: unreadable/invalid managed policy closes both gates even when config opens them.
        let undeterminedPolicy = FeatureFlagSettingsInput(
            enabledFeatureFlags: configOpensBoth,
            managedPolicyStatus: ManagedPolicyStatus.Undetermined
        )
        let failClosed = FeatureFlagResolver.ResolveProviderGates(undeterminedPolicy)
        Assert.True(failClosed.PolicyFailClosed)
        Assert.False(failClosed.GitHubCopilotProvider)
        Assert.False(failClosed.ClaudeAgentProvider)

        // 2. Valid managed policy beats config sources (can close a config-opened gate, or open with no config source).
        let managedClosesCopilot = Dictionary[string, bool](StringComparer.OrdinalIgnoreCase)
        managedClosesCopilot["GITHUB_COPILOT_PROVIDER"] = false
        let managedOverride = FeatureFlagResolver.ResolveProviderGates(FeatureFlagSettingsInput(
            enabledFeatureFlags: configOpensBoth,
            managedFeatureFlags: managedClosesCopilot,
            managedPolicyStatus: ManagedPolicyStatus.Valid
        ))
        Assert.False(managedOverride.PolicyFailClosed)
        Assert.False(managedOverride.GitHubCopilotProvider)
        Assert.True(managedOverride.ClaudeAgentProvider)

        let managedOpensClaude = Dictionary[string, bool](StringComparer.OrdinalIgnoreCase)
        managedOpensClaude["CLAUDE_AGENT_PROVIDER"] = true
        let managedOnly = FeatureFlagResolver.ResolveProviderGates(FeatureFlagSettingsInput(
            managedFeatureFlags: managedOpensClaude,
            managedPolicyStatus: ManagedPolicyStatus.Valid
        ))
        Assert.False(managedOnly.GitHubCopilotProvider)
        Assert.True(managedOnly.ClaudeAgentProvider)

        // 3. Availability fails open: transient availability Unknown does NOT close an authorized gate.
        let availabilityUnknown = FeatureFlagResolver.ResolveProviderGates(FeatureFlagSettingsInput(
            enabledFeatureFlags: configOpensBoth,
            managedPolicyStatus: ManagedPolicyStatus.None,
            availabilityStatus: AvailabilityStatus.Unknown
        ))
        Assert.False(availabilityUnknown.PolicyFailClosed)
        Assert.True(availabilityUnknown.GitHubCopilotProvider)
        Assert.True(availabilityUnknown.ClaudeAgentProvider)
    }

    @Fact
    public func ModelRunSnapshotIsImmutableAndIgnoresSubsequentSessionOverrides() {
        using let service = FeatureFlagService(isExperimentalMode: false)

        let observed = List[int64]()
        let order = List[string]()
        using let sub1 = service.Subscribe((snap) -> {
            observed.Add(snap.Revision)
            order.Add("first:${snap.Revision}")
        })
        using let sub2 = service.Subscribe((snap) -> {
            order.Add("second:${snap.Revision}")
        })

        let run1 = service.CaptureModelRunSnapshot()
        Assert.Equal(0L, run1.Revision)
        Assert.False(run1.IsEnabled("TOOL_SEARCH"))
        Assert.False(run1.IsEnabled("BUILTIN_TOOL_DEFERRAL"))
        Assert.True(run1.IsEnabled("SANDBOX"))

        // Apply subsequent session overrides while run1 is in flight.
        let batch = Dictionary[string, bool](StringComparer.OrdinalIgnoreCase)
        batch["TOOL_SEARCH"] = true
        batch["galaxy_builtin_tool_deferral"] = true
        batch["SANDBOX"] = false
        let run2 = service.ApplyOverrides(batch)

        // run1 stays completely frozen!
        Assert.Equal(0L, run1.Revision)
        Assert.False(run1.IsEnabled("TOOL_SEARCH"))
        Assert.False(run1.IsEnabled("BUILTIN_TOOL_DEFERRAL"))
        Assert.True(run1.IsEnabled("SANDBOX"))

        // Live service and run2 reflect the new overrides and bumped revision.
        Assert.Equal(1L, run2.Revision)
        Assert.Equal(1L, service.Revision)
        Assert.True(run2.IsEnabled("TOOL_SEARCH"))
        Assert.True(run2.IsEnabled("BUILTIN_TOOL_DEFERRAL"))
        Assert.False(run2.IsEnabled("SANDBOX"))
        Assert.True(service.IsEnabled("TOOL_SEARCH"))

        // Observers ran in registration order.
        Assert.Equal([]int64{1L}, observed)
        Assert.Equal([]string{"first:1", "second:1"}, order)

        // Unsubscribing and disposing are idempotent.
        sub1.Dispose()
        sub1.Dispose()
        let _ = service.SetOverride("MCP_APPS", true)
        Assert.Equal([]int64{1L}, observed)
        Assert.Equal([]string{"first:1", "second:1", "second:2"}, order)

        service.Dispose()
        service.Dispose()
        let _ = Assert.Throws[ObjectDisposedException](() -> service.SetOverride("MCP_SKILLS", true))
    }

    @Fact
    public func ReplacedSessionServiceSuppressesObserverNotifications() {
        var current = true
        using let service = FeatureFlagService(isCurrentService: () -> current)
        var calls = 0
        using let _ = service.Subscribe((_) -> { calls += 1 })

        let _ = service.SetOverride("MCP_APPS", true)
        Assert.Equal(1, calls)

        current = false
        let _ = service.SetOverride("MCP_SKILLS", true)
        Assert.Equal(1, calls)
    }

    @Fact
    public func ReentrantObserverOverrideDeliversRevisionsInStrictOrderToAllObservers() {
        using let service = FeatureFlagService()
        let log = List[string]()
        let obs1Revisions = List[int64]()
        let obs2Revisions = List[int64]()

        using let _ = service.Subscribe((snap) -> {
            obs1Revisions.Add(snap.Revision)
            log.Add("obs1:${snap.Revision}")
            if snap.Revision == 1L {
                let _ = service.SetOverride("MCP_APPS", true)
            }
        })
        using let _ = service.Subscribe((snap) -> {
            obs2Revisions.Add(snap.Revision)
            log.Add("obs2:${snap.Revision}")
        })

        let _ = service.SetOverride("TOOL_SEARCH", true)

        Assert.Equal([]int64{1L, 2L}, obs1Revisions)
        Assert.Equal([]int64{1L, 2L}, obs2Revisions)
        Assert.Equal([]string{"obs1:1", "obs2:1", "obs1:2", "obs2:2"}, log)
    }

    @Fact
    public async func ConcurrentOverridesDeliverStrictlyMonotonicRevisions() Task {
        using let service = FeatureFlagService()
        let received = List[int64]()
        let sync = Object()
        using let _ = service.Subscribe((snap) -> {
            lock sync {
                received.Add(snap.Revision)
            }
        })

        let flagNames = []string{
            "MCP_APPS",
            "MCP_SKILLS",
            "MCP_TASKS",
            "FIDES_IFC",
            "STOP_AGENT",
            "EXECUTION_SUBAGENT",
            "TOOL_CALL_REPAIR",
            "CONCISE_TRANSCRIPT"
        }

        using let startGate = ManualResetEventSlim(false)
        let workers = List[Task]()
        for name in flagNames {
            let captured = name
            workers.Add(Task.Run(() -> {
                startGate.Wait()
                let _ = service.SetOverride(captured, true)
                let _ = service.SetOverride(captured, false)
            }))
        }
        startGate.Set()
        await Task.WhenAll(workers)

        Assert.Equal(int64(flagNames.Length * 2), service.Revision)
        Assert.Equal(flagNames.Length * 2, received.Count)
        for i in 0 ... received.Count {
            Assert.Equal(int64(i + 1), received[i])
        }
    }

    @Fact
    public async func SessionScopeTeardownSerializesAndDisposesFeatureFlagService() Task {
        let process = ProcessScope(FeatureRegistrationCatalog.CreateRegistry())
        await using let engine = process.OpenEngine(LaunchConfiguration.ForDataDirectory("/engine/session-flags"))

        // 1. Sync Dispose rejects later InitializeFeatureFlags.
        let disposedSync = engine.OpenSession(CancellationToken.None)
        disposedSync.Dispose()
        let _ = Assert.Throws[ObjectDisposedException](() -> { let _ = disposedSync.InitializeFeatureFlags() })
        Assert.False(disposedSync.FeatureFlags.HasValue)

        // 2. Async DisposeAsync rejects later InitializeFeatureFlags and disposes published service.
        let activeAsync = engine.OpenSession(CancellationToken.None)
        let published = activeAsync.InitializeFeatureFlags()
        Assert.True(activeAsync.FeatureFlags.HasValue)
        await activeAsync.DisposeAsync()
        let _ = Assert.Throws[ObjectDisposedException](() -> published.SetOverride("MCP_APPS", true))
        let _ = Assert.Throws[ObjectDisposedException](() -> { let _ = activeAsync.InitializeFeatureFlags() })

        // 3. Cancelled session rejects InitializeFeatureFlags cleanly.
        using let caller = CancellationTokenSource()
        using let cancelled = engine.OpenSession(caller.Token)
        caller.Cancel()
        let _ = Assert.Throws[ObjectDisposedException](() -> { let _ = cancelled.InitializeFeatureFlags() })
        Assert.False(cancelled.FeatureFlags.HasValue)
    }

    @Fact
    public func BuiltFeatureMarksExposeOnlyMarkedFlagsWhileUnmarkedFlagsStillResolve() {
        let registry = SeamRegistry()
        let required = MarkedFeatureHook("core-sessions", []string{"TOOL_SEARCH", "SANDBOX"})
        let compaction = MarkedFeatureHook("compaction", []string{"galaxy_builtin_tool_deferral", "TOOL_SEARCH"})

        registry.SessionConstruction.Register(required)
        registry.SessionControl.Register(required)
        registry.NativeSessionExecution.Register(required)
        registry.MethodInvocation.Register(required)
        registry.LifecycleProvider.Register(required)
        registry.Compaction.Register(compaction)
        registry.Build()

        let process = ProcessScope(registry)
        let flagRegistry = process.FeatureFlags
        Assert.Same(registry.FeatureFlags(), flagRegistry)

        // Marked list contains ONLY marked flags (deduplicated, canonicalized from alias, in catalog order).
        let markedNames = flagRegistry.MarkedFlags().Select(e -> e.Name).ToArray()
        Assert.Equal([]string{"TOOL_SEARCH", "BUILTIN_TOOL_DEFERRAL", "SANDBOX"}, markedNames)
        Assert.Equal(markedNames, flagRegistry.UserFacingFlags().Select(e -> e.Name).ToArray())

        Assert.True(flagRegistry.IsMarked("TOOL_SEARCH"))
        Assert.True(flagRegistry.IsMarked("tool_search"))
        Assert.True(flagRegistry.IsMarked("BUILTIN_TOOL_DEFERRAL"))
        Assert.True(flagRegistry.IsMarked("galaxy_builtin_tool_deferral"))
        Assert.True(flagRegistry.IsMarked("SANDBOX"))

        // User-facing experimental list shows ONLY marked experimental flags with descriptions.
        let experimental = flagRegistry.UserFacingExperimentalFlags()
        Assert.Equal(1, experimental.Count)
        Assert.Equal("TOOL_SEARCH", experimental[0].Name)
        Assert.False(string.IsNullOrWhiteSpace(experimental[0].ExperimentalDescription))

        // Known but unmarked experimental flag stays OUT of every user-facing list, yet STILL resolves!
        Assert.False(flagRegistry.IsMarked("LOCAL_MODELS"))
        Assert.False(flagRegistry.IsMarked("EXTENSIONS"))
        Assert.False(flagRegistry.IsMarked("AUTOPILOT_NO_PROGRESS_STOP"))
        Assert.DoesNotContain(flagRegistry.MarkedFlags(), e -> e.Name == "LOCAL_MODELS")
        Assert.DoesNotContain(flagRegistry.UserFacingExperimentalFlags(), e -> e.Name == "LOCAL_MODELS")
        Assert.True(flagRegistry.TryGetCatalogEntry("LOCAL_MODELS", out let localModelsEntry))
        Assert.Equal(FeatureFlagAvailability.Experimental, localModelsEntry.Availability)
        Assert.False(FeatureFlagResolver.Resolve(isExperimentalMode: false).IsEnabled("LOCAL_MODELS"))
        Assert.True(FeatureFlagResolver.Resolve(isExperimentalMode: true).IsEnabled("LOCAL_MODELS"))

        // Default process registry with no IFeatureFlagConsumer hooks exposes an empty user-facing list.
        let defaultProcess = ProcessScope(FeatureRegistrationCatalog.CreateRegistry())
        Assert.Empty(defaultProcess.FeatureFlags.MarkedFlags())
        Assert.Empty(defaultProcess.FeatureFlags.UserFacingExperimentalFlags())
    }

    @Fact
    public func MarkingUnknownFeatureFlagOnHookFailsRegistrationCleanly() {
        let registry = SeamRegistry()
        let valid = MarkedFeatureHook("sessions", Array.Empty[string]())
        let invalid = MarkedFeatureHook("bad-feature", []string{"VIM_MODE"})

        registry.SessionConstruction.Register(valid)
        registry.SessionControl.Register(valid)
        registry.NativeSessionExecution.Register(valid)
        registry.MethodInvocation.Register(valid)
        registry.LifecycleProvider.Register(valid)

        let error = Assert.Throws[ArgumentException](() -> registry.Compaction.Register(invalid))
        Assert.Contains("VIM_MODE", error.Message, StringComparison.Ordinal)

        // Failed registration did not pollute the optional slot or mark list.
        registry.Build()
        Assert.True(registry.Compaction.Lookup().IsCompiledOut)
        Assert.Empty(registry.FeatureFlags().MarkedFlags())
    }
}
