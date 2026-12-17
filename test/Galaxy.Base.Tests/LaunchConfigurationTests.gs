package Galaxy.Base.Tests

import Galaxy.Base.Configuration
import Galaxy.Base.FeatureFlags
import Galaxy.Runtime
import Galaxy.Runtime.Core
import System
import System.Collections.Generic
import System.IO
import Xunit

public class LaunchConfigurationTests {
    private func NewProcess() ProcessScope -> ProcessScope(FeatureRegistrationCatalog.CreateRegistry())

    @Fact
    public func DefaultLaunchConfigurationMeansOffNoneOrInMemory() {
        let config = LaunchConfiguration.Default

        Assert.Null(config.DataDirectory)
        Assert.Empty(config.ConfigSources)
        Assert.Equal(SecretStoreKind.Memory, config.SecretStore)
        Assert.Null(config.SecretStoreKey)
        Assert.Null(config.SecretStoreNewKey)
        Assert.Null(config.SessionDefaultsPath)
        Assert.Equal(ProxyMode.Environment, config.ProxyMode)
        Assert.Equal(RuntimeLogLevel.Info, config.LogLevel)
        Assert.Null(config.LogDirectory)
        Assert.Null(config.SessionIdleTimeoutSeconds)
        Assert.Null(config.SessionIdleTimeout)
        Assert.Equal(0, config.KeepOwnerlessSessionsSeconds)
        Assert.Equal(TimeSpan.Zero, config.KeepOwnerlessSessions)
        Assert.False(config.Offline)
        Assert.Empty(config.OfflineAllowedHosts)
        Assert.False(config.AutomationsEnabled)
        Assert.Null(config.ReplayRecordingPath)
        Assert.Equal(ReplayMode.Replay, config.ReplayMode)
        Assert.Empty(config.PluginDirectories)
        Assert.Empty(config.AdditionalMcpConfigs)
        Assert.Empty(config.AdditionalDirectories)
        Assert.False(config.FileLoggingEnabled)
        Assert.False(config.IsFileLoggingEffective)
        Assert.Null(config.ResolveEffectiveLogDirectory())
        Assert.False(config.DisableEagerPowerShellResolution)
        Assert.False(config.MemoryReleasePolicyEnabled)
        Assert.Null(config.BundledBinaryRoot)
    }

    @Fact
    public func BuilderPopulatesAllLaunchOptionsImmutablyAndPreservesOrder() {
        let sources = List[string]{"/cfg/first", "/cfg/second"}
        let allowedHosts = List[string]{"inference.local:8080", "10.0.0.5"}
        let plugins = List[string]{"/plugins/a", "/plugins/b"}
        let mcpConfigs = List[string]{"/mcp/1.json", "/mcp/2.json"}
        let addDirs = List[string]{"/work/extra1", "/work/extra2"}

        let builder = LaunchConfigurationBuilder()
            .WithDataDirectory("/var/galaxy-data")
            .WithConfigSources(sources)
            .WithSecretStore(SecretStoreKind.EncryptedFile)
            .WithSecretStoreKey(SecretStoreKeySource.FromFileDescriptor(7))
            .WithSecretStoreNewKey(SecretStoreKeySource.FromFile("/run/keys/new.key"))
            .WithSessionDefaultsPath("/cfg/session-defaults.json")
            .WithProxyMode(ProxyMode.Ambient)
            .WithLogLevel(RuntimeLogLevel.Debug)
            .WithLogDirectory("/var/log/galaxy")
            .WithSessionIdleTimeoutSeconds(120)
            .WithKeepOwnerlessSessionsSeconds(1800)
            .WithOffline(true)
            .WithOfflineAllowedHosts(allowedHosts)
            .WithAutomationsEnabled(true)
            .WithReplayRecordingPath("/recordings/run.json")
            .WithReplayMode(ReplayMode.Record)
            .WithPluginDirectories(plugins)
            .WithAdditionalMcpConfigs(mcpConfigs)
            .WithAdditionalDirectories(addDirs)
            .WithFileLoggingEnabled(true)
            .WithDisableEagerPowerShellResolution(true)
            .WithMemoryReleasePolicyEnabled(true)
            .WithBundledBinaryRoot("/opt/galaxy/bin")

        let config = builder.Build()

        // Mutating caller lists and builder after Build() must never mutate the built configuration.
        sources.Add("/cfg/mutated")
        allowedHosts.Clear()
        plugins.Add("/plugins/mutated")
        mcpConfigs.Clear()
        addDirs.Clear()
        let _ = builder
            .WithDataDirectory("/mutated")
            .AddConfigSource("/cfg/after")
            .WithSecretStore(SecretStoreKind.OsKeychain)
            .WithOffline(false)

        Assert.Equal("/var/galaxy-data", config.DataDirectory)
        Assert.Equal([]string{"/cfg/first", "/cfg/second"}, config.ConfigSources)
        Assert.Equal(SecretStoreKind.EncryptedFile, config.SecretStore)
        Assert.Equal(SecretStoreKeySource.FromFileDescriptor(7), config.SecretStoreKey)
        Assert.Equal("fd:7", config.SecretStoreKey!!.ToString())
        Assert.Equal(SecretStoreKeySource.FromFile("/run/keys/new.key"), config.SecretStoreNewKey)
        Assert.Equal("file:/run/keys/new.key", config.SecretStoreNewKey!!.ToString())
        Assert.Equal("/cfg/session-defaults.json", config.SessionDefaultsPath)
        Assert.Equal(ProxyMode.Ambient, config.ProxyMode)
        Assert.Equal(RuntimeLogLevel.Debug, config.LogLevel)
        Assert.Equal("/var/log/galaxy", config.LogDirectory)
        Assert.Equal(120, config.SessionIdleTimeoutSeconds!!)
        Assert.Equal(TimeSpan.FromSeconds(120.0), config.SessionIdleTimeout!!)
        Assert.Equal(1800, config.KeepOwnerlessSessionsSeconds)
        Assert.Equal(TimeSpan.FromSeconds(1800.0), config.KeepOwnerlessSessions)
        Assert.True(config.Offline)
        Assert.Equal([]string{"inference.local:8080", "10.0.0.5"}, config.OfflineAllowedHosts)
        Assert.True(config.AutomationsEnabled)
        Assert.Equal("/recordings/run.json", config.ReplayRecordingPath)
        Assert.Equal(ReplayMode.Record, config.ReplayMode)
        Assert.Equal([]string{"/plugins/a", "/plugins/b"}, config.PluginDirectories)
        Assert.Equal([]string{"/mcp/1.json", "/mcp/2.json"}, config.AdditionalMcpConfigs)
        Assert.Equal([]string{"/work/extra1", "/work/extra2"}, config.AdditionalDirectories)
        Assert.True(config.FileLoggingEnabled)
        Assert.True(config.IsFileLoggingEffective)
        Assert.Equal("/var/log/galaxy", config.ResolveEffectiveLogDirectory())
        Assert.True(config.DisableEagerPowerShellResolution)
        Assert.True(config.MemoryReleasePolicyEnabled)
        Assert.Equal("/opt/galaxy/bin", config.BundledBinaryRoot)
    }

