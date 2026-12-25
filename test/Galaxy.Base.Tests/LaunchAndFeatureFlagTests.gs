package Galaxy.Base.Tests

import Galaxy.Base.Configuration
import Galaxy.Cli
import Galaxy.Runtime
import Galaxy.Runtime.Core
import System
import System.Collections.Generic
import System.Text.Json
import System.Text.Json.Nodes
import System.Threading
import Xunit

@CollectionDefinition("Process environment", DisableParallelization: true)
public class ProcessEnvironmentCollection {}

@Collection("Process environment")
public class LaunchAndFeatureFlagTests {
    @Theory
    @InlineData(nil)
    @InlineData("")
    @InlineData(" \t")
    public func BlankCliRetryStatusesLeaveTheSettingInEffect(configured string?) {
        let name = "GALAXY_AGENT_ERROR_CODES_TO_RETRY"
        let saved = Environment.GetEnvironmentVariable(name)
        try {
            Environment.SetEnvironmentVariable(name, configured)
            let options = JsonObject()
            SessionOptionEnvironment.Apply(options)
            Assert.False(options.ContainsKey("errorCodesToRetry"))

            let process = ProcessScope(FeatureRegistrationCatalog.CreateRegistry())
            using let engine = process.OpenEngine(LaunchConfiguration())
            let settings = JsonElement.Parse("{\"service\":{\"agent\":{\"retryPolicy\":{\"errorCodesToRetry\":[418]}}}}")
            using let session = engine.OpenSession(CancellationToken.None, settingsOptions: settings,
                sessionOptions: JsonElement.Parse(options.ToJsonString()))
            Assert.True(session.TurnLoop.AllowsExtraStatus(418))
        } finally {
            Environment.SetEnvironmentVariable(name, saved)
        }
    }

    @Fact
    public func RuntimeDoesNotReadTheCliRetryStatusesVariable() {
        let name = "GALAXY_AGENT_ERROR_CODES_TO_RETRY"
        let saved = Environment.GetEnvironmentVariable(name)
        try {
            Environment.SetEnvironmentVariable(name, "418")
            let process = ProcessScope(FeatureRegistrationCatalog.CreateRegistry())
            using let engine = process.OpenEngine(LaunchConfiguration())
            using let session = engine.OpenSession(CancellationToken.None)
            Assert.Empty(session.TurnLoop.ErrorCodesToRetry)
            Assert.False(EnvironmentKnobRegistry.IsRegistered(name))
        } finally {
            Environment.SetEnvironmentVariable(name, saved)
        }
    }

    @Fact
    public func ConfigurationAndFlagsDoNotComeFromTheEnvironment() {
        let names = []string{"GALAXY_HOME", "GALAXY_RUNTIME_PATH", "GALAXY_ENABLED_FEATURE_FLAGS",
                             "GALAXY_NO_UPDATE_CHECK", "ANTHROPIC_API_KEY", "GALAXY_FEATURE_FLAGS", "TOOL_SEARCH",
                             "GITHUB_COPILOT_PROVIDER", "CLAUDE_AGENT_PROVIDER"}
        let values = []string{"ignored-home", "ignored-runtime", "MCP_SKILLS", "1", "synthetic-key", "MCP_APPS", "true", "true", "true"}
        let saved = List[string?]()
        for name in names {
            saved.Add(Environment.GetEnvironmentVariable(name))
        }
        try {
            for var i = 0; i < names.Length; i++ {
                Environment.SetEnvironmentVariable(names[i], nil)
            }
            let knobs = EnvironmentKnobRegistry.ForProcess()
            let (defaultLaunch, defaultFlags) = BuildExplicitLaunch(knobs)
            for var i = 0; i < names.Length; i++ {
                Environment.SetEnvironmentVariable(names[i], values[i])
            }
            let (ambientLaunch, ambientFlags) = BuildExplicitLaunch(knobs)
            let audit = knobs.SnapshotReads()
            Assert.False(audit.Overflowed)
            for entry in audit.Reads {
                Assert.Equal("ReadFetchEnvironment", entry.CallerTag)
                Assert.Equal(EnvironmentKnobQualifier.StandardNetwork, EnvironmentKnobRegistry.GetDefinition(entry.Name).Qualifier)
            }
            Assert.NotSame(defaultLaunch, ambientLaunch)
            Assert.Equivalent(defaultLaunch, ambientLaunch, true)
            Assert.Equal("explicit-data", ambientLaunch.DataDirectory)
            for entry in FeatureFlagCatalog.Entries {
                Assert.Equal(defaultFlags.IsEnabled(entry.Name), ambientFlags.IsEnabled(entry.Name))
            }
        } finally {
            for var i = 0; i < names.Length; i++ {
                Environment.SetEnvironmentVariable(names[i], saved[i])
            }
        }
    }

