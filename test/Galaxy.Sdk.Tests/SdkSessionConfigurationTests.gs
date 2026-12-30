package Galaxy.Sdk.Tests

import Galaxy.Contracts
import Galaxy.Sdk
import System
import System.Collections.Generic
import System.Text.Json
import System.Text.Json.Nodes
import Microsoft.Extensions.AI
import Xunit

public class SdkSessionConfigurationTests {
    @Fact
    public func RoundTripsCallerConfigurationThroughGeneratedDtos() {
        let tool = AIFunctionFactory.CreateDeclaration("inspect", "Test tool", JsonElement.Parse("{\"type\":\"object\"}"))
        let onEvent Action[SessionEvent] = _ -> { }
        let config = SessionConfig{
            Model: "selected", SessionId: "caller-id", WorkingDirectory: "/workspace",
            Tools: []AIFunctionDeclaration{tool}, AvailableTools: []string{"custom:*"},
            ExcludedTools: []string{"custom:other"}, Streaming: false, IncludeSubAgentStreamingEvents: false,
            SystemMessage: SystemMessageConfig{Mode: SystemMessageMode.Append, Content: "Extra"},
            Provider: Galaxy.Sdk.ProviderConfig{
                Type: "azure", WireApi: "completions", BaseUrl: "https://example.test/api",
                ApiKey: "test-key", ApiKeyCommand: "/credentials/read-key", BearerToken: "test-token",
                Headers: Dictionary[string, string]{["X-Test"] = "header"},
                ModelId: "behavior", WireModel: "deployment", MaxPromptTokens: 1000,
                MaxContextWindowTokens: int64.MaxValue, MaxOutputTokens: 200,
                Azure: AzureProviderConfig{ApiVersion: "test-version"}
            },
            OnEvent: onEvent
        }
        let snapshot = SdkSessionConfiguration(config)
        let wire = Serialize(snapshot.CreateParameters())
        let decoded = JsonSerializer.Deserialize(wire, RpcJsonContext.Default.SessionCreateParams)!!
        Assert.Equal(wire.GetRawText(), Serialize(decoded).GetRawText())
        Assert.Equal("caller-id", decoded.SessionId.Value)
        Assert.Equal("selected", decoded.Model)
        Assert.Equal("/workspace", wire.GetProperty("workingDirectory").GetString())
        Assert.Equal("inspect", Assert.Single(decoded.Tools!!).GetProperty("name").GetString())
        Assert.Equal("custom:*", Assert.Single(decoded.AvailableTools!!))
        Assert.Equal("custom:other", Assert.Single(decoded.ExcludedTools!!))
        Assert.Equal(false, decoded.Streaming)
        Assert.Equal(false, decoded.IncludeSubAgentStreamingEvents)
        Assert.Equal("append", decoded.SystemMessage!!.Mode!!.Value)
        Assert.Equal("Extra", decoded.SystemMessage!!.Content.GetString())
        Assert.Equal("direct", decoded.EnvValueMode)
        Assert.Same(onEvent, snapshot.OnEvent)
        Assert.False(wire.TryGetProperty("onEvent", out _))
        Assert.False(wire.TryGetProperty("hasOnEvent", out _))
        let provider = JsonSerializer.Deserialize(decoded.Provider, RpcJsonContext.Default.ProviderConfig)!!
        Assert.Equal("azure", provider.Type!!.Value)
        Assert.Equal("completions", provider.WireApi!!.Value)
        Assert.Equal("https://example.test/api", provider.BaseUrl)
        Assert.Equal("test-key", provider.ApiKey)
        Assert.Equal("/credentials/read-key", provider.ApiKeyCommand)
        Assert.Equal("test-token", provider.BearerToken)
        Assert.Equal("header", provider.Headers!!["X-Test"])
        Assert.Equal("behavior", provider.ModelId)
        Assert.Equal("deployment", provider.WireModel)
        Assert.Equal(1000L, provider.MaxPromptTokens)
        Assert.Equal(int64.MaxValue, provider.MaxContextWindowTokens)
        Assert.Equal(200L, provider.MaxOutputTokens)
        Assert.Equal("test-version", provider.Azure!!.ApiVersion)
    }

    @Fact
    public func OnlyExplicitOptionsAndProtocolDefaultsAreSent() {
        let config = SessionConfig{AvailableTools: []string{}}
        Assert.True(config.IncludeSubAgentStreamingEvents)
        Assert.Equal("{\"availableTools\":[],\"includeSubAgentStreamingEvents\":true,\"envValueMode\":\"direct\"}",
            Serialize(SdkSessionConfiguration(config).CreateParameters()).GetRawText())

        config.SessionId = nil
        config.SystemMessage = SystemMessageConfig{Content: "append by default"}
        let wire = Serialize(SdkSessionConfiguration(config).CreateParameters())
        Assert.Equal(JsonValueKind.Null, wire.GetProperty("sessionId").ValueKind)
        Assert.Equal("{\"content\":\"append by default\"}", wire.GetProperty("systemMessage").GetRawText())
        Assert.Throws[ArgumentException](() -> { let _ = SdkSessionConfiguration(SessionConfig()) })
    }

