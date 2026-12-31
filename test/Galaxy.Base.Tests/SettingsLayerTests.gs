package Galaxy.Base.Tests

import Galaxy.Base.Configuration
import Galaxy.Contracts
import Galaxy.Runtime.Core
import Galaxy.Runtime.Core.Hosting
import Galaxy.Testing.Common
import System
import System.Collections.Generic
import System.IO
import System.Linq
import System.Text
import System.Text.Json
import System.Threading
import Xunit

public class SettingsLayerTests {
    @Theory
    @InlineData("service", "ag", false)
    @InlineData("sandbox", "user", true)
    @InlineData("telemetry", "head", false)
    @InlineData("github", "merge", true)
    @InlineData("memory", "en", false)
    @InlineData("tools", "large", false)
    public func ResolvedSettingsKeepUnknownSurrogateNames(group string, prefix string, managed bool) {
        using let dir = TestTempDirectory()
        let escapedName = prefix + "\\ud800\\ud800"
        let json = "{\"" + group + "\":{\"" + escapedName + "\":1}}"
        let launch = LaunchConfiguration(configSources: []string{dir.Path})
        if !managed { File.WriteAllText(dir.ChildPath("settings.json"), json) }
        let user = SettingsResolution.ReadUsers(launch.ConfigSources, FeatureFlagResolver.NormalizeSettingsFlags)
        let resolved = SettingsResolution(user, if managed { JsonElement.Parse(json) } else { nil },
            launch, FeatureFlagResolver.NormalizeSettingsFlags).Resolve()

        let problem = Assert.Single(resolved.Problems)
        Assert.Equal(ConfigurationProblemCodes.UnknownKey, problem.Code)
        Assert.Equal(group + "." + prefix + char(0xD800).ToString() + char(0xD800).ToString(), problem.Key)
        Assert.Contains("\"" + escapedName + "\":1", resolved.Get(group)!!.GetRawText(), StringComparison.Ordinal)
        Assert.Null(resolved.ModelFamily)
        let _ = FeatureFlagResolver.CombineSettings(resolved, nil)
        let _ = TurnLoopConfig.Resolve(resolved, nil, nil)
        let _ = LargeOutputConfig.FromSettings(resolved)
    }

    @Fact
    public func LargeToolOutputMergesNamedSettingsAndKeepsSiblingDefaults() {
        let projection = SettingsProjection("", SettingsRegistry.Product, "user")
        let named = projection.ReadObject(JsonElement.Parse("{\"tools\":{\"largeOutput\":{\"maxSizeBytes\":4096}}}"))
        let resolution = SettingsResolution(named, nil, LaunchConfiguration(), value -> value)
        let output = resolution.Resolve().Get("tools")!!.GetProperty("largeOutput")
        Assert.Equal(4096, output.GetProperty("maxSizeBytes").GetInt32())
        Assert.True(output.GetProperty("enabled").GetBoolean())
        Assert.False(output.TryGetProperty("outputDir", out _))
    }

    @Fact
    public func RememberedModelComesFromTheFirstNamedSourceThatSetsIt() {
        using let dir = TestTempDirectory()
        let earlier = Directory.CreateDirectory(dir.ChildPath("earlier")).FullName
        let later = Directory.CreateDirectory(dir.ChildPath("later")).FullName
        File.WriteAllText(Path.Combine(earlier, "settings.json"), "{\"model\":\"first-model\"}")
        File.WriteAllText(Path.Combine(later, "settings.json"), "{\"model\":\"second-model\"}")
        let machine = JsonElement.Parse("{\"model\":\"managed-model\"}")
        let launch = LaunchConfiguration(configSources: []string{earlier, later})
        let named = SettingsResolution.ReadUsers(launch.ConfigSources, value -> value)
        Assert.Equal("first-model", SettingsResolution(named, machine, launch, value -> value).NamedModel)
        let empty = SettingsResolution.ReadUsers(Array.Empty[string](), value -> value)
        Assert.Null(SettingsResolution(empty, machine, LaunchConfiguration(), value -> value).NamedModel)
    }