    @Fact
    public func EffectiveLogDirectoryAndNormalizationFollowSpecRules() {
        let withDefaultLogDir = LaunchConfigurationBuilder()
            .WithDataDirectory("/data/rt")
            .WithLogDirectory("   ")
            .WithFileLoggingEnabled(true)
            .WithSessionIdleTimeoutSeconds(0)
            .Build()
        Assert.Null(withDefaultLogDir.LogDirectory)
        Assert.Null(withDefaultLogDir.SessionIdleTimeoutSeconds)
        Assert.True(withDefaultLogDir.IsFileLoggingEffective)
        Assert.Equal(Path.Combine("/data/rt", "logs"), withDefaultLogDir.ResolveEffectiveLogDirectory())

        let suppressedByLevel = LaunchConfigurationBuilder()
            .WithDataDirectory("/data/rt")
            .WithLogDirectory("/custom/logs")
            .WithLogLevel(RuntimeLogLevel.None)
            .WithFileLoggingEnabled(true)
            .Build()
        Assert.False(suppressedByLevel.IsFileLoggingEffective)
        Assert.Null(suppressedByLevel.ResolveEffectiveLogDirectory())

        Assert.Equal("dpapi", SecretStoreKeySource.Dpapi().ToString())
        let _ = Assert.Throws[ArgumentOutOfRangeException](() -> SecretStoreKeySource.FromFileDescriptor(-1))
        let _ = Assert.Throws[ArgumentException](() -> SecretStoreKeySource.FromFile("  "))
        let _ = Assert.Throws[ArgumentOutOfRangeException](() -> LaunchConfigurationBuilder().WithSessionIdleTimeoutSeconds(-1))
        let _ = Assert.Throws[ArgumentOutOfRangeException](() -> LaunchConfigurationBuilder().WithKeepOwnerlessSessionsSeconds(-1))
    }

    @Theory
    @InlineData("none", RuntimeLogLevel.None)
    @InlineData("off", RuntimeLogLevel.None)
    @InlineData("SILENT", RuntimeLogLevel.None)
    @InlineData("error", RuntimeLogLevel.Error)
    @InlineData("warn", RuntimeLogLevel.Warn)
    @InlineData("Warning", RuntimeLogLevel.Warn)
    @InlineData("info", RuntimeLogLevel.Info)
    @InlineData("default", RuntimeLogLevel.Info)
    @InlineData("debug", RuntimeLogLevel.Debug)
    @InlineData("verbose", RuntimeLogLevel.Debug)
    @InlineData("trace", RuntimeLogLevel.Trace)
    @InlineData("ALL", RuntimeLogLevel.Trace)
    public func RuntimeLogLevelParserSupportsCanonicalNamesAndAliases(text string, expected RuntimeLogLevel) {
        Assert.True(RuntimeLogLevelParser.TryParse(text, out let actual))
        Assert.Equal(expected, actual)
    }

