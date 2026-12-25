package Galaxy.Base.Tests

import Galaxy.Base.Configuration
import Galaxy.Base.Redaction
import Galaxy.Base.Strings
import Galaxy.Contracts
import Galaxy.Runtime
import Galaxy.Runtime.Core
import Galaxy.Runtime.Core.Events
import Galaxy.Runtime.Core.Providers
import System
import System.Collections.Generic
import System.IO
import System.Text.Json
import System.Threading
import System.Threading.Tasks
import Xunit

public class ProviderConfigurationTests {
    private let filter RedactionFilter = RedactionFilter(TimeProvider.System)

    @Theory
    @InlineData("openai", "https://API.X.AI/v1", "grok-9", "VendorDefault", "grok", "LMHX")
    @InlineData("openai", "http://api.x.ai/v1", "grok-9", "Local", "local", "(none)")
    @InlineData("openai", "https://api.x.ai.example.test/v1", "grok-9", "Local", "local", "(none)")
    @InlineData("openai", "https://api.x.ai./v1", "grok-9", "Local", "local", "(none)")
    @InlineData("anthropic", "https://api.x.ai/v1", "grok-9", "Local", "local", "(none)")
    @InlineData("openai", "https://api.x.ai/v1", "kimi-k9", "Local", "local", "(none)")
    @InlineData("openai", "https://api.moonshot.ai/v1", "grok-9", "Local", "local", "(none)")
    @InlineData("openai", "https://api.moonshot.ai/v1", "kimi-k9", "VendorDefault", "kimi", "(none)")
    @InlineData("openai", "https://api.moonshot.cn/v1", "kimi-k9", "VendorDefault", "kimi", "(none)")
    @InlineData("openai", "https://moonshot.example.test/v1", "kimi-k9", "Local", "local", "(none)")
    @InlineData("openai", "http://api.moonshot.cn/v1", "kimi-k9", "Local", "local", "(none)")
    public func VendorFallbackRequiresTheMatchingHostedEndpoint(type string, url string, id string,
                                                                 slot string, profile string, efforts string) {
        using let config = ProviderConfiguration.Validate(
            ProviderConfig{Type: ProviderConfigType(type), BaseUrl: url}, filter, _ -> {})
        let resolved = config.ResolvePolicy(id, nil)
        Assert.Equal(slot, resolved.Slot.Kind.ToString())
        Assert.Equal(profile, resolved.Policy.Profile)
        Assert.Equal(efforts, resolved.Policy.Efforts.Code)
    }

    @Theory
    @InlineData("{\"baseUrl\":\"http://127.0.0.5:11434/v1\"}", "local_user", true)
    @InlineData("{\"baseUrl\":\"http://localhost:11434/v1\"}", "local_user", true)
    @InlineData("{\"baseUrl\":\"http://LOCALHOST.:11434/v1\"}", "local_user", true)
    @InlineData("{\"baseUrl\":\"http://[::1]:11434/v1\"}", "local_user", true)
    @InlineData("{\"baseUrl\":\"http://[::ffff:127.0.0.5]:11434/v1\"}", "local_user", true)
    @InlineData("{\"baseUrl\":\"http://[::ffff:192.0.2.1]:11434/v1\"}", "remote_user", false)
    @InlineData("{\"baseUrl\":\"https://server.example.test\",\"serverKind\":\"ollama\"}", "local_user", true)
    @InlineData("{\"baseUrl\":\"https://localhost.example.test\"}", "remote_user", false)
    @InlineData("{\"type\":\"anthropic\",\"baseUrl\":\"http://127.0.0.5\"}", "remote_user", false)
    public func ProviderOriginDistinguishesAttributionFromHostPolicy(json string, value string, local bool) {
        using let config = Read(json)
        Assert.Equal(value, config.Origin.Value)
        Assert.Equal(if local { ProviderOriginClass.Local } else { ProviderOriginClass.Remote }, config.Origin.Class)
        Assert.Equal(if local { "local" } else { "remote" }, config.Origin.ClassName)
    }

    @Fact
    public func ManagedProviderOriginDoesNotRequireAnEndpoint() {
        Assert.Equal(ProviderOrigin(ProviderOriginClass.Local, "local_managed"),
            ProviderOrigin.Classify(ProviderKind.LocalModel, nil))
    }

