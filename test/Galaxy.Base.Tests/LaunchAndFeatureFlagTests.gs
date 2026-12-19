package Galaxy.Base.Tests

import Galaxy.Base.Configuration
import Galaxy.Runtime
import Galaxy.Runtime.Core
import System
import System.Collections.Generic
import System.Threading
import Xunit

public class LaunchAndFeatureFlagTests {
    @Fact
    public func ConfigurationAndFlagsDoNotComeFromTheEnvironment() {
        let names = []string{"GALAXY_HOME", "GALAXY_ENABLED_FEATURE_FLAGS", "GALAXY_FEATURE_FLAGS", "TOOL_SEARCH"}
        let saved = List[string?]()
        for name in names {
            saved.Add(Environment.GetEnvironmentVariable(name))
        }
        try {
            Environment.SetEnvironmentVariable(names[0], "ignored-home")
            Environment.SetEnvironmentVariable(names[1], "MCP_SKILLS")
            Environment.SetEnvironmentVariable(names[2], "MCP_APPS")
            Environment.SetEnvironmentVariable(names[3], "true")
            let process = ProcessScope(FeatureRegistrationCatalog.CreateRegistry())
            using let engine = process.OpenEngine(LaunchConfiguration())
            using let session = engine.OpenSession(CancellationToken.None)
            Assert.Null(engine.LaunchConfiguration.DataDirectory)
            Assert.Empty(engine.LaunchConfiguration.ConfigSources)
            Assert.Equal(SecretStoreKind.Memory, engine.LaunchConfiguration.SecretStore)
            Assert.False(engine.LaunchConfiguration.Offline)
            Assert.Null(engine.LaunchConfiguration.LogDirectory)
            let flags = session.FeatureFlags.Snapshot()
            for name in []string{"MCP_SKILLS", "MCP_APPS", "TOOL_SEARCH"} {
                Assert.False(flags.IsEnabled(name))
            }
            for name in names {
                let _ = Assert.Throws[ArgumentException](() -> { let _ = OperationalKnobEnvironment.Read(name) })
            }
        } finally {
            for var i = 0; i < names.Length; i++ {
                Environment.SetEnvironmentVariable(names[i], saved[i])
            }
        }
    }

    @Fact
    public func OnlyRuntimeOwnedOperationalKnobsCanBeRead() {
        for name in []string{
            "GALAXY_CONNECTION_TOKEN", "GALAXY_RUNTIME_PROCESS_FILE_LOGGING",
            "GALAXY_ASKPASS_ENDPOINT", "GALAXY_MCP_BRIDGE_ENDPOINT", "GALAXY_PROCESS_LOG_FILE",
            "HTTP_PROXY", "HTTPS_PROXY", "http_proxy", "https_proxy", "TMPDIR", "USE_TGREP_MANAGED",
            "USE_BUILTIN_RIPGREP", "GALAXY_RUN_PROGRAM_MAX_SOURCE_BYTES", "GALAXY_RUN_PROGRAM_MAX_HEAP_BYTES",
            "GALAXY_RUN_PROGRAM_MAX_EXECUTION_SECONDS", "GALAXY_RUN_PROGRAM_MAX_CALLS",
            "GALAXY_RUN_PROGRAM_MAX_IN_FLIGHT", "GALAXY_BASH_PATH", "GALAXY_DISABLE_LOGIN_SHELL_ENV",
            "GALAXY_LOGIN_SHELL_ENV_TIMEOUT_MS", "GALAXY_DETACHED_KEEP_ORPHANS", "GALAXY_INDEX_HELPER_PATH"
        } {
            let _ = OperationalKnobEnvironment.Read(name)
        }
        for name in []string{"DOTNET_GCHeapHardLimit", "GALAXY_TEST_CLOCK", "GALAXY_RUNTIME_PATH",
                             "OPENAI_API_KEY", "GITHUB_TOKEN", "PATH"} {
            let _ = Assert.Throws[ArgumentException](() -> { let _ = OperationalKnobEnvironment.Read(name) })
        }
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
