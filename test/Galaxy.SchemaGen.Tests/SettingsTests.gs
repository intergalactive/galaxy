package Galaxy.SchemaGen.Tests

import Galaxy.Base.Configuration
import Galaxy.Base.Strings
import Galaxy.Testing.Common
import Json.Schema
import System
import System.IO
import System.Linq
import System.Text
import System.Text.Json
import System.Threading
import System.Threading.Tasks
import Xunit

public class SettingsTests {
    private let token CancellationToken = CancellationToken.None
    private let jsonc JsonDocumentOptions = JsonDocumentOptions{CommentHandling: JsonCommentHandling.Skip, AllowTrailingCommas: true}

    @Fact
    public async func LoadsAndWritesJsoncWithoutReflection() Task {
        Assert.False(JsonSerializer.IsReflectionEnabledByDefault)
        using let dir = TestTempDirectory()
        let path = dir.ChildPath("settings.json")
        let file = SettingsFile(path, TimeProvider.System)
        File.WriteAllText(path, "{\n// editor setting\n\"$$schema\":\"https://example.test/settings\",\n" +
            "\"log_level\":\"debug\",\n\"TELEMETRY\":{\"CAPTURE\":{\"tool-arguments\":true,\"TOOL_OUTPUT\":true," +
            "\"policy_Detail\":true,\"FutureField\":{/* preserved */\"Other_Key\":1,},},},\n" +
            "\"WORK_FLOWS\":{\"untouched\":true},\n\"WORKFLOWS\":{\"DEFAULT_LIMITS\":{\"MAX-CONCURRENT_SUBAGENTS\":3}},\n" +
            "\"AHP_ENVIRONMENT\":{\"OUTGOING_CONNECTIONS\":[{\"URL\":\"ws://localhost\",\"CONNECT\":false}]},\n" +
            "\"ENABLED_FEATURE_FLAGS\":{\"FLAG_Keep-Spelling\":false},\"PROXY_MODE\":\"not-a-mode\",\n}")
        let loaded = await file.ReadAsync(token)
        Assert.Equal("debug", loaded.Get("logLevel")!!.GetString())
        Assert.Null(loaded.Get("$$schema"))
        let capture = loaded.Get("telemetry")!!.GetProperty("capture")
        Assert.True(capture.GetProperty("toolArguments").GetBoolean())
        Assert.True(capture.GetProperty("toolOutput").GetBoolean())
        Assert.True(capture.GetProperty("policyDetail").GetBoolean())
        Assert.Equal(1, capture.GetProperty("FutureField").GetProperty("Other_Key").GetInt32())
        Assert.Equal(3, loaded.Get("workflows")!!.GetProperty("defaultLimits").GetProperty("maxConcurrentSubagents").GetInt32())
        Assert.False(loaded.Get("ahpEnvironment")!!.GetProperty("outgoingConnections")[0].GetProperty("connect").GetBoolean())
        Assert.False(loaded.Get("enabledFeatureFlags")!!.GetProperty("FLAG_Keep-Spelling").GetBoolean())
        Assert.Equal([]string{"telemetry.capture.FutureField", "WORK_FLOWS"},
            loaded.Problems.Where(problem -> problem.Code == ConfigurationProblemCodes.UnknownKey)
                .Select(problem -> problem.Key!!).ToArray())
        Assert.Equal("proxyMode", Assert.Single(loaded.Problems,
            problem -> problem.Code == ConfigurationProblemCodes.InvalidValue).Key)
        Assert.Null(loaded.Get("proxyMode"))

        let written = await file.WriteKeyAsync("LOG-LEVEL", JsonElement.Parse("\"info\""), token)
        Assert.Equal("info", written.Get("logLevel")!!.GetString())
        let persisted = JsonElement.Parse(File.ReadAllText(path))
        Assert.Equal("https://example.test/settings", persisted.GetProperty("$$schema").GetString())
        Assert.Equal("not-a-mode", persisted.GetProperty("PROXY_MODE").GetString())
        Assert.False(persisted.TryGetProperty("log_level", out _))
        Assert.False(persisted.GetProperty("TELEMETRY").GetProperty("CAPTURE").TryGetProperty("prompts", out _))
        Assert.Contains(written.Problems, problem -> problem.Key == "telemetry.capture.FutureField")
    }