    @Theory
    @InlineData(nil)
    @InlineData("")
    @InlineData("fatal")
    @InlineData("silly")
    public func RuntimeLogLevelParserRejectsUnknownValues(text string?) {
        Assert.False(RuntimeLogLevelParser.TryParse(text, out _))
    }

    @Fact
    public func EngineLaunchConfigurationIsSetOnceAndRejectsMutationAfterStart() {
        let process = NewProcess()
        let initial = LaunchConfigurationBuilder()
            .WithDataDirectory("/engine/a")
            .AddConfigSource("/cfg/a")
            .WithOffline(true)
            .AddOfflineAllowedHost("127.0.0.1:9000")
            .Build()
        let replacement = LaunchConfiguration.ForDataDirectory("/engine/b")

        using let engine = process.OpenEngine(initial)
        Assert.Same(initial, engine.LaunchConfiguration)
        Assert.True(engine.LaunchConfigurationSlot.HasValue)

        let error = Assert.Throws[InvalidOperationException](() -> engine.SetLaunchConfiguration(replacement))
        Assert.Contains("immutable", error.Message, StringComparison.OrdinalIgnoreCase)
        Assert.False(engine.LaunchConfigurationSlot.TrySet(replacement))
        Assert.Same(initial, engine.LaunchConfiguration)
        Assert.Equal("/engine/a", engine.LaunchConfiguration.DataDirectory)
    }

    @Fact
    public func OperationalKnobEnvironmentRejectsConfigurationHomeAndFeatureFlagVariables() {
        let forbidden = []string{
            "GALAXY_HOME",
            "GALAXY_RUNTIME_PATH",
            "GALAXY_OFFLINE",
            "GALAXY_MODEL",
            "GALAXY_ALLOW_ALL",
            "GALAXY_FEATURE_FLAGS",
            "GALAXY_ENABLED_FEATURE_FLAGS",
            "GALAXY_MCP_APPS",
            "HOME",
            "USERPROFILE",
            "XDG_CONFIG_HOME",
            "XDG_CACHE_HOME",
            "APPDATA",
            "LOCALAPPDATA",
            "ANTHROPIC_API_KEY",
            "OPENAI_API_KEY",
            "GITHUB_TOKEN",
            "GH_TOKEN",
            "TOOL_SEARCH",
            "SANDBOX",
            "GITHUB_COPILOT_PROVIDER",
            "CLAUDE_AGENT_PROVIDER"
        }

        for name in forbidden {
            Assert.False(OperationalKnobEnvironment.IsAllowedKnob(name), "Forbidden env var must not be an operational knob: $name")
            let _ = Assert.Throws[ArgumentException](() -> OperationalKnobEnvironment.Get(name))
        }

        // No feature flag name or alias may ever appear in AllowedKnobNames.
        for entry in FeatureFlagCatalog.Entries {
            Assert.False(
                OperationalKnobEnvironment.IsAllowedKnob(entry.Name),
                "Feature flag '${entry.Name}' must not be an operational knob."
            )
            for alias in entry.Aliases {
                Assert.False(
                    OperationalKnobEnvironment.IsAllowedKnob(alias),
                    "Feature flag alias '$alias' must not be an operational knob."
                )
            }
        }
    }