    @Fact
    public func ModelFamilyComesOnlyFromLaunchOrConfiguration() {
        let family = JsonElement.Parse("{\"service\":{\"agent\":{\"modelFamily\":\"gpt-6.1-sol\"}}}")
        let injected = JsonElement.Parse("{\"service\":{\"agent\":{\"modelFamily\":\"kimi-k3\"}}}")
        let projection = SettingsProjection("", SettingsRegistry.Product, "user")
        let settings = SettingsResolution(projection.ReadObject(family), nil, LaunchConfiguration(), value -> value)
        Assert.Equal("gpt-6.1-sol", settings.Resolve(options: injected, clientManaged: injected).ModelFamily)
        let empty = SettingsResolution(projection.Read(nil), nil, LaunchConfiguration(), value -> value)
        Assert.Null(empty.Resolve(options: injected, clientManaged: injected).ModelFamily)
        let machineOnly = SettingsResolution(projection.Read(nil), injected, LaunchConfiguration(), value -> value)
        Assert.Null(machineOnly.Resolve().ModelFamily)
        let isolated = JsonElement.Parse("{\"service\":{\"agent\":{\"modelFamily\":\"\\uD800\"}}}")
        let isolatedSource = SettingsResolution(projection.ReadObject(isolated), nil, LaunchConfiguration(), value -> value)
        Assert.Equal(0xD800, int32(isolatedSource.Resolve().ModelFamily!![0]))
        using let dir = TestTempDirectory()
        let reader = RecordingReader()
        reader.Set(".galaxy/settings.json", injected.GetRawText())
        let repo = RepositorySettingsResolver.Resolve(dir.Path, true, true, reader.ReadSettings)
        let resolved = settings.Resolve(repo)
        Assert.Equal("gpt-6.1-sol", resolved.ModelFamily)
        let problem = Assert.Single(resolved.Problems)
        Assert.Equal(ConfigurationProblemCodes.UnsupportedRepoKey, problem.Code)
        Assert.Equal("service", problem.Key)
        let data = WrapperArgumentTests.PrivateDataDirectory(dir)
        let (launch, error, _) = LaunchArguments.Parse([]string{"--data-dir", data, "--model-family", "claude-opus-5.5"})
        Assert.Null(error)
        let cli = SettingsResolution(projection.ReadObject(family), nil, launch!!, value -> value)
        Assert.Equal("claude-opus-5.5", cli.Resolve(options: injected).ModelFamily)
    }

    @Theory
    @InlineData(0, true)
    @InlineData(1, false)
    @InlineData(2, true)
    @InlineData(3, false)
    @InlineData(4, true)
    public func EachOrdinaryLayerOverridesTheLast(layer int32, expected bool) {
        using let dir = TestTempDirectory()
        let earlier = Directory.CreateDirectory(dir.ChildPath("earlier")).FullName
        let later = Directory.CreateDirectory(dir.ChildPath("later")).FullName
        if layer >= 2 {
            File.WriteAllText(Path.Combine(earlier, "settings.json"), "{\"include_co_authored_by\":true}")
            File.WriteAllText(Path.Combine(later, "settings.json"), "{\"includeCoAuthoredBy\":false,\"contextTier\":\"fallback\"}")
        }
        let repo = RecordingReader()
        if layer >= 3 { repo.Set(".galaxy/settings.json", "{\"includeCoAuthoredBy\":false}") }
        let machine = if layer >= 1 { MachinePolicy("{\"includeCoAuthoredBy\":false}") } else { nil }
        using let engine = Process(repo, machine).OpenEngine(LaunchConfiguration(configSources: []string{earlier, later}))
        let options JsonElement? = if layer >= 4 { JsonElement.Parse("{\"includeCoAuthoredBy\":true}") } else { nil }
        using let session = engine.OpenSession(CancellationToken.None, cwd: dir.Path, enableConfigDiscovery: true,
            trusted: true, settingsOptions: options)
        Assert.Equal(expected, session.Settings.Get("includeCoAuthoredBy")!!.GetBoolean())
        if layer >= 2 { Assert.Equal("fallback", session.Settings.Get("contextTier")!!.GetString()) }
    }