    @Fact
    public async func EditingAnUnrelatedSettingDoesNotRoundRetryStatusTokens() Task {
        using let dir = TestTempDirectory()
        let path = dir.ChildPath("settings.json")
        let file = SettingsFile(path, TimeProvider.System)
        let scalar = "418.00000000000001"
        let end = "599.00000000000001"
        File.WriteAllText(path, "{\"SERVICE\":{\"AGENT\":{\"RETRY_POLICY\":{\"error_codes_to_retry\":[$scalar,[5e2,$end]]}}}}")
        let before = await file.ReadAsync(token)
        let problem = Assert.Single(before.Problems)
        Assert.Equal(ConfigurationProblemCodes.InvalidValue, problem.Code)
        Assert.Equal("service.agent.retryPolicy.errorCodesToRetry", problem.Key)

        let _ = await file.WriteKeyAsync("logLevel", JsonElement.Parse("\"info\""), token)
        let after = await file.ReadAsync(token)
        Assert.Equal(problem, Assert.Single(after.Problems))
        let retry = after.Get("service")!!.GetProperty("agent").GetProperty("retryPolicy").GetProperty("errorCodesToRetry")
        Assert.Empty(retry.EnumerateArray())
        let stored = JsonElement.Parse(File.ReadAllText(path)).GetProperty("SERVICE").GetProperty("AGENT")
            .GetProperty("RETRY_POLICY").GetProperty("error_codes_to_retry")
        Assert.Equal(scalar, stored[0].GetRawText())
        Assert.Equal("5e2", stored[1][0].GetRawText())
        Assert.Equal(end, stored[1][1].GetRawText())
    }

    @Theory
    @InlineData("// only a comment\n /* block */", true)
    @InlineData("{\"log_level\":", false)
    @InlineData("[]", false)
    public async func StartupFallsBackButOnlyParsedFilesCanBeMutated(input string, writable bool) Task {
        using let dir = TestTempDirectory()
        let path = dir.ChildPath("settings.json")
        File.WriteAllText(path, input)
        let file = SettingsFile(path, TimeProvider.System)
        let loaded = await file.ReadAsync(token)
        Assert.False(loaded.Get("telemetry")!!.GetProperty("capture").GetProperty("prompts").GetBoolean())
        Assert.Null(loaded.Get("logLevel"))
        if writable {
            Assert.Empty(loaded.Problems)
            let written = await file.WriteKeyAsync("proxyUrl", JsonElement.Parse("\"http://localhost\""), token)
            Assert.Equal("http://localhost", written.Get("proxyUrl")!!.GetString())
            Assert.False(JsonElement.Parse(File.ReadAllText(path)).TryGetProperty("telemetry", out _))
        } else {
            Assert.Equal(ConfigurationProblemCodes.MalformedFile, Assert.Single(loaded.Problems).Code)
            let bytes = File.ReadAllBytes(path)
            let _ = await Assert.ThrowsAsync[InvalidConfigurationException](() -> file.WriteKeyAsync("logLevel", nil, token))
            Assert.Equal(bytes, File.ReadAllBytes(path))
        }
    }