    @Fact
    public func ReplaceRequiresContentButAcceptsAnExplicitEmptyString() {
        let message = SystemMessageConfig{Mode: SystemMessageMode.Replace}
        let config = SessionConfig{AvailableTools: []string{}, SystemMessage: message}
        Assert.Equal("Content", Assert.Throws[ArgumentException](() -> {
            let _ = SdkSessionConfiguration(config)
        }).ParamName)
        message.Content = ""
        let wire = Serialize(SdkSessionConfiguration(config).CreateParameters())
        Assert.Equal("{\"mode\":\"replace\",\"content\":\"\"}", wire.GetProperty("systemMessage").GetRawText())
    }

    @Fact
    public func RoundTripsSystemMessageBlocksWithoutFlatteningMetadata() {
        let blocks = "[{\"content\":\"stable\",\"isStatic\":true,\"cacheBreakpoint\":true}," +
            "{\"content\":\"dynamic\",\"isStatic\":false}]"
        using let source = JsonDocument.Parse(blocks)
        let message = SystemMessageConfig{
            Mode: SystemMessageMode.Replace,
            ContentBlocks: []JsonElement{source.RootElement[0], source.RootElement[1]}
        }
        let config = SessionConfig{AvailableTools: []string{}, SystemMessage: message}
        let snapshot = SdkSessionConfiguration(config)
        let wire = Serialize(snapshot.CreateParameters())
        let decoded = JsonSerializer.Deserialize(wire, RpcJsonContext.Default.SessionCreateParams)!!
        Assert.Equal("replace", decoded.SystemMessage!!.Mode!!.Value)
        Assert.Equal(blocks, decoded.SystemMessage!!.Content.GetRawText())
        Assert.Equal(wire.GetRawText(), Serialize(decoded).GetRawText())
        Assert.Equal(blocks, snapshot.ResupplyParameters().SystemMessage!!.Content.GetRawText())

        message.Content = "ambiguous"
        Assert.Throws[ArgumentException](() -> { let _ = SdkSessionConfiguration(config) })
    }

    @Fact
    public func WireSpellingGoldenDoesNotPromoteNestedNamesToCreateFields() {
        let cwd = JsonObject()
        let largeOutput = JsonObject()
        let resume = JsonObject()
        SdkSessionWire.WriteMcpOrHookCwd(cwd, "/workspace")
        SdkSessionWire.WriteLargeOutputDirectory(largeOutput, "/outputs")
        SdkSessionWire.WriteResumeEventSuppression(resume, false)
        SdkSessionWire.WriteExperimentalMode(resume, true)
        SdkSessionWire.WriteCallbackFlags(resume, skillProvider: true, memoryStore: true)
        let provider = JsonObject()
        SdkSessionWire.WriteCallbackFlags(provider, bearerTokenProvider: true)
        Assert.Equal("{\"cwd\":\"/workspace\"}", cwd.ToJsonString())
        Assert.Equal("{\"outputDir\":\"/outputs\"}", largeOutput.ToJsonString())
        Assert.Equal("{\"disableResume\":false,\"isExperimentalMode\":true,\"hasSkillProvider\":true,\"hasMemoryStore\":true}",
            resume.ToJsonString())
        Assert.Equal("{\"hasBearerTokenProvider\":true}", provider.ToJsonString())
        let omitted = JsonObject()
        SdkSessionWire.WriteMcpOrHookCwd(omitted, nil)
        SdkSessionWire.WriteLargeOutputDirectory(omitted, nil)
        SdkSessionWire.WriteResumeEventSuppression(omitted, nil)
        SdkSessionWire.WriteExperimentalMode(omitted, nil)
        SdkSessionWire.WriteCallbackFlags(omitted)
        Assert.Equal("{}", omitted.ToJsonString())
        Assert.False(SdkSessionWire.UseServerSendAndWait([]string{"core", "session.sendAndWait"}))
        Assert.True(SdkSessionWire.UseServerSendAndWait([]string{"core", "sendAndWait"}))
    }