    @Theory
    @InlineData(false, true, true, 0)
    @InlineData(true, false, true, 0)
    @InlineData(true, true, false, 2)
    @InlineData(true, true, true, 4)
    public func RepositoryReadsAreBoundedAndTrustGated(discovery bool, trusted bool, claude bool, count int32) {
        using let dir = TestTempDirectory()
        let reader = RecordingReader()
        reader.Set(".claude/settings.json", "{\"model\":\"ignored\",\"hooks\":{\"sessionStart\":[{\"type\":\"command\"}]}}")
        reader.Files[".claude/settings.local.json"] = GC.AllocateArray[uint8](1024 * 1024 + 1)
        reader.Set(".galaxy/settings.json",
            "{\"respect-gitignore\":false,\"maxSessionCostUsd\":999,\"budgetPolicy\":{},\"mergeStrategy\":\"unsafe\"," +
            "\"model\":\"shared\",\"enabledPlugins\":{\"low\":true,\"constructor\":true}," +
            "\"skillDirectories\":[\"shared\"],\"verifier\":{\"enabled\":true,\"rules\":[{\"name\":\"lint\",\"kind\":\"lsp\"}]}}")
        reader.Set(".galaxy/settings.local.json",
            "{\"model\":\"local\",\"effort_level\":\"high\",\"enabledPlugins\":{\"high\":true}," +
            "\"hooks\":{\"sessionStart\":[{\"type\":\"prompt\"}]},\"skillDirectories\":[\"local\",\"../escape\"]}")
        using let engine = Process(reader, nil).OpenEngine(LaunchConfiguration())
        using let session = engine.OpenSession(CancellationToken.None, cwd: dir.Path, enableConfigDiscovery: discovery,
            trusted: trusted, includeClaudeSettings: claude)
        let settings = session.Settings
        Assert.Equal(count, reader.Calls.Count)
        Assert.True(settings.Get("respectGitignore")!!.GetBoolean())
        Assert.Null(settings.Get("maxSessionCostUsd"))
        Assert.Null(settings.Get("budgetPolicy"))
        Assert.Null(settings.Get("mergeStrategy"))
        if count == 0 {
            Assert.Null(settings.Get("model"))
            return
        }
        Assert.All(reader.Calls, call -> Assert.Equal(1024 * 1024, call.Item2))
        let expected = if claude { []string{".claude/settings.json", ".claude/settings.local.json",
            ".galaxy/settings.json", ".galaxy/settings.local.json"} } else { []string{".galaxy/settings.json", ".galaxy/settings.local.json"} }
        Assert.Equal(expected.Select(file -> Path.GetFullPath(file, dir.Path)), reader.Calls.Select(call -> call.Item1))
        Assert.Equal("local", settings.Get("model")!!.GetString())
        Assert.Equal(RepositorySettingsResolver.WritePath(dir.Path, true), session.Repository.ShadowingFile("MODEL"))
        Assert.Equal(Path.GetFullPath(".galaxy/settings.json", dir.Path), RepositorySettingsResolver.WritePath(dir.Path, false))
        Assert.Equal(dir.ChildPath("local"), settings.Get("skillDirectories")!!.EnumerateArray().Single().GetString())
        Assert.Equal(2, settings.Get("enabledPlugins")!!.EnumerateObject().Count())
        Assert.Equal(if claude { 2 } else { 1 }, settings.Get("hooks")!!.GetProperty("sessionStart").GetArrayLength())
        Assert.Equal(if claude { 1 } else { 0 }, settings.Problems.Count(p -> p.Code == ConfigurationProblemCodes.OversizedFile))
        for key in []string{"maxSessionCostUsd", "budgetPolicy", "mergeStrategy", "verifier.enabled"} {
            Assert.Contains(settings.Problems, p -> p.Code == "unsupported-repo-key" && p.Key == key)
        }
        if claude {
            Assert.Contains(settings.Problems, p -> p.Code == "unsupported-repo-key" && p.Key == "model" &&
                p.Path == Path.GetFullPath(".claude/settings.json", dir.Path))
        }
    }