    @Fact
    public async func RepositoryStripsPrototypeMembersEvenInsideUnknownArrays() Task {
        using let dir = TestTempDirectory()
        let path = dir.ChildPath("settings.json")
        File.WriteAllText(path, "{\"__proto__\":{},\"future\":[{\"constructor\":{},\"nested\":{\"prototype\":{},\"safe\":1}}]}")
        let user = await SettingsFile(path, TimeProvider.System).ReadAsync(token)
        Assert.NotNull(user.Get("__proto__"))
        let repo = SettingsFile(path, TimeProvider.System, repository: true)
        let loaded = await repo.ReadAsync(token)
        Assert.Null(loaded.Get("__proto__"))
        Assert.Equal(ConfigurationSource.Repo, Assert.Single(loaded.Problems).Source)
        let future = loaded.Get("future")!![0]
        Assert.False(future.TryGetProperty("constructor", out _))
        let nested = future.GetProperty("nested")
        Assert.False(nested.TryGetProperty("prototype", out _))
        Assert.Equal(1, nested.GetProperty("safe").GetInt32())
        let _ = await repo.WriteKeyAsync("unknown", JsonElement.Parse("true"), token)
        let persisted = File.ReadAllText(path)
        for key in []string{"__proto__", "constructor", "prototype"} { Assert.DoesNotContain(key, persisted) }
    }

    @Theory
    @InlineData("{\"RUNTIME_DAEMON\":\"on\",\"share_on_start\":true}", "{\"runtimeDaemon\":\"on\",\"shareOnStart\":true}")
    @InlineData("{\"MAX-SESSION-BILLED-TOKENS\":\"not yet validated\",\"update_channel\":true}", "{\"maxSessionBilledTokens\":\"not yet validated\",\"updateChannel\":true}")
    @InlineData("{\"SERVICE\":{\"AGENT\":{\"RETRY_POLICY\":{\"error_codes_to_retry\":[503]}}},\"ACp\":{\"editor-buffers\":false}}", "{\"service\":{\"agent\":{\"retryPolicy\":{\"errorCodesToRetry\":[503]}}},\"acp\":{\"editorBuffers\":false}}")
    @InlineData("{\"MCP_REGISTRY_URL\":\"example\",\"EXTENSIONS\":{\"DISABLED_EXTENSIONS\":[\"id\"]},\"DYNAMIC_RETRIEVAL\":{\"MCP\":true}}", "{\"mcpRegistryUrl\":\"example\",\"extensions\":{\"disabledExtensions\":[\"id\"]},\"dynamicRetrieval\":{\"mcp\":true}}")
    @InlineData("{\"SESSION_RETENTION\":{\"MAX_SESSIONS\":5},\"SCREEN_MODE\":\"inline\",\"FOOTER\":{\"SHOW_PULL_REQUEST\":false}}", "{\"sessionRetention\":{\"maxSessions\":5},\"screenMode\":\"inline\",\"footer\":{\"showPullRequest\":false}}")
    @InlineData("{\"DECISIONS\":{\"CONSUMERS\":{\"Custom_Id\":{\"DEADLINE-MS\":3}}},\"COMPLETION_CHECKS\":[{\"TIMEOUT_SECONDS\":5}]}", "{\"decisions\":{\"consumers\":{\"Custom_Id\":{\"deadlineMs\":3}}},\"completionChecks\":[{\"timeoutSeconds\":5}]}")
    @InlineData("{\"hooks\":{\"sessionEnd\":[{\"async\":true},{\"ASYNC\":false}]}}", "{\"hooks\":{\"sessionEnd\":[{\"async\":true},{\"async\":false}]}}")
    public async func DocumentedNamesAreReservedWithoutValidationOrDefaults(input string, canonical string) Task {
        using let dir = TestTempDirectory()
        let path = dir.ChildPath("settings.json")
        File.WriteAllText(path, input)
        let loaded = await SettingsFile(path, TimeProvider.System).ReadAsync(token)
        Assert.Empty(loaded.Problems)
        let expected = JsonElement.Parse(canonical)
        let defaults = await SettingsFile(dir.ChildPath("defaults.json"), TimeProvider.System).ReadAsync(token)
        Assert.Empty(defaults.Problems)
        let retryCodes = defaults.Get("service")!!.GetProperty("agent").GetProperty("retryPolicy").GetProperty("errorCodesToRetry")
        Assert.Empty(retryCodes.EnumerateArray())
        var expectedCount = expected.GetPropertyCount()
        for entry in defaults.Values {
            if !expected.TryGetProperty(entry.Key, out _) {
                Assert.True(JsonElement.DeepEquals(entry.Value, loaded.Get(entry.Key)!!), entry.Key)
                expectedCount += 1
            }
        }
        Assert.Equal(expectedCount, loaded.Values.Count)
        for member in expected.EnumerateObject() {
            // The service case deliberately supplies a registered setting.
            if member.Name != "service" { Assert.Null(defaults.Get(member.Name)) }
            Assert.True(JsonElement.DeepEquals(member.Value, loaded.Get(member.Name)!!), member.Name)
        }
    }