    private func BuildExplicitLaunch(knobs EnvironmentKnobRegistry) (LaunchConfiguration, FeatureFlagSnapshot) {
        let process = ProcessScope(FeatureRegistrationCatalog.CreateRegistry())
        let launch = LaunchConfiguration(dataDirectory: "explicit-data")
        using let engine = process.OpenEngine(launch, knobs: knobs)
        using let session = engine.OpenSession(CancellationToken.None)
        return (engine.LaunchConfiguration, session.FeatureFlags.Snapshot())
    }

    @Fact
    public func EngineKeepsItsOriginalConfigurationAndOrderedSources() {
        let sources = List[string]([]string{"first", "second"})
        let hosts = List[string]([]string{"example.invalid:443"})
        let launch = LaunchConfiguration(configSources: sources, offline: true, offlineAllowedHosts: hosts)
        using let engine = ProcessScope(FeatureRegistrationCatalog.CreateRegistry()).OpenEngine(launch)
        sources.Reverse()
        hosts.Clear()
        let _ = Assert.Throws[InvalidOperationException](() -> engine.SetLaunchConfiguration(LaunchConfiguration()))
        Assert.Same(launch, engine.LaunchConfiguration)
        Assert.Equal([]string{"first", "second"}, engine.LaunchConfiguration.ConfigSources)
        Assert.Equal([]string{"example.invalid:443"}, engine.LaunchConfiguration.OfflineAllowedHosts)
    }

    @Fact
    public func ResolvesAliasesAndLayersAndFreezesEachSnapshot() {
        let source = Map("galaxy_stable_mode_tools", true)
        let settings = Map("BUILTIN_TOOL_DEFERRAL", false)
        let overrides = Map("galaxy_builtin_tool_deferral", true)
        using let engine = ProcessScope(FeatureRegistrationCatalog.CreateRegistry()).OpenEngine(LaunchConfiguration())
        using let session = engine.OpenSession(CancellationToken.None, true, source, settings, overrides)
        let first = session.FeatureFlags.Snapshot()
        Assert.True(first.IsEnabled("BUILTIN_TOOL_DEFERRAL"))
        Assert.True(first.IsEnabled("galaxy_stable_mode_tools"))
        Assert.False(first.IsEnabled("SANDBOX"))
        Assert.False(first.IsEnabled("TOOL_SEARCH"))

        let patch = Map("gAlAxY_bUiLtIn_ToOl_DeFeRrAl", false)
        for unknown in []string{"AUTOPILOT_STALL_STOP", "QUEUED_COMMANDS", "VIM_MODE", "PROMPT_FRAME", "WEBSOCKET_LOST_TURN_RECOVERY"} {
            patch.Add(unknown, true)
        }
        session.FeatureFlags.ApplyOverrides(patch)
        let second = session.FeatureFlags.Snapshot()
        Assert.True(first.IsEnabled("BUILTIN_TOOL_DEFERRAL"))
        Assert.False(second.IsEnabled("BUILTIN_TOOL_DEFERRAL"))
        Assert.True(second.IsEnabled("galaxy_stable_mode_tools"))
        for unknown in patch.Keys {
            Assert.False(second.IsEnabled(unknown))
        }

        let canonical = "bUiLtIn_ToOl_DeFeRrAl"
        let alias = "gAlAxY_bUiLtIn_ToOl_DeFeRrAl"
        for canonicalFirst in []bool{true, false} {
            let conflicting = if canonicalFirst { Map(canonical, true) } else { Map(alias, false) }
            if canonicalFirst {
                conflicting.Add(alias, false)
            } else {
                conflicting.Add(canonical, true)
            }
            using let resolved = engine.OpenSession(CancellationToken.None, overrides: conflicting)
            Assert.True(resolved.FeatureFlags.Snapshot().IsEnabled(canonical), "Canonical first: $canonicalFirst")
        }

        using let layered = engine.OpenSession(CancellationToken.None, true, nil, Map("tool_search", false))
        Assert.False(layered.FeatureFlags.Snapshot().IsEnabled("TOOL_SEARCH"))
        using let experimental = engine.OpenSession(CancellationToken.None, true)
        Assert.True(experimental.FeatureFlags.Snapshot().IsEnabled("TOOL_SEARCH"))
    }