    @Fact
    public func MachineControlsAndSourceSurviveRepositoryAndClientInputs() {
        using let dir = TestTempDirectory()
        File.WriteAllText(dir.ChildPath("settings.json"),
            "{\"enabledPlugins\":{\"fixed\":false,\"user\":true},\"sandbox\":{\"userPolicy\":{\"network\":{\"processEgress\":\"devRegistries\",\"allowedHosts\":[\"user.example\"]}}}}")
        let repo = RecordingReader()
        repo.Set(".galaxy/settings.json", "{\"model\":\"repository\",\"permissions\":{\"disableBypassPermissionsMode\":false},\"enabledPlugins\":{\"fixed\":false}}")
        let machine = MachinePolicy(
            "{\"model\":\"machine\",\"contextTier\":\"managedTier\",\"mcpRegistryUrl\":\"\",\"allowedMcpServers\":[\"common\",\"machine\"]," +
            "\"permissions\":{\"disableBypassPermissionsMode\":\"disable\"},\"enabledPlugins\":{\"fixed\":true}," +
            "\"sandbox\":{\"enabled\":true,\"userPolicy\":{\"network\":{\"processEgress\":\"open\",\"allowedHosts\":[\"managed.example\"]}}}}")
        using let engine = Process(repo, machine).OpenEngine(LaunchConfiguration(dir.Path, []string{dir.Path}))
        using let session = engine.OpenSession(CancellationToken.None, cwd: dir.Path, enableConfigDiscovery: true, trusted: true,
            clientManagedSettings: JsonElement.Parse(
                "{\"model\":\"client\",\"contextTier\":\"clientTier\",\"mcpRegistryUrl\":\"not-machine\"," +
                "\"allowedMcpServers\":[\"common\",\"client\"],\"permissions\":{\"disableBypassPermissionsMode\":false},\"shellShortcut\":\"client\"}"),
            enforceManagedModelDefaults: true,
            settingsOptions: JsonElement.Parse("{\"model\":\"option\",\"mcpRegistryUrl\":\"option\",\"sandbox\":{\"enabled\":false}}"))
        let settings = session.Settings
        Assert.Equal("machine", settings.Get("model")!!.GetString())
        Assert.Equal("managedTier", settings.Get("contextTier")!!.GetString())
        Assert.Equal("", settings.Get("mcpRegistryUrl")!!.GetString())
        Assert.Equal("client", settings.Get("shellShortcut")!!.GetString())
        Assert.Equal("common", settings.Get("allowedMcpServers")!!.EnumerateArray().Single().GetString())
        Assert.Equal("disable", settings.Get("permissions")!!.GetProperty("disableBypassPermissionsMode").GetString())
        Assert.True(settings.Get("enabledPlugins")!!.GetProperty("fixed").GetBoolean())
        let sandbox = settings.Get("sandbox")!!
        Assert.True(sandbox.GetProperty("enabled").GetBoolean())
        Assert.Equal("devRegistries", sandbox.GetProperty("userPolicy").GetProperty("network").GetProperty("processEgress").GetString())
        Assert.Equal(0, sandbox.GetProperty("userPolicy").GetProperty("network").GetProperty("allowedHosts").GetArrayLength())
        Assert.True(sandbox.GetProperty("network").GetProperty("emptyAllowlistDeniesAll").GetBoolean())
        let connection = engine.OpenConnection()
        let result = Handshake.Connect(connection, JsonElement.Parse("{}"), CancellationToken.None).Result
        let source = Assert.Single(result.RuntimeConfiguration!!.ManagedPolicySources!!)
        Assert.Equal("mdm", source.Kind!!.Value)
        Assert.Equal("test-policy", source.Location)
    }

    @Fact
    public func RuntimeGatesUseStartupSettingsOnlyAndSessionsUseMappedFlags() {
        using let dir = TestTempDirectory()
        File.WriteAllText(dir.ChildPath("settings.json"),
            "{\"toolSearch\":true,\"enabledFeatureFlags\":{\"GITHUB_COPILOT_PROVIDER\":true,\"TOOL_SEARCH\":false}}")
        using let engine = Process(nil, MachinePolicy("{\"enabledFeatureFlags\":{\"CLAUDE_AGENT_PROVIDER\":true}}"))
            .OpenEngine(LaunchConfiguration(configSources: []string{dir.Path}))
        using let session = engine.OpenSession(CancellationToken.None, overrides: Dictionary[string, bool]{
            ["GITHUB_COPILOT_PROVIDER"] = false, ["CLAUDE_AGENT_PROVIDER"] = false
        })
        let flags = session.FeatureFlags.Snapshot()
        Assert.True(flags.IsEnabled("GITHUB_COPILOT_PROVIDER"))
        Assert.True(flags.IsEnabled("CLAUDE_AGENT_PROVIDER"))
        Assert.False(flags.IsEnabled("TOOL_SEARCH"))
        Assert.False(flags.IsEnabled("TOOL_SEARCH_DISABLED"))
        using let disabled = Process(nil, nil).OpenEngine(LaunchConfiguration())
        using let attempted = disabled.OpenSession(CancellationToken.None, overrides: Dictionary[string, bool]{["CLAUDE_AGENT_PROVIDER"] = true})
        Assert.False(attempted.FeatureFlags.Snapshot().IsEnabled("CLAUDE_AGENT_PROVIDER"))
    }