    @Fact
    public async func ValidatedObjectsExposeOnlyTheLastExactMember() Task {
        using let dir = TestTempDirectory()
        let path = dir.ChildPath("settings.json")
        File.WriteAllText(path, "{\"enabledFeatureFlags\":{\"flag\":0,\"flag\":true,\"FLAG\":false}," +
            "\"telemetry\":{\"capture\":{\"prompts\":0,\"prompts\":true}}}")
        let loaded = await SettingsFile(path, TimeProvider.System).ReadAsync(token)
        Assert.Empty(loaded.Problems)
        let flags = loaded.Get("enabledFeatureFlags")!!
        Assert.Equal(2, flags.GetPropertyCount())
        for flag in flags.EnumerateObject() {
            Assert.Equal(flag.Name == "flag", flag.Value.GetBoolean())
        }
        let capture = loaded.Get("telemetry")!!.GetProperty("capture")
        for prompt in capture.EnumerateObject().Where(member -> member.Name == "prompts") {
            Assert.True(prompt.Value.GetBoolean())
        }
        Assert.Equal(1, capture.EnumerateObject().Count(member -> member.Name == "prompts"))
    }

    @Theory
    @InlineData("{\"ENABLED_FEATURE_FLAGS\":{\"flag\":true,\"__proto__\":{},\"constructor\":0,\"prototype\":[]}}", false, true)
    @InlineData("{\"enabledFeatureFlags\":{\"flag\":0,\"flag\":true,\"constructor\":false}}", true, true)
    @InlineData("{\"enabledFeatureFlags\":{\"constructor\":{},\"flag\":0}}", false, false)
    @InlineData("{\"constructor\":{\"flag\":0},\"telemetry\":{\"capture\":{\"prototype\":0,\"prompts\":true}}}", true, true)
    public async func SchemaMatchesUserAndPostStripRepositoryInput(input string, userAccepted bool, repoAccepted bool) Task {
        using let dir = TestTempDirectory()
        let path = dir.ChildPath("settings.json")
        File.WriteAllText(path, input)
        let schema = ParseSchema(File.ReadAllText(Path.Combine(RepoPaths.FindRepoRoot(), "schemas", SettingsArtifacts.SchemaFile)))
        for repository in []bool{false, true} {
            let expected = if repository { repoAccepted } else { userAccepted }
            let loaded = await SettingsFile(path, TimeProvider.System, repository).ReadAsync(token)
            let prepared = SettingsArtifacts.PrepareSchemaInput(JsonElement.Parse(input), repository)
            Assert.Equal(expected, schema.Evaluate(prepared).IsValid)
            Assert.Equal(expected, !loaded.Problems.Any(p -> p.Code == ConfigurationProblemCodes.InvalidValue ||
                p.Code == ConfigurationProblemCodes.MalformedFile))
            if expected && prepared.TryGetProperty("ENABLED_FEATURE_FLAGS", out let flags) {
                Assert.True(JsonElement.DeepEquals(flags, loaded.Get("enabledFeatureFlags")!!))
            }
        }
    }