    @Fact
    public func EnvironmentVariablesForGalaxyHomeAndFeatureFlagsAreNeverReadByRuntimeModels() {
        let saved = Dictionary[string, string?](StringComparer.Ordinal)
        let injected = Dictionary[string, string](StringComparer.Ordinal)
        injected["GALAXY_HOME"] = "/should/never/be/read"
        injected["GALAXY_FEATURE_FLAGS"] = "TOOL_SEARCH,MCP_APPS,GITHUB_COPILOT_PROVIDER,CLAUDE_AGENT_PROVIDER"
        injected["GALAXY_ENABLED_FEATURE_FLAGS"] = "MCP_SKILLS,BUILTIN_TOOL_DEFERRAL"
        injected["TOOL_SEARCH"] = "true"
        injected["MCP_APPS"] = "true"
        injected["SANDBOX"] = "false"
        injected["GITHUB_COPILOT_PROVIDER"] = "true"
        injected["CLAUDE_AGENT_PROVIDER"] = "true"
        injected["GALAXY_PROCESS_LOG_FILE"] = "/var/log/galaxy/operational-knob-probe.log"
        injected["ANTHROPIC_API_KEY"] = "sk-ant-redaction-probe-value"

        for kv in injected {
            saved[kv.Key] = Environment.GetEnvironmentVariable(kv.Key)
            Environment.SetEnvironmentVariable(kv.Key, kv.Value)
        }

        try {
            // LaunchConfiguration never consults GALAXY_HOME or any environment variable.
            let config = LaunchConfiguration.Default
            Assert.Null(config.DataDirectory)
            Assert.Empty(config.ConfigSources)
            Assert.Equal(SecretStoreKind.Memory, config.SecretStore)
            Assert.False(config.Offline)
            Assert.Null(config.LogDirectory)

            // FeatureFlagResolver and FeatureFlagService never read feature-flag env vars.
            let snapshot = FeatureFlagResolver.Resolve()
            Assert.False(snapshot.IsEnabled("TOOL_SEARCH"))
            Assert.False(snapshot.IsEnabled("MCP_APPS"))
            Assert.False(snapshot.IsEnabled("MCP_SKILLS"))
            Assert.False(snapshot.IsEnabled("BUILTIN_TOOL_DEFERRAL"))
            Assert.True(snapshot.IsEnabled("SANDBOX"))
            Assert.False(snapshot.IsEnabled("GITHUB_COPILOT_PROVIDER"))
            Assert.False(snapshot.IsEnabled("CLAUDE_AGENT_PROVIDER"))

            // Allowed operational knobs DO read through OperationalKnobEnvironment.
            Assert.Equal("/var/log/galaxy/operational-knob-probe.log", OperationalKnobEnvironment.Get(OperationalKnob.ProcessLogFile))
            Assert.Equal("/var/log/galaxy/operational-knob-probe.log", OperationalKnobEnvironment.Get("GALAXY_PROCESS_LOG_FILE"))
            Assert.True(OperationalKnobEnvironment.TryGet(OperationalKnob.ProcessLogFile, out let knobVal))
            Assert.Equal("/var/log/galaxy/operational-knob-probe.log", knobVal)

            // 09 §18.1 redaction refresh feeds secret values one-way without allowing Get("ANTHROPIC_API_KEY").
            let _ = Assert.Throws[ArgumentException](() -> OperationalKnobEnvironment.Get("ANTHROPIC_API_KEY"))
            let registered = List[string]()
            OperationalKnobEnvironment.RefreshRedactionValues(
                (secret string) -> registered.Add(secret),
                []string{"GALAXY_PROCESS_LOG_FILE", "   "}
            )
            Assert.Contains("sk-ant-redaction-probe-value", registered)
            Assert.Contains("/var/log/galaxy/operational-knob-probe.log", registered)
        } finally {
            for kv in saved {
                Environment.SetEnvironmentVariable(kv.Key, kv.Value)
            }
        }
    }

    @Fact
    public func RedactionSecretVariableNamesContainAllSpecEntries() {
        let expected = []string{
            "GALAXY_PROVIDER_API_KEY",
            "GALAXY_PROVIDER_API_KEY_COMMAND",
            "GALAXY_PROVIDER_BEARER_TOKEN",
            "GALAXY_PROVIDER_HEADERS",
            "ANTHROPIC_API_KEY",
            "OPENAI_API_KEY",
            "OPENAI_BASE_URL",
            "AZURE_OPENAI_API_KEY",
            "AZURE_OPENAI_API_ENDPOINT",
            "AZURE_OPENAI_KEY_VAULT_URI",
            "AZURE_OPENAI_KEY_VAULT_SECRET_NAME",
            "GITHUB_TOKEN",
            "GH_TOKEN",
            "GITHUB_PERSONAL_ACCESS_TOKEN",
            "GH_ENTERPRISE_TOKEN",
            "GITHUB_ENTERPRISE_TOKEN"
        }
        Assert.Equal(expected.Length, OperationalKnobEnvironment.RedactionSecretVariableNames.Length)
        for name in expected {
            Assert.Contains(name, OperationalKnobEnvironment.RedactionSecretVariableNames)
            Assert.False(OperationalKnobEnvironment.IsAllowedKnob(name))
        }
    }

    @Fact
    public func AllowedKnobNamesMatchEveryOperationalKnobEnumMember() {
        let members = Enum.GetValues[OperationalKnob]()
        Assert.Equal(members.Length, OperationalKnobEnvironment.AllowedKnobNames.Length)
        let seen = HashSet[string](StringComparer.Ordinal)
        for i in 0 ... members.Length {
            let name = OperationalKnobEnvironment.GetVariableName(members[i])
            Assert.Equal(name, OperationalKnobEnvironment.AllowedKnobNames[i])
            Assert.True(seen.Add(name), "Duplicate operational knob name: $name")
            Assert.True(OperationalKnobEnvironment.IsAllowedKnob(name))
        }
    }
}