    @Theory
    @InlineData(false, "warning")
    @InlineData(true, "none")
    public func ExplicitStartupOptionsOverrideFileSettings(explicitOptions bool, level string) {
        using let dir = TestTempDirectory()
        let data = WrapperArgumentTests.PrivateDataDirectory(dir)
        File.WriteAllText(Path.Combine(data, "settings.json"), "{\"logLevel\":\"warning\",\"proxyMode\":\"ambient\"}")
        let host = Process(nil, nil)
        let argv = if explicitOptions {
            []string{"--data-dir=" + data, "--config-source=" + data, "--log-level=none", "--proxy-mode=environment"}
        } else {
            []string{"--data-dir=" + data, "--config-source=" + data}
        }
        let json = JsonSerializer.SerializeToUtf8Bytes(argv)
        using let errors = StringWriter()
        let knobs = EnvironmentKnobRegistry(LogEnvironment(Dictionary[string, string?]()), TimeProvider.System)
        let id = EmbeddedHostStart.Start(host, ReadOnlyMemory[uint8](json), nil, 0U, errors, knobs, TimeProvider.System)
        Assert.NotEqual(0U, id)
        using let engine = host.FindServer(id)!!
        Assert.Equal(level, engine.RuntimeSettings.Get("logLevel")!!.GetString())
        Assert.Null(engine.RuntimeSettings.Get("proxyMode"))
        Assert.Equal(ProxyMode.Environment, engine.LaunchConfiguration.ProxyMode)
        Assert.Equal(if explicitOptions { RuntimeLogLevel.None } else { RuntimeLogLevel.Warn }, engine.LaunchConfiguration.LogLevel)
    }

    @Theory
    @InlineData("false")
    @InlineData("{\"enabled\":false}")
    public func MemorySettingsFormsBothDisableAgenticMemory(value string) {
        using let dir = TestTempDirectory()
        File.WriteAllText(dir.ChildPath("settings.json"), "{\"memory\":" + value + "}")
        using let engine = Process(nil, nil).OpenEngine(LaunchConfiguration(configSources: []string{dir.Path}))
        using let session = engine.OpenSession(CancellationToken.None)
        Assert.True(session.FeatureFlags.Snapshot().IsEnabled("galaxy-feature-agentic-memory-disabled"))
    }

    @Theory
    @InlineData("\"galaxy_builtin_tool_deferral\":true", true)
    @InlineData("\"BUILTIN_TOOL_DEFERRAL\":false,\"galaxy_builtin_tool_deferral\":true", false)
    public func SourceOrderBeatsSpellingButCanonicalEntryWinsWithinASource(deferral string, enabled bool) {
        using let dir = TestTempDirectory()
        let first = Directory.CreateDirectory(dir.ChildPath("first")).FullName
        let second = Directory.CreateDirectory(dir.ChildPath("second")).FullName
        let third = Directory.CreateDirectory(dir.ChildPath("third")).FullName
        File.WriteAllText(Path.Combine(first, "settings.json"),
            "{\"enabledFeatureFlags\":{\"\\ud800\":true,\"TOOL_SEARCH\":false," + deferral + "}}")
        File.WriteAllText(Path.Combine(second, "settings.json"), "{\"enabledFeatureFlags\":{\"tool_search\":true,\"BUILTIN_TOOL_DEFERRAL\":false}}")
        File.WriteAllText(Path.Combine(third, "settings.json"), "{\"enabledFeatureFlags\":{\"TOOL_SEARCH\":false}}")
        using let engine = Process(nil, nil).OpenEngine(LaunchConfiguration(configSources: []string{first, second, third}))
        using let session = engine.OpenSession(CancellationToken.None, isExperimentalMode: true)
        let flags = session.FeatureFlags.Snapshot()
        Assert.False(flags.IsEnabled("TOOL_SEARCH"))
        Assert.Equal(enabled, flags.IsEnabled("BUILTIN_TOOL_DEFERRAL"))
    }