    @Theory
    @InlineData("{/*comment*/\"log_level\":\"debug\",}", true)
    @InlineData("{\"$$schema\":\"https://example.test\",\"log_level\":\"debug\",\"unknown_key\":{\"Later\":1}}", true)
    @InlineData("{\"LOG-LEVEL\":\"warning\",\"PROXYMODE\":\"ambient\",\"proxy_kerberosService-PRINCIPAL\":\"SPN\"}", true)
    @InlineData("{\"telemetry\":{\"CAPTURE\":{\"tool-output\":true,\"other\":2}}}", true)
    @InlineData("{\"ENABLED-FEATURE-FLAGS\":{\"FLAG_Name\":false},\"log_level\\n\":12}", true)
    @InlineData("{\"MEMORY\":false}", true)
    @InlineData("{\"logLevel\":\"verbose\"}", false)
    @InlineData("{\"logLevel\":{\"\\ud800\":1}}", false)
    @InlineData("{\"log-level\":0,\"logLevel\":\"info\"}", false)
    @InlineData("{\"PROXY_MODE\":\"system\"}", false)
    @InlineData("{\"ENABLED-FEATURE-FLAGS\":{\"FLAG_Name\":\"false\"}}", false)
    @InlineData("{\"telemetry\":{\"capture\":{\"tool_arguments\":0}}}", false)
    @InlineData("{\"telemetry\":{\"headersProvider\":false}}", false)
    @InlineData("{\"telemetry\":[],\"$$schema\":false}", false)
    @InlineData("{\"memory\":\"false\"}", false)
    public async func CommittedSchemaAndLoaderAgreeOnShapes(input string, accepted bool) Task {
        using let dir = TestTempDirectory()
        let path = dir.ChildPath("settings.json")
        File.WriteAllText(path, input)
        let loaded = await SettingsFile(path, TimeProvider.System).ReadAsync(token)
        let committed = File.ReadAllText(Path.Combine(RepoPaths.FindRepoRoot(), "schemas", SettingsArtifacts.SchemaFile))
        Assert.Equal(accepted, ParseSchema(committed).Evaluate(
            SettingsArtifacts.PrepareSchemaInput(JsonElement.Parse(input, jsonc))).IsValid)
        Assert.Equal(accepted, !loaded.Problems.Any(p -> p.Code == ConfigurationProblemCodes.InvalidValue ||
            p.Code == ConfigurationProblemCodes.MalformedFile))
    }

    @Theory
    @InlineData("[418,[599,500]]", false)
    @InlineData("[[512,511]]", false)
    @InlineData("[[101,100]]", false)
    @InlineData("[418,[100,599],[511,512],[100,101],[599]]", true)
    @InlineData("[[599,599],[5e2,500.0]]", true)
    public func CommittedSchemaAndLoaderAgreeOnRetryRangeOrder(statuses string, accepted bool) {
        let input = JsonElement.Parse("{\"service\":{\"agent\":{\"retryPolicy\":{\"errorCodesToRetry\":$statuses}}}}")
        let committed = File.ReadAllText(Path.Combine(RepoPaths.FindRepoRoot(), "schemas", SettingsArtifacts.SchemaFile))
        Assert.Equal(accepted, ParseSchema(committed).Evaluate(input).IsValid)

        let loaded = SettingsProjection("", SettingsRegistry.Product, ConfigurationSource.User, includeDefaults: true).ReadObject(input)
        let retry = loaded.Get("service")!!.GetProperty("agent").GetProperty("retryPolicy").GetProperty("errorCodesToRetry")
        if accepted {
            Assert.Empty(loaded.Problems)
            Assert.True(JsonElement.DeepEquals(JsonElement.Parse(statuses), retry))
        } else {
            let problem = Assert.Single(loaded.Problems)
            Assert.Equal(ConfigurationProblemCodes.InvalidValue, problem.Code)
            Assert.Equal("service.agent.retryPolicy.errorCodesToRetry", problem.Key)
            Assert.Empty(retry.EnumerateArray())
        }
    }