    @Theory
    @InlineData("github-copilot")
    @InlineData("claude-agent")
    public func UnknownTypeUsesExactCatalogText(type string) {
        let expected = InterfaceStrings.Format("SX-018", []StringSlot{StringSlot("type", type)})
        let error = Assert.Throws[ProviderHttpConfigurationException](() -> Read("{\"type\":\"$type\"}").Dispose())
        Assert.Equal("Invalid provider type: \"$type\". Must be one of: openai, azure, anthropic, google, google-vertex, openrouter, anthropic-bedrock, anthropic-vertex", error.Message)
        Assert.Equal(expected, error.Message)
    }

    @Theory
    @InlineData("{\"transport\":\"websockets\",\"wireApi\":\"completions\"}", "Provider transport \"websockets\" requires wireApi \"responses\".")
    @InlineData("{\"type\":\"anthropic\",\"transport\":\"websockets\",\"wireApi\":\"responses\"}", "Provider transport \"websockets\" requires provider type \"openai\".")
    public func WebsocketConstraintsPrecedeAvailability(json string, expected string) {
        let error = Assert.Throws[ProviderHttpConfigurationException](() -> Read(json).Dispose())
        Assert.Equal(expected, error.Message)
    }

    @Theory
    @InlineData("{\"wireApi\":\"messages\"}", "wireApi")
    @InlineData("{\"type\":\"local_model\",\"wireApi\":\"messages\"}", "wireApi")
    @InlineData("{\"wireApi\":\"responses\"}", "wireApi")
    @InlineData("{\"transport\":\"websockets\",\"wireApi\":\"responses\"}", "transport")
    @InlineData("{\"type\":\"azure\"}", "type")
    @InlineData("{\"type\":\"local_model\"}", "type")
    @InlineData("{\"hasBearerTokenProvider\":true,\"bearerToken\":\"static-canary\"}", "hasBearerTokenProvider")
    @InlineData("{\"modelProvider\":\"acme\"}", "modelProvider")
    @InlineData("{\"maxPromptTokens\":0}", "maxPromptTokens")
    @InlineData("{\"maxContextWindowTokens\":-1}", "maxContextWindowTokens")
    @InlineData("{\"maxOutputTokens\":1.5}", "maxOutputTokens")
    @InlineData("{\"maxOutputTokens\":9223372036854775808}", "maxOutputTokens")
    @InlineData("{\"messageThreads\":true}", "messageThreads")
    @InlineData("{\"slotAffinity\":true}", "slotAffinity")
    @InlineData("{\"maxConcurrentRequests\":1}", "maxConcurrentRequests")
    @InlineData("{\"baseUrl\":\"https://provider.invalid\",\"headers\":{\"X-Test\":null}}", "headers[\"X-Test\"]: HTTP header value must not be null")
    @InlineData("{\"baseUrl\":\"https://provider.invalid\",\"headers\":{\"Connection\":\"keep-alive\"}}", "headers[\"Connection\"]: HTTP header is reserved")
    @InlineData("{\"baseUrl\":\"https://provider.invalid\",\"apiKey\":\"key\\ncanary\"}", "apiKey: Invalid HTTP header value.")
    public func InvalidOrUnavailableSettingsNameTheField(json string, field string) {
        let error = Assert.Throws[ProviderHttpConfigurationException](() -> Read(json).Dispose())
        Assert.Contains(field, error.Message)
        Assert.DoesNotContain("canary", error.Message)
    }

    @Theory
    @InlineData("{}", nil)
    @InlineData("{\"type\":\"anthropic\",\"apiKey\":\"fixture\"}", nil)
    @InlineData("{\"baseUrl\":\"http://127.0.0.1:8080/v1///\"}", "http://127.0.0.1:8080/v1")
    @InlineData("{\"baseUrl\":\"https://provider.test/\"}", "https://provider.test")
    @InlineData("{\"baseUrl\":\"http://[::1]:8080/v1/\"}", "http://[::1]:8080/v1")
    @InlineData("{\"baseUrl\":\"http://[fe80::1%2]:8080/v1/\"}", nil)
    @InlineData("{\"baseUrl\":\"https://provider.test/v1/?q=/\"}", "https://provider.test/v1?q=/")
    @InlineData("{\"baseUrl\":\"https://provider.test/v1/?q=%23\"}", "https://provider.test/v1?q=%23")
    @InlineData("{\"baseUrl\":\"https://provider.test/v1/?q=1#secret\"}", nil)
    @InlineData("{\"baseUrl\":\"https://provider.test/v1/#\"}", nil)
    @InlineData("{\"baseUrl\":\"ftp://provider.test/v1\"}", nil)
    @InlineData("{\"baseUrl\":\"https:///v1\"}", nil)
    @InlineData("{\"baseUrl\":\"/v1\"}", nil)
    @InlineData("{\"baseUrl\":\"\"}", nil)
    @InlineData("{\"baseUrl\":\"https://abc:secret@provider.test\"}", nil)
    public func NormalizesOnlyHttpBaseUrls(json string, expected string?) {
        if expected == nil {
            let error = Assert.Throws[ProviderHttpConfigurationException](() -> Read(json).Dispose())
            Assert.Contains("baseUrl", error.Message)
            Assert.DoesNotContain("secret", error.Message)
        } else {
            using let plan = Read(json)
            Assert.Equal(expected, plan.BaseUrl)
        }
    }