    @Theory
    @InlineData("\"path\":\"<absolute>\"", true, 120000)
    @InlineData("\"path\":\"<absolute>\"", false, 900000)
    @InlineData("\"args\":[]", true, -1)
    @InlineData("\"path\":\"<absolute>\\uD800\"", true, -1)
    @InlineData("\"path\":\"<absolute>\",\"\\uD800\":null", true, -1)
    public func HeadersProviderLayersMergeSuppliedFieldsOrDisable(higherFields string, lowerOptions bool, expectedInterval int32) {
        using let dir = TestTempDirectory()
        let higher = Directory.CreateDirectory(dir.ChildPath("higher")).FullName
        let lower = Directory.CreateDirectory(dir.ChildPath("lower")).FullName
        let higherFile = Path.Combine(higher, "settings.json")
        let lowerProvider = JsonEncodedText.Encode(Path.Combine(lower, "headers-provider")).ToString()
        let higherPath = Path.Combine(higher, "headers-provider")
        let higherProvider = JsonEncodedText.Encode(higherPath).ToString()
        let options = if lowerOptions { ",\"args\":[\"lower\"],\"refreshIntervalMs\":120000" } else { "" }
        File.WriteAllText(Path.Combine(lower, "settings.json"),
            "{\"telemetry\":{\"headersProvider\":{\"path\":\"$lowerProvider\"$options},\"capture\":{\"toolOutput\":true}}}")
        let fields = higherFields.Replace("<absolute>", higherProvider, StringComparison.Ordinal)
        File.WriteAllText(higherFile, "{\"logLevel\":\"debug\",\"telemetry\":{\"headersProvider\":{$fields}}}")

        using let engine = Process(nil, nil).OpenEngine(LaunchConfiguration(configSources: []string{higher, lower}))
        let telemetry = engine.RuntimeSettings.Get("telemetry")!!
        Assert.True(telemetry.GetProperty("capture").GetProperty("toolOutput").GetBoolean())
        Assert.Equal("debug", engine.RuntimeSettings.Get("logLevel")!!.GetString())
        let present = telemetry.TryGetProperty("headersProvider", out let provider)
        Assert.Equal(expectedInterval >= 0, present)
        if present {
            Assert.Empty(engine.RuntimeSettings.Problems)
            Assert.Equal(higherPath, provider.GetProperty("path").GetString())
            Assert.Equal(expectedInterval, provider.GetProperty("refreshIntervalMs").GetInt32())
            let args = provider.GetProperty("args")
            if lowerOptions { Assert.Equal("lower", Assert.Single(args.EnumerateArray()).GetString()) }
            else { Assert.Equal(0, args.GetArrayLength()) }
        } else {
            let problem = Assert.Single(engine.RuntimeSettings.Problems)
            Assert.Equal(ConfigurationProblemCodes.InvalidValue, problem.Code)
            Assert.Equal("telemetry.headersProvider", problem.Key)
            Assert.Equal(higherFile, problem.Path)
        }
    }

    @Theory
    @InlineData("[]", false)
    @InlineData("[{\"name\":\"duplicate\",\"origin\":\"local\"},{\"name\":\"local\",\"origin\":\"local\"}]", true)
    public func RepositoryVerifierListsReplaceSharedListsThenFoldUserFirst(local string, hasLocal bool) {
        using let dir = TestTempDirectory()
        let user = "[{\"name\":\"duplicate\",\"origin\":\"user\"}]"
        let sharedRules = "[{\"name\":\"shared\",\"origin\":\"shared\"}]"
        File.WriteAllText(dir.ChildPath("settings.json"), VerifierSettings(user))
        let repo = RecordingReader()
        repo.Set(".galaxy/settings.json", VerifierSettings(sharedRules))
        repo.Set(".galaxy/settings.local.json", VerifierSettings(local))
        using let engine = Process(repo, nil).OpenEngine(LaunchConfiguration(configSources: []string{dir.Path}))
        using let session = engine.OpenSession(CancellationToken.None, cwd: dir.Path, enableConfigDiscovery: true, trusted: true)
        let verifier = session.Settings.Get("verifier")!!
        for field in []string{"rules", "formatters"} {
            let entries = verifier.GetProperty(field).EnumerateArray().ToArray()
            Assert.Equal(if hasLocal { 2 } else { 1 }, entries.Length)
            Assert.Equal("user", entries[0].GetProperty("origin").GetString())
            if hasLocal { Assert.Equal("local", entries[1].GetProperty("name").GetString()) }
        }
    }

    private func VerifierSettings(list string) string ->
        "{\"verifier\":{\"rules\":" + list + ",\"formatters\":" + list + "}}"

    @Fact
    public func ManagedMcpDenialsAccumulateAcrossPolicySources() {
        let machine = MachinePolicy("{\"deniedMcpServers\":[{\"serverName\":\"machine\"},{\"serverName\":\"shared\"}]}")
        using let engine = Process(nil, machine).OpenEngine(LaunchConfiguration())
        using let session = engine.OpenSession(CancellationToken.None,
            clientManagedSettings: JsonElement.Parse("{\"deniedMcpServers\":[{\"serverName\":\"client\"},{\"serverName\":\"shared\"}]}"),
            settingsOptions: JsonElement.Parse("{\"deniedMcpServers\":[]}"))
        let names = session.Settings.Get("deniedMcpServers")!!.EnumerateArray().Select(item -> item.GetProperty("serverName").GetString())
        Assert.Equal([]string{"client", "shared", "machine"}, names)
    }