    @Theory
    @InlineData("\"PATH\":\"<absolute>\"", 0, nil, true)
    @InlineData("\"path\":\"<absolute>\",\"args\":[\"x\"],\"REFRESH_INTERVAL_MS\":1200", 60000, "[\"x\"]", true)
    @InlineData("\"path\":\"<absolute>\",\"refreshIntervalMs\":99999999", 86400000, nil, true)
    @InlineData("\"path\":\"<absolute>\",\"refreshIntervalMs\":900000.0", 900000, nil, true)
    @InlineData("\"path\":\"relative\",\"PATH\":\"<absolute>\"", 0, nil, false)
    @InlineData("\"args\":[]", -1, nil, false)
    @InlineData("\"path\":\"relative/headers\"", -1, nil, false)
    @InlineData("\"path\":\"<absolute>\",\"args\":[\"valid\",42]", -1, nil, false)
    @InlineData("\"path\":\"<absolute>\",\"refreshIntervalMs\":1.5", -1, nil, false)
    @InlineData("\"path\":\"<absolute>\",\"unexpected\":true", -1, nil, false)
    public func HeadersProviderIsValidatedAsAWhole(fields string, expectedInterval int32, expectedArgs string?, accepted bool) {
        let path = Path.GetFullPath("headers-provider")
        let encoded = JsonEncodedText.Encode(path).ToString()
        let members = fields.Replace("<absolute>", encoded, StringComparison.Ordinal)
        let input = JsonElement.Parse("{\"TELEMETRY\":{\"HEADERS-PROVIDER\":{$members}}}")
        let schema = ParseSchema(File.ReadAllText(Path.Combine(RepoPaths.FindRepoRoot(), "schemas", SettingsArtifacts.SchemaFile)))
        Assert.Equal(accepted, schema.Evaluate(SettingsArtifacts.PrepareSchemaInput(input)).IsValid)
        for defaults in []bool{false, true} {
            let projection = SettingsProjection("", SettingsRegistry.Product, ConfigurationSource.User, includeDefaults: defaults)
            let absent = projection.Read(nil).Get("telemetry")
            Assert.False(absent?.TryGetProperty("headersProvider", out _) == true)
            let loaded = projection.ReadObject(input)
            let telemetry = loaded.Get("telemetry")!!
            let present = telemetry.TryGetProperty("headersProvider", out let provider)
            Assert.Equal(expectedInterval >= 0, present)
            if accepted { Assert.Empty(loaded.Problems) }
            else {
                let problem = Assert.Single(loaded.Problems)
                Assert.Equal(ConfigurationProblemCodes.InvalidValue, problem.Code)
                Assert.Equal("telemetry.headersProvider", problem.Key)
            }
            if present {
                Assert.Equal(path, provider.GetProperty("path").GetString())
                let hasInterval = provider.TryGetProperty("refreshIntervalMs", out let interval)
                Assert.Equal(defaults || expectedInterval != 0, hasInterval)
                if hasInterval { Assert.Equal(if expectedInterval == 0 { 900000 } else { expectedInterval }, interval.GetInt32()) }
                let hasArgs = provider.TryGetProperty("args", out let args)
                Assert.Equal(defaults || expectedArgs != nil, hasArgs)
                if hasArgs { Assert.True(JsonElement.DeepEquals(JsonElement.Parse(expectedArgs ?? "[]"), args)) }
            }
        }
    }