    @Theory
    @InlineData("{\"apiKey\":\"key-canary\"}", "Authorization", "Bearer key-canary")
    @InlineData("{\"type\":\"anthropic\",\"apiKey\":\"key-canary\"}", "x-api-key", "key-canary")
    @InlineData("{\"bearerToken\":\"token-canary\",\"apiKey\":\"key-canary\",\"apiKeyCommand\":\"ignored\"}", "Authorization", "Bearer token-canary")
    @InlineData("{\"type\":\"anthropic\",\"bearerToken\":\"token-canary\",\"apiKey\":\"key-canary\"}", "Authorization", "Bearer token-canary")
    @InlineData("{\"baseUrl\":\"http://localhost:9000/v1\"}", nil, nil)
    @InlineData("{\"apiKey\":\"\",\"bearerToken\":\" \\t \"}", nil, nil)
    @InlineData("{\"apiKey\":\" \\t \",\"bearerToken\":\"\"}", nil, nil)
    public func StaticCredentialsUseOneProviderHeader(json string, name string?, value string?) {
        using let plan = ReadAtEndpoint(json)
        let headers = plan.BuildHeaders(Uri(plan.BaseUrl), Array.Empty[FetchHeader]())
        if name == nil { Assert.Empty(headers) }
        else {
            let header = Assert.Single(headers)
            Assert.Equal(name, header.Name)
            Assert.Equal(value, header.Value)
        }
    }

    @Fact
    public func WarningsNameConfigurationFields() {
        let warnings = List[string]()
        using let anthropic = ReadAtEndpoint("{\"type\":\"anthropic\",\"wireApi\":\"responses\"," +
            "\"azure\":{\"apiVersion\":\"2025-01-01\"}}", warnings.Add)
        Assert.Equal("messages", anthropic.WireApi)
        Assert.Contains("Provider type \"anthropic\" typically requires authentication. Set apiKey, apiKeyCommand or bearerToken.", warnings)
        Assert.Contains("Provider type \"anthropic\" ignores wireApi.", warnings)
        Assert.Contains("azure.apiVersion is ignored unless type is \"azure\".", warnings)
        warnings.Clear()
        using let openai = ReadAtEndpoint("{\"modelId\":\"gpt-5.5\",\"modelProvider\":\"other\"}", warnings.Add)
        Assert.Equal("other", openai.ModelProvider)
        Assert.Equal("Model \"gpt-5.5\" works best with wireApi: \"responses\". Set wireApi to \"responses\" to enable full model capabilities.",
            Assert.Single(warnings))
        warnings.Clear()
        using let unknown = ReadAtEndpoint("{\"modelId\":\"uncatalogued-model\"}", warnings.Add)
        let warning = Assert.Single(warnings)
        Assert.Contains("128,000", warning)
        Assert.Contains("200,000", warning)
        Assert.Contains("providers help", warning)
        warnings.Clear()
        for field in []string{"maxPromptTokens", "maxContextWindowTokens", "maxOutputTokens"} {
            using let explicit = ReadAtEndpoint("{\"modelId\":\"uncatalogued-model\",\"$field\":9223372036854775807}", warnings.Add)
            Assert.Empty(warnings)
        }
        using let alias = ReadAtEndpoint("{\"modelId\":\"claude-haiku-4-5-20251001\"}", warnings.Add)
        Assert.Contains("without explicit token limits", Assert.Single(warnings))
        warnings.Clear()
        using let nearestClaude = ReadAtEndpoint("{\"modelId\":\"claude-opus-4.9\"}", warnings.Add)
        Assert.Contains("without explicit token limits", Assert.Single(warnings))
        warnings.Clear()
        using let claudeAlias = ReadAtEndpoint("{\"modelId\":\"claude-sonnet-5-5\"}", warnings.Add)
        Assert.Empty(warnings)
        using let ollama = ReadAtEndpoint("{\"modelId\":\"gpt-oss:20b\",\"serverKind\":\"ollama\"}", warnings.Add)
        Assert.Contains("without explicit token limits", Assert.Single(warnings))
    }