    @Fact
    public func ManagedUrlAndMergeControlsSurviveOrdinaryOverlays() {
        using let dir = TestTempDirectory()
        File.WriteAllText(dir.ChildPath("settings.json"),
            "{\"allowedUrls\":[\"user.example\"],\"deniedUrls\":[\"user-deny.example\"],\"github\":{\"mergePreApproval\":[\"github.com/org/user\"]}}")
        let machine = MachinePolicy("{\"allowedUrls\":[\"machine.example\",\"common.example\"],\"deniedUrls\":[\"machine-deny.example\"]," +
            "\"github\":{\"mergePreApproval\":[\"github.com/org/machine\",\"github.com/org/common\"]}}")
        using let engine = Process(nil, machine).OpenEngine(LaunchConfiguration(configSources: []string{dir.Path}))
        Assert.Equal(2, engine.RuntimeSettings.Get("allowedUrls")!!.GetArrayLength())
        using let session = engine.OpenSession(CancellationToken.None,
            clientManagedSettings: JsonElement.Parse("{\"allowedUrls\":[\"common.example\",\"client.example\"],\"deniedUrls\":[\"client-deny.example\"]," +
                "\"github\":{\"mergePreApproval\":[\"github.com/org/common\"]}}"),
            settingsOptions: JsonElement.Parse("{\"allowedUrls\":[\"session.example\"],\"github\":{\"mergePreApproval\":[\"github.com/org/session\"]}}"))
        let settings = session.Settings
        Assert.Equal("common.example", settings.Get("allowedUrls")!!.EnumerateArray().Single().GetString())
        Assert.Equal([]string{"user-deny.example", "client-deny.example", "machine-deny.example"},
            settings.Get("deniedUrls")!!.EnumerateArray().Select(item -> item.GetString()))
        Assert.Equal("github.com/org/common", settings.Get("github")!!.GetProperty("mergePreApproval").EnumerateArray().Single().GetString())
    }

    @Fact
    public func RepositoryPermissionsKeepOnlyAllowlistedSwitches() {
        using let dir = TestTempDirectory()
        let repo = RecordingReader()
        repo.Set(".galaxy/settings.json",
            "{\"permissions\":{\"futureControl\":true,\"allow\":[\"Shell\"],\"disable-bypass-permissions-mode\":\"disable\"}}")
        using let engine = Process(repo, nil).OpenEngine(LaunchConfiguration())
        using let session = engine.OpenSession(CancellationToken.None, cwd: dir.Path, enableConfigDiscovery: true, trusted: true)
        let permission = session.Settings.Get("permissions")!!.EnumerateObject().Single()
        Assert.Equal("disableBypassPermissionsMode", permission.Name)
        Assert.Equal("disable", permission.Value.GetString())
        Assert.Equal([]string{"permissions.futureControl", "permissions.allow"},
            session.Settings.Problems.Where(p -> p.Code == ConfigurationProblemCodes.UnsupportedRepoKey).Select(p -> p.Key))
    }

    @Fact
    public func RepositoryDirectoryListSkipsOnlyMalformedUnicodeEntries() {
        using let dir = TestTempDirectory()
        let repo = RecordingReader()
        repo.Set(".galaxy/settings.json", "{\"skillDirectories\":[\"broken\\ud800\",\"valid-\\ud83c\\udf0c\"]}")
        using let engine = Process(repo, nil).OpenEngine(LaunchConfiguration())
        using let session = engine.OpenSession(CancellationToken.None, cwd: dir.Path, enableConfigDiscovery: true, trusted: true)
        Assert.Equal(dir.ChildPath("valid-🌌"), session.Settings.Get("skillDirectories")!!.EnumerateArray().Single().GetString())
        let problem = Assert.Single(session.Settings.Problems)
        Assert.Equal(ConfigurationProblemCodes.InvalidValue, problem.Code)
        Assert.Equal("skillDirectories", problem.Key)
    }

