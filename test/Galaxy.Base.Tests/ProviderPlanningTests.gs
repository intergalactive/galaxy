package Galaxy.Base.Tests

import Galaxy.Base.Configuration
import Galaxy.Base.Redaction
import Galaxy.Contracts
import Galaxy.Runtime.Core
import Galaxy.Runtime.Core.Providers
import System
import System.Collections.Generic
import System.Text
import System.Text.Json
import Xunit

public class ProviderPlanningTests {
    @Theory
    @InlineData(nil, nil, nil, "OpenAi", "chat", "/chat/completions", nil)
    @InlineData("openai", "completions", "http", "OpenAi", "chat", "/chat/completions", nil)
    @InlineData("openai", "responses", "http", "OpenAi", "responses", "/responses", nil)
    @InlineData("openai", "responses", "websockets", "OpenAi", "websocket_responses", "/responses", nil)
    @InlineData("openai", "responses", "websockets", "OpenAi", "responses", "/responses", "gpt-5-mini")
    @InlineData("openai", "responses", "websockets", "OpenAi", "websocket_responses", "/responses", "gpt-6.1-sol")
    @InlineData("azure", nil, "http", "AzureOpenAi", "chat", "/chat/completions", nil)
    @InlineData("azure", "responses", "http", "AzureOpenAi", "responses", "/responses", nil)
    @InlineData("anthropic", nil, "http", "Anthropic", "anthropic", "/v1/messages", nil)
    @InlineData("anthropic", "responses", nil, "Anthropic", "anthropic", "/v1/messages", nil)
    @InlineData("anthropic-bedrock", "completions", "http", "AnthropicBedrock", "anthropic", "/v1/messages", nil)
    @InlineData("anthropic-vertex", "responses", "http", "AnthropicVertex", "anthropic", "/publishers/anthropic/models/{model}:streamRawPredict", nil)
    @InlineData("google", nil, "http", "Google", "interactions", "/interactions", nil)
    @InlineData("google-vertex", "responses", "http", "GoogleVertex", "interactions", "/interactions", nil)
    @InlineData("openrouter", nil, "http", "OpenRouter", "chat", "/chat/completions", nil)
    @InlineData("openrouter", "responses", "http", "OpenRouter", "responses", "/responses", nil)
    @InlineData("openrouter", "messages", "http", "OpenRouter", "anthropic", "/messages", nil)
    @InlineData("local_model", "responses", "http", "LocalModel", "chat", "/chat/completions", nil)
    @InlineData("claude-agent", nil, nil, "ClaudeAgent", nil, nil, nil)
    @InlineData("github-copilot", nil, nil, "GitHubCopilot", nil, nil, nil)
    public func BindingSelectsClientAndEndpoint(type string?, wire string?, transport string?, kind string,
                                               client string?, path string?, modelSlot string?) {
        let binding = ProviderPlanning.Bind(type, wire, transport, _ -> {})
        let capabilities = if let id = modelSlot {
            let policy = ModelPolicyCatalog.BuiltIn.Build(id)
            ModelClientCapabilities.Derive(id, ConfigurationSlot(ConfigurationSlotKind.ModelEntry, id), nil, policy, policy)
        } else { nil }
        let route = ProviderPlanning.Route(binding, capabilities)
        Assert.Equal(kind, binding.Kind.ToString())
        Assert.Equal(client, route.ClientKind)
        Assert.Equal(path, route.EndpointPath)
        Assert.Equal(client is ("responses" or "websocket_responses"), binding.UsesResponsesApi)
    }

    @Theory
    @InlineData("anthropic", nil, nil, true)
    @InlineData("openai", "completions", nil, false)
    @InlineData("openai", "responses", "http", false)
    @InlineData("openai", "responses", "websockets", false)
    @InlineData("google", nil, nil, false)
    @InlineData("claude-agent", nil, nil, false)
    public func PdfIsNativeOnlyOnAnthropic(type string, wire string?, transport string?, native bool) {
        let route = ProviderPlanning.Route(ProviderPlanning.Bind(type, wire, transport, _ -> {}))
        Assert.Equal(if native { DocumentDelivery.Native } else { DocumentDelivery.Inline },
            route.NativeDocumentDelivery("application/pdf"))
        Assert.Equal(DocumentDelivery.Inline, route.NativeDocumentDelivery("text/plain"))
        if native { Assert.Equal("application/pdf", Assert.Single(route.ToolResultDocumentTypes)) }
        else { Assert.Empty(route.ToolResultDocumentTypes) }
    }