    @Theory
    @InlineData("openrouter", "completions", "openai/gpt-5.5:nitro", true)
    @InlineData("openrouter", "responses", "openai/gpt-5.5:nitro", false)
    @InlineData("google", "messages", "gpt-5.5", false)
    @InlineData("local_model", "responses", "gpt-5.5", false)
    public func ResponsesWarningUsesCatalogOnlyForAnHonoredCompletionsBinding(type string, wire string,
                                                                              model string, expected bool) {
        let warnings = List[string]()
        let error = Assert.Throws[ProviderHttpConfigurationException](() ->
            Read("{\"type\":\"$type\",\"wireApi\":\"$wire\",\"modelId\":\"$model\"}", warnings.Add).Dispose())
        Assert.Contains("field \"type\"", error.Message)
        let message = InterfaceStrings.Format("SX-018", 4, []StringSlot{StringSlot("model", model)})
        Assert.Equal(expected, warnings.Contains(message))
        if type is "google" or "local_model" { Assert.Contains("Provider type \"$type\" ignores wireApi.", warnings) }
    }

    @Fact
    public func ApiKeyCannotBeOverriddenCaseInsensitivelyAndStaysOnOrigin() {
        let warnings = List[string]()
        using let plan = ReadAtEndpoint("{\"apiKey\":\"key-canary\",\"headers\":{\"authorization\":\"configured\",\"X-Extra\":\"config\"}}", warnings.Add)
        Assert.Contains("runtime-owned header \"Authorization\"", Assert.Single(warnings))
        warnings.Clear()
        let headers = plan.BuildHeaders(Uri(plan.BaseUrl),
            []FetchHeader{FetchHeader("AUTHORIZATION", "per-request"), FetchHeader("x-extra", "request")})
        Assert.Equal("Provider request header \"Authorization\" conflicts with a runtime-owned header and was dropped.",
            Assert.Single(warnings))
        Assert.Equal(2, headers.Length)
        Assert.Contains(headers, item -> item.Name == "Authorization" && item.Value == "Bearer key-canary")
        Assert.Contains(headers, item -> item.Name == "x-extra" && item.Value == "request")
        let _ = Assert.Throws[ProviderHttpConfigurationException](() -> {
            let _ = plan.BuildHeaders(Uri("https://elsewhere.test/"), Array.Empty[FetchHeader]())
        })
    }