    @Fact
    public func ManagedMapsPreserveClientEntriesAndMachineWinsCollisions() {
        let machine = MachinePolicy("{\"enabledFeatureFlags\":{\"MCP_APPS\":true,\"BUILTIN_TOOL_DEFERRAL\":false}," +
            "\"enabledPlugins\":{\"fixed\":false},\"extraKnownMarketplaces\":{\"fixed\":{\"source\":\"machine\"}}}")
        using let engine = Process(nil, machine).OpenEngine(LaunchConfiguration())
        using let session = engine.OpenSession(CancellationToken.None, clientManagedSettings: JsonElement.Parse(
            "{\"enabledFeatureFlags\":{\"TOOL_SEARCH\":true,\"galaxy_builtin_tool_deferral\":true}," +
            "\"enabledPlugins\":{\"fixed\":true,\"extra\":true}," +
            "\"extraKnownMarketplaces\":{\"fixed\":{\"source\":\"client\"},\"extra\":{\"source\":\"client\"}}}"))
        let flags = session.FeatureFlags.Snapshot()
        Assert.True(flags.IsEnabled("TOOL_SEARCH"))
        Assert.True(flags.IsEnabled("MCP_APPS"))
        Assert.False(flags.IsEnabled("BUILTIN_TOOL_DEFERRAL"))
        let plugins = session.Settings.Get("enabledPlugins")!!
        Assert.True(plugins.GetProperty("extra").GetBoolean())
        Assert.False(plugins.GetProperty("fixed").GetBoolean())
        let marketplaces = session.Settings.Get("extraKnownMarketplaces")!!
        Assert.Equal("client", marketplaces.GetProperty("extra").GetProperty("source").GetString())
        Assert.Equal("machine", marketplaces.GetProperty("fixed").GetProperty("source").GetString())
    }

    @Fact
    public func VerifierNamedUnionPreservesIsolatedSurrogateNames() {
        using let dir = TestTempDirectory()
        File.WriteAllText(dir.ChildPath("settings.json"),
            VerifierSettings("[{\"name\":\"\\uD800\",\"origin\":\"user\"},{\"na\\ud800\\ud800\":1}]"))
        let repo = RecordingReader()
        repo.Set(".galaxy/settings.json", VerifierSettings("[{\"name\":\"\\ud800\",\"origin\":\"duplicate\"},{\"name\":\"\\ud801\",\"origin\":\"repo\"}]"))
        using let engine = Process(repo, nil).OpenEngine(LaunchConfiguration(configSources: []string{dir.Path}))
        using let session = engine.OpenSession(CancellationToken.None, cwd: dir.Path, enableConfigDiscovery: true, trusted: true)
        Assert.Equal([]string{"user", "repo"}, session.Settings.Get("verifier")!!.GetProperty("rules")
            .EnumerateArray().Select(item -> item.GetProperty("origin").GetString()))
    }

    private func Process(reader RecordingReader?, machine MachinePolicy?) ProcessScope {
        let registry = SeamRegistry()
        let required = RequiredHooks()
        registry.SessionConstruction.Register(required)
        registry.SessionControl.Register(required)
        registry.NativeSessionExecution.Register(required)
        registry.MethodInvocation.Register(required)
        registry.LifecycleProvider.Register(required)
        if reader != nil { registry.RepositorySettingsReader.Register(reader) }
        if machine != nil { registry.DiscoveryManagedSettingsProvider.Register(machine) }
        registry.Build()
        return ProcessScope(registry)
    }

    private sealed class RequiredHooks : ISessionConstruction, ISessionControl, INativeSessionExecution, IMethodInvocation, ILifecycleProvider {
        public prop FeatureId string -> "required-test"
    }

    private sealed class MachinePolicy(json string) : IDiscoveryManagedSettingsProvider {
        public prop FeatureId string -> "managed-test"

        public func ReadSettings() (JsonElement?, IReadOnlyList[ManagedPolicySource]) ->
            (JsonElement.Parse(json), []ManagedPolicySource{
                ManagedPolicySource{Kind: ManagedPolicySourceKind("mdm"), Location: "test-policy"}
            })
    }

    private sealed class RecordingReader : IRepositorySettingsReader {
        public prop FeatureId string -> "repo-test"
        internal let Calls List[(string, int32)] = List[(string, int32)]()
        internal let Files Dictionary[string, []uint8] = Dictionary[string, []uint8](StringComparer.Ordinal)

        internal func Set(file string, json string) { Files[file] = Encoding.UTF8.GetBytes(json) }

        public func ReadSettings(path string, maximumBytes int32) ReadOnlyMemory[uint8]? {
            Calls.Add((path, maximumBytes))
            let key = Path.GetFileName(Path.GetDirectoryName(path)) + "/" + Path.GetFileName(path)
            return if Files.TryGetValue(key, out let bytes) { ReadOnlyMemory[uint8](bytes) } else { nil }
        }
    }
}