    @Theory
    @InlineData("anthropic", "messages", nil, "messages")
    @InlineData("anthropic-bedrock", "responses", nil, "messages")
    @InlineData("anthropic-vertex", "responses", nil, "messages")
    @InlineData("google", "messages", nil, "completions")
    @InlineData("google-vertex", "responses", nil, "completions")
    @InlineData("github-copilot", "responses", "websockets", "completions")
    @InlineData("local_model", "responses", nil, "completions")
    public func IgnoredFieldsWarnAndDoNotAffectTheBinding(type string, wire string, transport string?, effectiveWire string) {
        let warnings = List[string]()
        let binding = ProviderPlanning.Bind(type, wire, transport, warnings.Add)
        Assert.Equal(effectiveWire, binding.WireApi)
        Assert.Equal("http", binding.Transport)
        Assert.Equal(if transport == nil { 1 } else { 2 }, warnings.Count)
        Assert.Contains("Provider type \"$type\" ignores wireApi.", warnings)
        if transport != nil { Assert.Contains("Provider type \"$type\" ignores transport.", warnings) }
    }

    @Theory
    @InlineData("openai")
    @InlineData("azure")
    @InlineData("local_model")
    public func ExplicitMessagesIsReservedForOpenRouter(type string) {
        let error = Assert.Throws[ProviderHttpConfigurationException](() -> {
            let _ = ProviderPlanning.Bind(type, "messages", nil, _ -> {})
        })
        Assert.Contains("messages is only supported on openrouter", error.Message)
    }

    @Theory
    @InlineData("public", "public", "deployment", "deployment")
    @InlineData("deployment", "public", "deployment", "deployment")
    @InlineData("custom", "public", "deployment", "custom")
    @InlineData("Public", "public", "deployment", "Public")
    @InlineData("public", "public", nil, "public")
    @InlineData("custom", nil, "deployment", "custom")
    public func WireOverrideAppliesOnlyToTheBoundModel(session string, provider string?, wire string?, expected string) {
        Assert.Equal(expected, ProviderPlanning.WireModel(session, provider, wire))
    }

    @Theory
    @InlineData("fixture", 42.0, 42.0, "{\"model\":\"fixture\",\"max_tokens\":42}")
    @InlineData("fixture", 0.0, 0.0, "{\"model\":\"fixture\"}")
    @InlineData("fixture", float64.PositiveInfinity, nil, "{\"model\":\"fixture\"}")
    @InlineData("claude-opus-5.5", nil, 48000.0, "{\"model\":\"claude-opus-5.5\",\"max_tokens\":48000}")
    @InlineData("claude-opus-5.5", 42.0, 42.0, "{\"model\":\"claude-opus-5.5\",\"max_tokens\":42}")
    public func SerializesPlannedOutputTokenLimit(id string, limit float64?, expectedLimit float64?, expected string) {
        using let config = ProviderConfiguration.Validate(ProviderConfig{BaseUrl: "https://provider.invalid"}, RedactionFilter(TimeProvider.System), _ -> {})
        using let fetch = EngineFetch(LaunchConfiguration(), TimeProvider.System, _ -> nil, _ -> {})
        let key = ProviderKey("provider", config.Binding.Kind)
        using let providers = ProviderRegistry([]ProviderInstance{ProviderInstance(key.Id, config)})
        using let turn = fetch.CreateProviderTurn(providers, key, "provider/" + id, id, id, limit, CreateChat)
        let request = JsonElement.Parse("{\"model\":\"fixture\",\"max_tokens\":100}")
        Assert.Equal(expectedLimit, turn.MaxOutputTokens)
        // The completion options are covered by ChatCompletionOptionsTests; this checks only the output cap.
        let body = ProviderRequestJson.RewriteMembers(JsonElement.Parse(turn.SerializeRequest(request)),
            []KeyValuePair[string, string?]{KeyValuePair[string, string?]("reasoning_effort", nil),
                KeyValuePair[string, string?]("stream_options", nil)})
        Assert.Equal(expected, body.GetRawText())
    }

    @Fact
    public func PreservesTheConvertersWireBody() {
        using let config = ProviderConfiguration.Validate(ProviderConfig{BaseUrl: "https://provider.invalid"}, RedactionFilter(TimeProvider.System), _ -> {})
        using let fetch = EngineFetch(LaunchConfiguration(), TimeProvider.System, _ -> nil, _ -> {})
        let wire = "{ \"max_tokens\": 128, \"temperature\": 1.0 }"
        let key = ProviderKey("provider", config.Binding.Kind)
        using let providers = ProviderRegistry([]ProviderInstance{ProviderInstance(key.Id, config)})
        using let turn = fetch.CreateProviderTurn(providers, key, "provider/fixture", "fixture", "fixture", 42.0,
            _ -> TestWireConverter(wire))
        Assert.Equal("{\"max_tokens\":128,\"temperature\":1,\"stream_options\":{\"include_usage\":true},\"model\":\"fixture\"}",
            Encoding.UTF8.GetString(turn.SerializeRequest(JsonElement.Parse("{}"))))
    }