    @Theory
    @InlineData("{\"future\":{\"\\ud800\":1}}", "future", "future")
    @InlineData("{\"TELEMETRY\":{\"CAPTURE\":{\"future\":{\"\\ud800\":1}}}}", "TELEMETRY.CAPTURE.future", "telemetry.capture.future")
    public async func UserSchemaLeavesOpaquePropertyNamesUndecoded(input string, memberPath string, diagnosticKey string) Task {
        using let dir = TestTempDirectory()
        let path = dir.ChildPath("settings.json")
        File.WriteAllText(path, input)
        let loaded = await SettingsFile(path, TimeProvider.System).ReadAsync(token)
        let problem = Assert.Single(loaded.Problems)
        Assert.Equal(ConfigurationProblemCodes.UnknownKey, problem.Code)
        Assert.Equal(diagnosticKey, problem.Key)

        let prepared = SettingsArtifacts.PrepareSchemaInput(JsonElement.Parse(input))
        let schema = ParseSchema(File.ReadAllText(Path.Combine(RepoPaths.FindRepoRoot(), "schemas", SettingsArtifacts.SchemaFile)))
        Assert.True(schema.Evaluate(prepared).IsValid)
        var opaque = prepared
        for name in memberPath.Split('.') { opaque = opaque.GetProperty(name) }
        Assert.Equal("{\"\\ud800\":1}", opaque.GetRawText())
    }

    @Theory
    @InlineData("C:\\provider.exe", true)
    @InlineData("C:provider.exe", false)
    @InlineData("//server/share/provider.exe", true)
    @InlineData("//server", false)
    @InlineData("//server/", false)
    @InlineData("\\\\server\\share\\provider.exe", true)
    @InlineData("\\\\server", false)
    @InlineData("\\\\server\\", false)
    @InlineData("\\\\?\\C:\\provider.exe", true)
    @InlineData("\\\\?\\C:provider.exe", false)
    @InlineData("\\\\?\\C:/provider.exe", false)
    @InlineData("\\\\?\\Volume{guid}\\provider.exe", false)
    @InlineData("\\\\?\\UNC\\server\\share\\provider.exe", true)
    @InlineData("\\\\?\\UNC/server/share/x", false)
    @InlineData("\\\\?\\UNC\\server\\", false)
    @InlineData("\\\\?\\UNC\\\\share\\provider.exe", false)
    @InlineData("\\\\?\\UNC\\server\\\\provider.exe", false)
    @InlineData("\\\\./C:/provider.exe", true)
    @InlineData("//?/C:/provider.exe", true)
    @InlineData("\\\\.\\pipe\\provider", false)
    @InlineData("\\??\\C:\\provider.exe", true)
    @InlineData("\\??\\C:provider.exe", false)
    @InlineData("\\??\\C:/provider.exe", false)
    @InlineData("\\??\\unc\\server\\share\\provider.exe", true)
    @InlineData("\\??\\UNC\\server", false)
    @InlineData("C:\\provider\0.exe", false)
    public func WindowsHeadersProviderPathForms(path string, accepted bool) {
        Assert.Equal(accepted, SettingLeaf.IsAbsoluteWindowsPath(path))

        let encoded = JsonEncodedText.Encode(path).ToString()
        let input = JsonElement.Parse("{\"telemetry\":{\"headersProvider\":{\"path\":\"$encoded\"}}}")
        let acceptedOnUnix = path.StartsWith('/')
        let schema = ParseSchema(File.ReadAllText(Path.Combine(RepoPaths.FindRepoRoot(), "schemas", SettingsArtifacts.SchemaFile)))
        Assert.Equal(accepted || acceptedOnUnix, schema.Evaluate(input).IsValid)

        let acceptedOnHost = if OperatingSystem.IsWindows() { accepted } else { acceptedOnUnix }
        let loaded = SettingsProjection("", SettingsRegistry.Product, ConfigurationSource.User).ReadObject(input)
        Assert.Equal(acceptedOnHost, loaded.Get("telemetry")!!.TryGetProperty("headersProvider", out _))
        if acceptedOnHost { Assert.Empty(loaded.Problems) }
        else { Assert.Equal(ConfigurationProblemCodes.InvalidValue, Assert.Single(loaded.Problems).Code) }
    }