    @Fact
    public func RetainsOnlySuppliedResupplyFieldsAndIsolatedCopies() {
        let tools = []AIFunctionDeclaration{AIFunctionFactory.CreateDeclaration("one", nil, JsonElement.Parse("{}"))}
        let allowed = []string{"custom:*"}
        let excluded = []string{"custom:deprecated"}
        let headers = Dictionary[string, string]{["X-Test"] = "original"}
        let message = SystemMessageConfig{Content: "original"}
        let onEvent Action[SessionEvent] = _ -> { }
        let config = SessionConfig{
            SessionId: "id", Model: "model", WorkingDirectory: "/original",
            Tools: tools, AvailableTools: allowed, ExcludedTools: excluded,
            Streaming: false, IncludeSubAgentStreamingEvents: true, OnEvent: onEvent,
            SystemMessage: message, Provider: Galaxy.Sdk.ProviderConfig{BaseUrl: "https://example.test", Headers: headers}
        }
        let captured = SdkSessionConfiguration(config)
        tools[0] = AIFunctionFactory.CreateDeclaration("two", nil, JsonElement.Parse("{}"))
        allowed[0] = "builtin:*"
        excluded[0] = "custom:one"
        headers["X-Test"] = "changed"
        message.Content = "changed"
        config.Model = "changed"
        config.OnEvent = nil
        let fetched = captured.CreateParameters()
        fetched.AvailableTools!!.Clear()
        let retained = Serialize(captured.ResupplyParameters())
        Assert.Equal("{\"availableTools\":[\"custom:*\"],\"excludedTools\":[\"custom:deprecated\"],\"tools\":[{\"name\":\"one\",\"description\":\"\",\"parameters\":{},\"hasHandler\":false}],\"model\":\"model\"," +
            "\"provider\":{\"baseUrl\":\"https://example.test\",\"headers\":{\"X-Test\":\"original\"}}," +
            "\"systemMessage\":{\"content\":\"original\"},\"streaming\":false,\"includeSubAgentStreamingEvents\":true}", retained.GetRawText())
        Assert.Same(onEvent, captured.OnEvent)
        Assert.Equal("{\"availableTools\":[]}",
            Serialize(SdkSessionConfiguration(SessionConfig{AvailableTools: []string{}, Model: "durable"}).ResupplyParameters()).GetRawText())
    }

    @Theory
    @InlineData(nil)
    @InlineData("")
    @InlineData(" \t")
    public func WholeSessionProviderRequiresAnExplicitNonBlankModel(model string?) {
        let config = SessionConfig{
            AvailableTools: []string{}, Model: model,
            Provider: Galaxy.Sdk.ProviderConfig{BaseUrl: "https://example.test", ModelId: "behavior-model"}
        }
        let failure = Assert.Throws[ArgumentException](() -> { let _ = SdkSessionConfiguration(config) })
        Assert.Equal("model", failure.ParamName)
    }

    @Theory
    @InlineData("local_model", "completions", "https://example.test", "Type")
    @InlineData("openai", "messages", "https://example.test", "WireApi")
    @InlineData("openai", "responses", "https://example.test", "WireApi")
    @InlineData("anthropic", "messages", "https://example.test/#fragment", "BaseUrl")
    @InlineData("openai", "completions", "https://user:password@example.test", "BaseUrl")
    public func ProviderRejectsInvalidCoreSettings(type string, api string, url string, field string) {
        let provider = Galaxy.Sdk.ProviderConfig{Type: type, WireApi: api, BaseUrl: url}
        Assert.Equal(field, Assert.Throws[ArgumentException](() -> { let _ = provider.ToWire() }).ParamName)
    }

    @Fact
    public func ProviderValidatesCommandLimitsAndHeadersWithoutEchoingTheirContents() {
        let provider = Galaxy.Sdk.ProviderConfig{Type: "openrouter", WireApi: "messages", ApiKeyCommand: "relative"}
        Assert.Equal("ApiKeyCommand", Assert.Throws[ArgumentException](() -> { let _ = provider.ToWire() }).ParamName)
        provider.ApiKeyCommand = nil
        provider.MaxOutputTokens = 0
        Assert.Equal("MaxOutputTokens", Assert.Throws[ArgumentOutOfRangeException](() -> { let _ = provider.ToWire() }).ParamName)
        provider.MaxOutputTokens = nil
        provider.Headers = Dictionary[string, string]{["X-Test"] = "canary\r\nX-Other: test"}
        let failure = Assert.Throws[ArgumentException](() -> { let _ = provider.ToWire() })
        Assert.Equal("Headers", failure.ParamName)
        Assert.DoesNotContain("canary", failure.Message)
    }

    @Fact
    public func GeneratedCreateResultPreservesOptionalMetadataAndOpaquePermissionResult() {
        let json = "{\"sessionId\":\"id\",\"sessionDirectory\":\"/state/id\",\"capabilities\":{\"ui\":{\"elicitation\":true}}," +
            "\"permissionModeResult\":{\"unknown\":{\"value\":1}},\"modelState\":{\"modelId\":\"m\"}," +
            "\"sessionConfiguration\":{\"availableTools\":[]}}"
        let result = JsonSerializer.Deserialize(json, RpcJsonContext.Default.SessionCreateResult)!!
        Assert.Equal(json, JsonSerializer.Serialize(result, RpcJsonContext.Default.SessionCreateResult))
        let minimal = "{\"sessionId\":\"id\",\"sessionConfiguration\":{}}"
        let withoutOptional = JsonSerializer.Deserialize(minimal, RpcJsonContext.Default.SessionCreateResult)!!
        Assert.Equal(minimal, JsonSerializer.Serialize(withoutOptional, RpcJsonContext.Default.SessionCreateResult))
    }

    shared {
        private func Serialize(wire SessionCreateParams) JsonElement ->
            JsonSerializer.SerializeToElement(wire, RpcJsonContext.Default.SessionCreateParams)
    }
}