    @Fact
    public async func SessionCredentialsStayOutOfLogsEventsAndSettings() Task {
        let process = ProcessScope(FeatureRegistrationCatalog.CreateRegistry())
        let logger = process.Logging
        using let stderr = StringWriter()
        Assert.True(logger.TryRegisterStderr(stderr))
        Assert.True(logger.TryRegisterHostSink())
        await using let engine = process.OpenEngine(LaunchConfiguration(), captureHostLogs: true)
        let canary = "provider-key-redaction-canary"
        let token = "provider-token-redaction-canary"
        let headerSecrets = []string{"configured-bearer-canary", "configured-x-api-key-canary",
            "configured-api-key-canary", "configured-google-key-canary", "configured-aws-token-canary"}
        let headers = Dictionary[string, string]()
        headers.Add("aUtHoRiZaTiOn", "Bearer " + headerSecrets[0])
        headers.Add("Authorization", " ")
        headers.Add("X-Api-Key", headerSecrets[1])
        headers.Add("API-Key", headerSecrets[2])
        headers.Add("X-Goog-Api-Key", headerSecrets[3])
        headers.Add("X-Amz-Security-Token", headerSecrets[4])
        let configuredProvider = JsonSerializer.Serialize(ProviderConfig{
            BaseUrl: "https://provider.invalid", ApiKey: canary, BearerToken: token, ModelId: canary, Headers: headers
        }, RpcJsonContext.Default.ProviderConfig)
        let options = JsonElement.Parse("{\"model\":\"canary-model\",\"provider\":$configuredProvider}")
        // OpenSession offers the provider warnings before returning, while startup can contend for the session gate.
        await using let session = engine.OpenSession(CancellationToken.None, settingsOptions: options,
            sessionOptions: options, suppressStart: true)
        let provider = session.Providers.Resolve(ProviderKey("openai", ProviderKind.OpenAi)).Configuration
        let header = Assert.Single(provider.BuildHeaders(Uri(provider.BaseUrl), Array.Empty[FetchHeader]()),
            field -> field.Name == "Authorization")
        Assert.Equal("Authorization: <redacted>", header.ToString())
        Assert.DoesNotContain(canary, FetchHeader("x-api-key", canary).ToString())
        Assert.True(engine.HostEvents.LogRecords!!.TryRead(out let warning))
        Assert.DoesNotContain(canary, warning.Payload.GetRawText())
        Assert.Contains("Unknown model", warning.Payload.GetProperty("message").GetString())
        Assert.True(engine.HostEvents.LogRecords!!.TryRead(out let conflict))
        Assert.Contains("conflict with runtime-owned header \"Authorization\"", conflict.Payload.GetProperty("message").GetString())
        let id = JsonEncodedText.Encode(session.PublicId).ToString()
        let configuredSecrets = string.Join(" ", headerSecrets)
        let allSecrets = "$canary $token $configuredSecrets"
        using let events = SessionEventCore(session.Route!!.Key, session.StateLock, engine.Clock, () -> true,
            redaction: process.Redaction)
        let data = JsonElement.Parse("{\"errorType\":\"model_output\",\"message\":\"echo: $allSecrets\"}")
        let emitted = await events.EmitAsync(session.PublicId, EventEmission("session.error", data), CancellationToken.None)
        let durable = Assert.Single(events.Tail(10))
        Assert.Equal("echo: ****** ****** ****** ****** ****** ****** ******", durable.Snapshot().Data.GetProperty("message").GetString())
        let eventData = emitted.Snapshot().Data.GetRawText()
        let settings = JsonSerializer.Serialize(session.Settings.Values)
        Assert.Equal("canary-model", session.Settings.Get("model")!!.GetString())
        Assert.DoesNotContain("\"provider\":", settings, StringComparison.Ordinal)
        for secret in []string{canary, token} {
            Assert.DoesNotContain(secret, eventData)
            Assert.DoesNotContain(secret, settings)
        }
        logger.Write(RuntimeLogLevel.Warn, "provider", "echo: $canary $token $configuredSecrets",
            JsonElement.Parse("{\"session_id\":\"$id\",\"detail\":\"$configuredSecrets\"}"), engine)
        Assert.True(engine.HostEvents.LogRecords!!.TryRead(out let record))
        let payload = record.Payload.GetRawText()
        Assert.DoesNotContain(canary, payload)
        Assert.DoesNotContain(token, payload)
        Assert.Contains("echo: ****** ****** ****** ****** ****** ****** ******", payload)
        logger.Write(RuntimeLogLevel.Info, "provider", "ordinary log text keeps its spaces")
        await logger.StopStderrAsync().WaitAsync(TimeSpan.FromSeconds(15))
        let stderrText = stderr.ToString()
        Assert.Contains("ordinary log text keeps its spaces", stderrText)
        Assert.DoesNotContain(canary, stderrText)
        Assert.DoesNotContain(token, stderrText)
        for secret in headerSecrets {
            Assert.DoesNotContain(secret, payload)
            Assert.DoesNotContain(secret, stderrText)
            Assert.DoesNotContain(secret, eventData)
            Assert.DoesNotContain(secret, settings)
        }
        Assert.Contains("echo: ****** ****** ****** ****** ****** ****** ******", stderrText)
    }

    private func ReadAtEndpoint(json string, warn Action[string]? = nil) ProviderConfiguration {
        let config = ProviderConfiguration.Decode(JsonElement.Parse(json))
        config.BaseUrl ??= "https://provider.invalid"
        return ProviderConfiguration.Validate(config, filter, warn ?? ((_ string) -> {}))
    }

    private func Read(json string, warn Action[string]? = nil) ProviderConfiguration {
        let report Action[string] = warn ?? ((message string) -> {})
        return ProviderConfiguration.Read(JsonElement.Parse(json), filter, report)
    }
}