    @Fact
    public func ReplacedFlagServiceDoesNotNotifyItsObservers() {
        using let engine = ProcessScope(FeatureRegistrationCatalog.CreateRegistry()).OpenEngine(LaunchConfiguration())
        using let session = engine.OpenSession(CancellationToken.None)
        let flags = engine.SessionFlags.Find(session.PublicId)!!
        let delivered = List[int64]()
        let old = List[int64]()
        let patch = Map("THINKING_DISPLAY_UPDATES", true)
        using let disposer = flags.Observe(state -> {
            delivered.Add(state.Revision)
            let _ = flags.ApplyOverrides(patch) // Queue another publication before replacing its service.
            let _ = flags.Configure(nil)
        })
        using let replaced = flags.Observe(state -> old.Add(state.Revision))
        let initial = flags.Snapshot().Revision
        Assert.Equal(initial + 1L, flags.ApplyOverrides(patch).Revision)
        Assert.Empty(old)
        replaced.Dispose()
        replaced.Dispose()
        using let current = flags.Observe(state -> delivered.Add(state.Revision))
        let updated = flags.ApplyOverrides(patch)
        Assert.Equal(initial + 4L, updated.Revision)
        Assert.Equal([]int64{initial + 1L, initial + 4L}, delivered)
        Assert.True(flags.IsEnabled("THINKING_DISPLAY_UPDATES"))
    }

    @Fact
    public func ProviderGatesAreFrozenAtEngineStartAndIgnoreSessionInputs() {
        let names = []string{"GITHUB_COPILOT_PROVIDER", "CLAUDE_AGENT_PROVIDER"}
        let requested = Map("github_copilot_provider", true)
        requested.Add(names[1], true)
        let process = ProcessScope(FeatureRegistrationCatalog.CreateRegistry())
        using let disabled = process.OpenEngine(LaunchConfiguration())
        using let rejected = disabled.OpenSession(CancellationToken.None, true, requested, requested, requested)
        for name in names {
            Assert.False(rejected.FeatureFlags.Snapshot().IsEnabled(name))
        }
        using let enabled = process.OpenEngine(LaunchConfiguration(), requested)
        Assert.True(enabled.ProviderGates.GitHubCopilot)
        Assert.True(enabled.ProviderGates.ClaudeAgent)
        requested.Clear()
        let optOut = Map(names[0], false)
        optOut.Add(names[1], false)
        using let first = enabled.OpenSession(CancellationToken.None)
        using let second = enabled.OpenSession(CancellationToken.None, overrides: optOut)
        first.FeatureFlags.ApplyOverrides(optOut)
        for name in names {
            Assert.True(first.FeatureFlags.Snapshot().IsEnabled(name))
            Assert.True(second.FeatureFlags.Snapshot().IsEnabled(name))
        }
    }

    @Fact
    public func OnlyBuiltFeatureHooksPublishMetadata() {
        let registry = SeamRegistry()
        let fixture = FlagHook()
        registry.SessionConstruction.Register(fixture)
        registry.SessionControl.Register(fixture)
        registry.NativeSessionExecution.Register(fixture)
        registry.MethodInvocation.Register(fixture)
        registry.LifecycleProvider.Register(fixture)
        registry.Build()
        let marked = Assert.Single(registry.MarkedFlags())
        Assert.Equal("STABLE_MODE_TOOLS", marked.Name)
        Assert.Empty(FeatureRegistrationCatalog.CreateRegistry().MarkedFlags())
        using let engine = ProcessScope(registry).OpenEngine(LaunchConfiguration())
        using let session = engine.OpenSession(CancellationToken.None, true)
        Assert.True(session.FeatureFlags.Snapshot().IsEnabled("EXTENSIONS"))
    }

    private func Map(name string, value bool) Dictionary[string, bool] {
        let entries = Dictionary[string, bool]()
        entries.Add(name, value)
        return entries
    }

    private class FlagHook : ISessionConstruction, ISessionControl, INativeSessionExecution, IMethodInvocation,
                             ILifecycleProvider, IFeatureFlagConsumer {
        public prop FeatureId string -> "fixture"
        public prop ConsumedFlags IEnumerable[string] -> []string{"galaxy_stable_mode_tools"}
    }
}