    @Theory
    @InlineData("claude-opus-5.5", 48000.0, nil)
    @InlineData("claude-opus-5-5", 48000.0, nil)
    @InlineData("claude-haiku-4.5", nil, 1024)
    public func AnthropicTurnPassesOnlyItsTypedPolicyOptions(id string, limit float64?, thinkingBudget int32?) {
        let config = ProviderConfig{Type: ProviderConfigType("anthropic"), BaseUrl: "https://provider.invalid"}
        using let binding = ProviderConfiguration.Validate(config, RedactionFilter(TimeProvider.System), _ -> {})
        using let fetch = EngineFetch(LaunchConfiguration(), TimeProvider.System, _ -> nil, _ -> {})
        let key = ProviderKey("provider", binding.Binding.Kind)
        using let providers = ProviderRegistry([]ProviderInstance{ProviderInstance(key.Id, binding)})
        using let turn = fetch.CreateProviderTurn(providers, key, "provider/" + id, id, id, nil,
            _ -> TestWireConverter("{}", limit, thinkingBudget))
        Assert.Equal("anthropic", turn.Route.ClientKind)
        Assert.Equal("{\"model\":\"$id\"}", Encoding.UTF8.GetString(turn.SerializeRequest(JsonElement.Parse("{}"))))
        let _ = turn.PrepareAttempt(JsonElement.Parse("{}"))
    }

    @Fact
    public func ClaudeModelOnOpenAiUsesChatAndCreatesFreshTurnClients() {
        let config = ProviderConfig{
            Type: ProviderConfigType("openai"), BaseUrl: "https://provider.invalid", WireApi: ProviderConfigWireApi("completions"),
            ModelId: "claude-sonnet", WireModel: "deployment",
            MaxOutputTokens: 42L
        }
        using let binding = ProviderConfiguration.Validate(config, RedactionFilter(TimeProvider.System), _ -> {})
        using let fetch = EngineFetch(LaunchConfiguration(), TimeProvider.System, _ -> nil, _ -> {})
        let key = ProviderKey("provider", binding.Binding.Kind)
        using let providers = ProviderRegistry([]ProviderInstance{ProviderInstance(key.Id, binding)})
        using let first = fetch.CreateProviderTurn(providers, key, "provider/claude-sonnet", "claude-sonnet", "claude-sonnet", nil, CreateChat)
        using let second = fetch.CreateProviderTurn(providers, key, "provider/claude-sonnet", "claude-sonnet", "claude-sonnet", nil, CreateChat)
        Assert.Equal("chat", first.Route.ClientKind)
        Assert.Equal(ModelIdentity("provider/claude-sonnet", "claude-sonnet", "deployment", key), first.Model)
        Assert.NotSame(first.Client, second.Client)
        Assert.NotSame(first.Converter, second.Converter)
    }

    @Theory
    @InlineData("openai", "responses", "no converter")
    @InlineData("google", nil, "no converter")
    @InlineData("claude-agent", nil, "no planned wire route")
    public func MissingConverterDoesNotFallBackToChat(type string, wire string?, expected string) {
        let route = ProviderPlanning.Route(ProviderPlanning.Bind(type, wire, nil, _ -> {}))
        let error = Assert.Throws[ProviderHttpConfigurationException](() -> route.RequireConverter(
            kind -> if kind == "chat" { TestChatConverter() } else { nil }))
        Assert.Contains(expected, error.Message)
    }

    private func CreateChat(kind string) IProviderConverter? ->
        if kind == "chat" { TestChatConverter() } else { nil }

    private sealed class TestChatConverter : IProviderConverter {
        public prop SystemMessages SystemMessageKind -> SystemMessageKind.Unspecified
        public func ToWireRequest(canonicalRequest JsonElement, options ProviderWireOptions) JsonElement -> canonicalRequest
        public func FromWireResponse(wireResponse JsonElement) CanonicalCompletion -> throw NotSupportedException()
    }

    private sealed class TestWireConverter(wire string, maxOutputTokens float64? = 42.0, thinkingBudget int32? = nil) : IProviderConverter {
        public prop SystemMessages SystemMessageKind -> SystemMessageKind.Unspecified
        public func ToWireRequest(canonicalRequest JsonElement, options ProviderWireOptions) JsonElement {
            Assert.Equal(maxOutputTokens, options.MaxOutputTokens)
            Assert.Equal(thinkingBudget, options.AnthropicThinkingBudget)
            return JsonElement.Parse(wire)
        }
        public func FromWireResponse(wireResponse JsonElement) CanonicalCompletion -> throw NotSupportedException()
    }
}