    @Theory
    @InlineData(0, 0, true)
    @InlineData(1000, 536870912, false)
    @InlineData(16777216, 16777216, true)
    public async func TestRegisteredRulesShareLoaderAndSchema(budget int32, expected int32, accepted bool) Task {
        let data = SettingsMetadata([]SettingLeaf{
            SettingLeaf("budgetBytes", SettingKind.Integer, "Test budget", JsonElement.Parse("536870912"), zeroOrAtLeast: 16777216),
            SettingLeaf("maxConcurrency", SettingKind.Integer, "Test clamp", clampMin: 1, clampMax: 128),
            SettingLeaf("feature.enabled", SettingKind.Boolean, "Test switch")
        }, []SettingGroup{SettingGroup("feature", "Test branch", booleanAlias: true)})
        using let dir = TestTempDirectory()
        let path = dir.ChildPath("settings.json")
        let input = "{\"budget_bytes\":$budget,\"MAX_CONCURRENCY\":500,\"feature\":false}"
        File.WriteAllText(path, input)
        let loaded = await SettingsFile(path, TimeProvider.System, data).ReadAsync(token)
        Assert.Equal(expected, loaded.Get("budgetBytes")!!.GetInt32())
        Assert.Equal(128, loaded.Get("maxConcurrency")!!.GetInt32())
        Assert.False(loaded.Get("feature")!!.GetProperty("enabled").GetBoolean())
        let schema = ParseSchema(Encoding.UTF8.GetString(SettingsArtifacts.GenerateSchema(data)))
        Assert.Equal(accepted, schema.Evaluate(JsonElement.Parse(input)).IsValid)
        if accepted { Assert.Empty(loaded.Problems) }
        else {
            let problem = Assert.Single(loaded.Problems)
            Assert.Equal(ConfigurationProblemCodes.InvalidValue, problem.Code)
            Assert.Equal("budgetBytes", problem.Key)
        }
    }

    @Fact
    public func SettingsArtifactsAreDeterministicAndUseCatalogAnnotations() {
        let dir = Path.Combine(RepoPaths.FindRepoRoot(), "schemas")
        let schema = SettingsArtifacts.GenerateSchema()
        let metadata = SettingsArtifacts.GenerateMetadata()
        Assert.Equal(schema, SettingsArtifacts.GenerateSchema())
        Assert.Equal(metadata, SettingsArtifacts.GenerateMetadata())
        Assert.Equal(schema, File.ReadAllBytes(Path.Combine(dir, SettingsArtifacts.SchemaFile)))
        Assert.Equal(metadata, File.ReadAllBytes(Path.Combine(dir, SettingsArtifacts.MetadataFile)))
        let root = JsonElement.Parse(schema.AsSpan())
        Assert.Equal(SettingsArtifacts.SchemaId, root.GetProperty("$$id").GetString())
        Assert.Equal(SettingsStrings.SchemaInputComment(), root.GetProperty("$$comment").GetString())
        AssertAnnotations(root, "")
        for row in JsonElement.Parse(metadata.AsSpan()).EnumerateArray() {
            let path = row.GetProperty("path").GetString()!!
            var property = root
            for name in path.Split('.') { property = property.GetProperty("properties").GetProperty(name) }
            Assert.Equal(SettingsStrings.Description(path), row.GetProperty("description").GetString())
            Assert.True(JsonElement.DeepEquals(row.GetProperty("default"), property.GetProperty("default")))
        }
    }

    private func AssertAnnotations(schema JsonElement, path string) {
        if schema.TryGetProperty("properties", out let properties) {
            for entry in properties.EnumerateObject() {
                let full = path + entry.Name
                Assert.Equal(SettingsStrings.Description(full), entry.Value.GetProperty("description").GetString())
                Assert.True(entry.Value.TryGetProperty("default", out _))
                AssertAnnotations(entry.Value, full + ".")
            }
        }
    }

    private func ParseSchema(text string) JsonSchema ->
        JsonSchema.FromText(text, BuildOptions{SchemaRegistry: SchemaRegistry()})
}
