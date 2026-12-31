package Galaxy.Base.Tests

import Galaxy.Base.Concurrency
import Galaxy.Base.Configuration
import Galaxy.Base.Protocol
import Galaxy.Base.Redaction
import Galaxy.Base.Tests.Protocol
import Galaxy.Contracts
import Galaxy.Runtime
import Galaxy.Runtime.Core
import Galaxy.Runtime.Core.Agent
import Galaxy.Runtime.Core.Events
import Galaxy.Runtime.Core.Providers
import Galaxy.Testing.Common
import System
import System.Collections.Generic
import System.Collections.Immutable
import System.Linq
import System.Net
import System.Net.Http
import System.Net.Sockets
import System.Text
import System.Text.Json
import System.Threading
import System.Threading.Tasks
import Xunit

public class ChatCompletionOptionsTests {
    private let local string = "http://127.0.0.1:8080/v1"
    private let hosted string = "https://api.openai.com/v1"
    private let gateway string = "https://gateway.invalid/v1"
    private let hello string = "{\"messages\":[{\"role\":\"user\",\"content\":\"hello\"}]}"

    // One row per branch: the sampling members the chat body carries, in wire order.
    @Theory
    @InlineData("llama-server", "fixture", "none", 0.3, "chat_template_kwargs={\"enable_thinking\":false};temperature=0.3")
    @InlineData("llama-server", "fixture", "none", nil, "chat_template_kwargs={\"enable_thinking\":false}")
    @InlineData("ollama", "fixture", "none", nil, "reasoning_effort=\"none\"")
    @InlineData("ollama", "fixture", "none", 0.3, "reasoning_effort=\"none\";temperature=0.3")
    @InlineData("ollama", "fixture", "low", 0.3, "reasoning_effort=\"low\";temperature=0.3")
    @InlineData("hosted", "gpt-5.2", "low", 0.3, "reasoning_effort=\"low\";temperature=1")
    @InlineData("hosted", "gpt-5.2", "low", nil, "reasoning_effort=\"low\"")
    @InlineData("hosted", "gpt-5.2", "none", nil, "temperature=0;top_p=0.95;frequency_penalty=0;presence_penalty=0")
    @InlineData("hosted", "fixture", nil, nil, "temperature=0;top_p=0.95;frequency_penalty=0;presence_penalty=0")
    @InlineData("hosted", "fixture", nil, 0.3, "temperature=0.3;top_p=0.95;frequency_penalty=0;presence_penalty=0")
    @InlineData("loopback", "fixture", nil, nil, "")
    @InlineData("loopback", "fixture", nil, 0.3, "temperature=0.3")
    @InlineData("loopback", "gpt-4o", nil, nil, "temperature=0;top_p=0.95;frequency_penalty=0;presence_penalty=0")
    @InlineData("gateway", "claude-haiku-4.5", nil, 0.3, "thinking_budget=1024;temperature=0.3")
    @InlineData("gateway", "claude-haiku-4.5", "none", 0.3, "temperature=0.3")
    @InlineData("hosted", "claude-haiku-4.5", nil, 0.3, "thinking_budget=1024;temperature=0.3")
    public func ExactlyOneBranchShapesTheChatBody(server string, model string, effort string?, temperature float64?,
                                                  expected string) {
        using let fetch = Fetch(CountingHandler())
        using let providers = Providers(server)
        using let turn = OpenTurn(fetch, providers, model)
        let attempt = turn.PrepareAttempt(JsonElement.Parse(hello), reasoning: Reasoning(effort),
            turnOptions: Config(temperature: temperature))
        Assert.Equal(expected, Sampling(JsonElement.Parse(attempt.WireBody.Span)))
    }

    @Fact
    public func ExplicitCanonicalZeroTemperatureWinsOverTheInheritedSetting() {
        using let fetch = Fetch(CountingHandler())
        using let providers = Providers("loopback")
        using let turn = OpenTurn(fetch, providers, "fixture")
        let request = JsonElement.Parse("{\"messages\":[{\"role\":\"user\",\"content\":\"hello\"}],\"temperature\":0.0}")
        let attempt = turn.PrepareAttempt(request, turnOptions: Config(temperature: 0.3))
        Assert.Equal("temperature=0", Sampling(JsonElement.Parse(attempt.WireBody.Span)))
    }

    @Theory
    @InlineData(false, true, "false")
    @InlineData(true, true, nil)
    @InlineData(false, false, nil)
    public func CommonFieldsCarrySeedStreamUsageAndParallelCallsOnlyWhenSet(allowMultiple bool, tools bool,
                                                                         parallel string?) {
        using let fetch = Fetch(CountingHandler())
        using let providers = Providers("loopback")
        using let turn = OpenTurn(fetch, providers, "fixture")
        let request = if tools {
            "{\"messages\":[{\"role\":\"user\",\"content\":\"hello\"}],\"tools\":[{\"type\":\"function\",\"function\":{\"name\":\"read\"}}]}"
        } else { "{\"messages\":[{\"role\":\"user\",\"content\":\"hello\"}],\"tools\":[],\"parallel_tool_calls\":true}" }
        let config = Config(seed: 42L) with { AllowMultipleToolCalls = allowMultiple }
        for _ in 0 ... 2 {
            let body = JsonElement.Parse(turn.PrepareAttempt(JsonElement.Parse(request), turnOptions: config).WireBody.Span)
            Assert.Equal("fixture", body.GetProperty("model").GetString())
            Assert.Equal(1, body.GetProperty("messages").GetArrayLength())
            Assert.Equal("42", body.GetProperty("seed").GetRawText())
            Assert.True(body.GetProperty("stream").GetBoolean())
            Assert.Equal("{\"include_usage\":true}", body.GetProperty("stream_options").GetRawText())
            Assert.Equal(tools, body.TryGetProperty("tools", out _))
            Assert.Equal(parallel, if body.TryGetProperty("parallel_tool_calls", out let sent) { sent.GetRawText() } else { nil })
        }
        let unseeded = JsonElement.Parse(turn.PrepareAttempt(JsonElement.Parse(request), turnOptions: Config()).WireBody.Span)
        Assert.False(unseeded.TryGetProperty("seed", out _))
    }

    @Theory
    @InlineData("llama-server", "fixture", "none", 0.3, "{\"temperature\":0.3,\"think\":false}")
    @InlineData("llama-server", "fixture", "none", nil, "{\"think\":false}")
    @InlineData("ollama", "fixture", "none", nil, "{\"effort\":\"none\"}")
    @InlineData("ollama", "fixture", "low", 0.3, "{\"temperature\":0.3,\"effort\":\"low\"}")
    @InlineData("hosted", "gpt-5.2", "low", 0.3, "{\"temperature\":1,\"effort\":\"low\"}")
    @InlineData("hosted", "gpt-5.2", nil, nil, "{\"effort\":\"medium\"}")
    @InlineData("hosted", "gpt-5.2", "none", nil, "{\"temperature\":0}")
    @InlineData("loopback", "fixture", nil, nil, "{}")
    @InlineData("loopback", "fixture", nil, 0.3, "{\"temperature\":0.3}")
    @InlineData("anthropic", "claude-sonnet-5.5", "low", nil, "{\"temperature\":1,\"effort\":\"low\"}")
    public async func EffectiveSamplingEqualsTheFirstRealRequestWithoutCallingTheProvider(
        server string, model string, effort string?, temperature float64?, expected string) Task {
        let handler = CountingHandler()
        using let fetch = Fetch(handler)
        using let providers = Providers(server)
        using let turn = OpenTurn(fetch, providers, model)
        let config = Config(temperature: temperature)
        let reasoning = Reasoning(effort)
        let sampling = turn.EffectiveSampling(reasoning, config)!!.ToJsonString()
        Assert.Equal(0, handler.Attempts)
        Assert.Equal(expected, sampling)
        using let _ = await turn.PrepareAttempt(JsonElement.Parse(hello), reasoning: reasoning, turnOptions: config)
            .OpenAsync(CancellationToken.None).WaitAsync(TestWatchdog.Timeout)
        Assert.Equal(1, handler.Attempts)
        Assert.Equal(expected, Sent(JsonElement.Parse(handler.Bodies[0]), server == "anthropic"))
    }

    @Fact
    public async func OllamaRejectingReasoningEffortRetriesWithThinkAndRemembersIt() Task {
        let handler = CountingHandler((attempt int32) -> if attempt == 1 {
            Rejection("{\"error\":{\"message\":\"invalid reasoning value: 'none'\",\"type\":\"invalid_request_error\"}}")
        } else { HttpResponseMessage(HttpStatusCode.OK) })
        using let fetch = Fetch(handler)
        using let providers = Providers("ollama")
        let efforts = List[string?]()
        let result = await RunAsync(fetch, providers, efforts, 1U)
        Assert.IsType[RunResult.Completed](result)
        Assert.Equal(2, handler.Attempts)
        let first = JsonElement.Parse(handler.Bodies[0])
        let retry = JsonElement.Parse(handler.Bodies[1])
        Assert.Equal("none", first.GetProperty("reasoning_effort").GetString())
        Assert.False(first.TryGetProperty("think", out _))
        Assert.False(retry.TryGetProperty("reasoning_effort", out _))
        Assert.False(retry.GetProperty("think").GetBoolean())
        Assert.All(handler.Bodies, body -> Assert.Equal("42", JsonElement.Parse(body).GetProperty("seed").GetRawText()))
        // The usage effort is the one the retry sent: none, since it carried think instead.
        Assert.Equal[string?]([]string?{nil}, efforts)

        using let later = OpenTurn(fetch, providers, "fixture")
        let next = JsonElement.Parse(later.PrepareAttempt(JsonElement.Parse(hello), reasoning: Reasoning("none")).WireBody.Span)
        Assert.False(next.TryGetProperty("reasoning_effort", out _))
        Assert.False(next.GetProperty("think").GetBoolean())
        Assert.Equal("{\"think\":false}", later.EffectiveSampling(Reasoning("none"), Config())!!.ToJsonString())

        using let elsewhere = Providers("ollama", "http://127.0.0.1:11435/v1")
        using let other = OpenTurn(fetch, elsewhere, "fixture")
        Assert.Equal("{\"effort\":\"none\"}", other.EffectiveSampling(Reasoning("none"), Config())!!.ToJsonString())
        using let restarted = Fetch(CountingHandler())
        using let fresh = OpenTurn(restarted, providers, "fixture")
        Assert.Equal("{\"effort\":\"none\"}", fresh.EffectiveSampling(Reasoning("none"), Config())!!.ToJsonString())
    }

    @Theory
    @InlineData("llama-server", "{\"error\":{\"code\":400,\"message\":\"Unsupported param: chat_template_kwargs\",\"type\":\"invalid_request_error\"}}")
    @InlineData("ollama", "{\"error\":{\"message\":\"json: unknown field \\\"think\\\"\"}}")
    public async func RejectedThinkingSwitchIsDroppedOnceAndRemembered(server string, rejection string) Task {
        let handler = CountingHandler((attempt int32) -> if server == "ollama" && attempt == 1 {
            Rejection("{\"error\":{\"message\":\"unknown field reasoning_effort\"}}")
        } else if attempt == (if server == "ollama" { 2 } else { 1 }) { Rejection(rejection) }
        else { HttpResponseMessage(HttpStatusCode.OK) })
        using let fetch = Fetch(handler)
        using let providers = Providers(server)
        let result = await RunAsync(fetch, providers, List[string?](), 2U)
        Assert.IsType[RunResult.Completed](result)
        let bodies = handler.Bodies.Select(body -> JsonElement.Parse(body)).ToArray()
        Assert.Equal(if server == "ollama" { 3 } else { 2 }, bodies.Length)
        let rejected = bodies[bodies.Length - 2]
        let retried = bodies[bodies.Length - 1]
        if server == "ollama" { Assert.False(rejected.GetProperty("think").GetBoolean()) }
        else { Assert.False(rejected.GetProperty("chat_template_kwargs").GetProperty("enable_thinking").GetBoolean()) }
        Assert.Equal("", Sampling(retried))
        Assert.Equal("42", retried.GetProperty("seed").GetRawText())

        using let later = OpenTurn(fetch, providers, "fixture")
        Assert.Equal("", Sampling(JsonElement.Parse(later.PrepareAttempt(JsonElement.Parse(hello),
            reasoning: Reasoning("none")).WireBody.Span)))
        Assert.Equal("{}", later.EffectiveSampling(Reasoning("none"), Config())!!.ToJsonString())
    }

    @Fact
    public async func UnrelatedBadRequestDoesNotDisableTheThinkingSwitch() Task {
        let handler = CountingHandler((_ int32) -> Rejection("{\"error\":{\"message\":\"context length exceeded\"}}"))
        using let fetch = Fetch(handler)
        using let providers = Providers("llama-server")
        let result = await RunAsync(fetch, providers, List[string?](), 1U)
        Assert.IsType[RunResult.Failed](result)
        Assert.Equal(1, handler.Attempts)
        using let later = OpenTurn(fetch, providers, "fixture")
        Assert.Equal("{\"think\":false}", later.EffectiveSampling(Reasoning("none"), Config())!!.ToJsonString())
    }

    @Theory
    @InlineData("{\"error\":{\"message\":\"invalid tool definition: tool 'think' has an invalid parameters schema\"}}")
    @InlineData("{\"error\":{\"message\":\"Validation failed for content 'think step by step': unknown value\"}}")
    @InlineData("{\"error\":{\"message\":\"unknown field think\",\"param\":\"messages\"}}")
    public async func UnrelatedBadRequestMentioningThinkIsNotRemembered(rejection string) Task {
        let handler = CountingHandler((attempt int32) -> if attempt == 1 {
            Rejection("{\"error\":{\"message\":\"unknown field reasoning_effort\"}}")
        } else { Rejection(rejection) })
        using let fetch = Fetch(handler)
        using let providers = Providers("ollama")
        let result = await RunAsync(fetch, providers, List[string?](), 1U)
        Assert.IsType[RunResult.Failed](result)
        Assert.Equal(2, handler.Attempts)
        Assert.False(JsonElement.Parse(handler.Bodies[1]).GetProperty("think").GetBoolean())
        using let later = OpenTurn(fetch, providers, "fixture")
        Assert.Equal("{\"think\":false}", later.EffectiveSampling(Reasoning("none"), Config())!!.ToJsonString())
    }

    @Theory
    @InlineData("http://127.0.0.1:8080/v1", "http://127.0.0.1:8080/v1/")
    @InlineData("http://LocalHost:8080/v1", "http://localhost:8080/v1")
    @InlineData("  http://localhost:8080/v1 ", "http://localhost:8080/v1")
    @InlineData("http://fixture:password@localhost:8080/v1?token=fixture", "http://localhost:8080/v1")
    public func EquivalentBaseUrlSpellingsShareTheRejectionMemo(rejected string, equivalent string) {
        let support = ChatThinkingControlSupport()
        let key = ChatThinkingControlSupport.ServerIdentity(rejected, "ollama")
        Assert.DoesNotContain("fixture", key)
        support.Reject(key, ChatThinkingControl.ReasoningEffort)
        Assert.Equal(ChatThinkingControl.Think,
            support.Select(ChatThinkingControlSupport.ServerIdentity(equivalent, "ollama"), "ollama"))
    }

    @Fact
    public func ServerKindSeparatesTheRejectionMemoForOneUrl() {
        let support = ChatThinkingControlSupport()
        support.Reject(ChatThinkingControlSupport.ServerIdentity(local, "ollama"), ChatThinkingControl.ReasoningEffort)
        Assert.True(support.IsRejected(ChatThinkingControlSupport.ServerIdentity(local, "ollama"),
            ChatThinkingControl.ReasoningEffort))
        Assert.False(support.IsRejected(ChatThinkingControlSupport.ServerIdentity(local, "llama-server"),
            ChatThinkingControl.ReasoningEffort))
    }

    @Fact
    public func PathPrefixSeparatesTheRejectionMemoOnOneHostAndPort() {
        let support = ChatThinkingControlSupport()
        support.Reject(ChatThinkingControlSupport.ServerIdentity("http://localhost:8080/one/v1", "ollama"),
            ChatThinkingControl.ReasoningEffort)
        Assert.Equal(ChatThinkingControl.ReasoningEffort,
            support.Select(ChatThinkingControlSupport.ServerIdentity("http://localhost:8080/two/v1", "ollama"), "ollama"))
    }

    @Fact
    public async func ProviderWithAnEquivalentBaseUrlSkipsTheRejectedControlOnItsFirstRequest() Task {
        let handler = CountingHandler((attempt int32) -> if attempt == 1 {
            Rejection("{\"error\":{\"message\":\"unknown field reasoning_effort\"}}")
        } else { HttpResponseMessage(HttpStatusCode.OK) })
        using let fetch = Fetch(handler)
        using let rejecting = Providers("ollama", " http://LocalHost:8080/v1/ ")
        Assert.IsType[RunResult.Completed](await RunAsync(fetch, rejecting, List[string?](), 1U))
        Assert.Equal(2, handler.Attempts)
        using let equivalent = Providers("ollama", "http://localhost:8080/v1")
        using let turn = OpenTurn(fetch, equivalent, "fixture")
        let first = JsonElement.Parse(turn.PrepareAttempt(JsonElement.Parse(hello), reasoning: Reasoning("none")).WireBody.Span)
        Assert.False(first.TryGetProperty("reasoning_effort", out _))
        Assert.False(first.GetProperty("think").GetBoolean())
    }

    @Theory
    @InlineData("1", true)
    @InlineData("2147483647", true)
    @InlineData("-1", false)
    @InlineData("2147483648", false)
    @InlineData("1.5", false)
    @InlineData("\"1\"", false)
    public func SamplingSeedAcceptsOnlyThe31BitRange(value string, valid bool) {
        let options = JsonElement.Parse("{\"samplingSeed\":$value}")
        if valid {
            Assert.Equal(int64.Parse(value), TurnLoopConfig.ReadSamplingSeed(options))
        } else {
            let error = Assert.Throws[StructuredRequestException](() -> { let _ = TurnLoopConfig.ReadSamplingSeed(options) })
            Assert.Equal(RequestErrorCode.InvalidParams, error.Error.Code)
        }
    }

    @Fact
    public async func CreateAndResumeReportEffectiveSamplingAndSeedWithoutProviderTraffic() Task {
        let listener = TcpListener(IPAddress.Loopback, 0)
        listener.Start()
        try {
            let port = (listener.LocalEndpoint as IPEndPoint)!!.Port
            let process = ProcessScope(HostScopeFixture.CreateRegistry(RuntimeCore.CreateStandaloneHostProtocolEngine()))
            await using let engine = process.OpenEngine(LaunchConfiguration())
            using let connection = engine.OpenConnection(authenticated: true)
            let options = JsonElement.Parse("{\"sessionId\":\"sampling\",\"infiniteSessions\":false,\"availableTools\":[]," +
                "\"provider\":{\"type\":\"openai\",\"baseUrl\":\"http://127.0.0.1:$port/v1\",\"apiKey\":\"fixture\"," +
                "\"serverKind\":\"llama-server\",\"modelCapabilities\":{\"supports\":{\"reasoning_effort\":[\"none\",\"low\"]}}}," +
                "\"model\":\"fixture\",\"reasoningEffort\":\"none\",\"samplingSeed\":42}")
            let created = await SessionCreate.CreateAsync(connection, options, CancellationToken.None)
            let configuration = created.GetProperty("sessionConfiguration")
            Assert.Equal("{\"think\":false}", configuration.GetProperty("effectiveSampling").GetRawText())
            Assert.Equal(42L, configuration.GetProperty("samplingSeed").GetInt64())
            let resumed = await SessionResume.ResumeAsync(connection, JsonElement.Parse(
                "{\"sessionId\":\"sampling\",\"disableResume\":true,\"samplingSeed\":7}"), CancellationToken.None)
            let warm = resumed.GetProperty("sessionConfiguration")
            Assert.Equal("{\"think\":false}", warm.GetProperty("effectiveSampling").GetRawText())
            Assert.Equal(7L, warm.GetProperty("samplingSeed").GetInt64())
            Assert.False(listener.Pending())

            // The first real root request carries what the descriptor reported.
            let session = engine.FindSession("sampling")!!
            let handler = CountingHandler()
            using let fetch = Fetch(handler)
            let client = ProviderModelClient(fetch, session.Providers, SessionRunDriver.Converter,
                _ -> JsonElement.Parse(hello), NoopReader())
            Assert.True(session.Route!!.TurnDriver.TryEnqueue(TurnRunWork(session.TurnLoop, client, ContinuationState())))
            let drained = Assert.IsType[QueueDrainResult.Drained](await session.Route!!.TurnDriver.DrainQueueAsync())
            Assert.IsType[RunResult.Completed](Assert.Single(drained.Runs))
            let body = JsonElement.Parse(Assert.Single(handler.Bodies))
            Assert.Equal(warm.GetProperty("effectiveSampling").GetRawText(), Sent(body, false))
            Assert.Equal("7", body.GetProperty("seed").GetRawText())
        } finally { listener.Stop() }
    }

    private async func RunAsync(fetch EngineFetch, providers ProviderRegistry, efforts List[string?],
                                retries uint32) Task[RunResult] {
        let clock = TimeProvider.System
        let reader = NoopReader((metadata ProviderAttemptMetadata) -> efforts.Add(metadata.Effort))
        let client = ProviderModelClient((_ TurnAttemptContext) -> OpenTurn(fetch, providers, "fixture"),
            (_ TurnAttemptContext) -> JsonElement.Parse(hello), reader)
        using let cancellation = SessionTurnCancellation()
        using let run = cancellation.BeginRun()
        using let events = SessionEventCore(RegistryKey.Issue("thinking"), RecursiveReadWriteLock.CreateSessionLock(clock), clock, () -> true)
        let config = Config(seed: 42L) with { MaxRetries = retries }
        return await TurnLoopDriver(events, cancellation, clock)
            .RunAsync(TurnRunWork(config, client, ContinuationState(), Effort: "none"), run).WaitAsync(TestWatchdog.Timeout)
    }

    private func Rejection(body string) HttpResponseMessage {
        let response = HttpResponseMessage(HttpStatusCode.BadRequest)
        response.Content = StringContent(body, Encoding.UTF8, "application/json")
        let _ = response.Headers.TryAddWithoutValidation("retry-after-ms", "1")
        return response
    }

    private func Config(temperature float64? = nil, seed int64? = nil) TurnLoopConfig ->
        ScriptedModelClient.Config() with { Temperature = temperature, SamplingSeed = seed }

    private func Reasoning(effort string?) ProviderReasoningOptions? ->
        if let parsed = ReasoningPolicy.ParseEffort(effort) { ProviderReasoningOptions(parsed) } else { nil }

    private func Providers(server string, baseUrl string? = nil) ProviderRegistry {
        let capabilities = JsonElement.Parse("{\"supports\":{\"reasoning_effort\":[\"none\",\"low\"]}}")
        let config = switch server {
            case "hosted": ProviderConfig{Type: ProviderConfigType("openai"), BaseUrl: hosted, ApiKey: "fixture"}
            case "gateway": ProviderConfig{Type: ProviderConfigType("openai"), BaseUrl: gateway, ApiKey: "fixture"}
            case "loopback": ProviderConfig{Type: ProviderConfigType("openai"), BaseUrl: local, ApiKey: "fixture"}
            case "anthropic": ProviderConfig{Type: ProviderConfigType("anthropic"), BaseUrl: "https://api.anthropic.com", ApiKey: "fixture"}
            default: ProviderConfig{Type: ProviderConfigType("openai"), BaseUrl: baseUrl ?? local, ApiKey: "fixture",
                ServerKind: ProviderConfigServerKind(server), ModelCapabilities: capabilities}
        }
        return ProviderRegistry([]ProviderInstance{ProviderInstance("fixture",
            ProviderConfiguration.Validate(config, RedactionFilter(TimeProvider.System), _ -> {}))})
    }

    private func OpenTurn(fetch EngineFetch, providers ProviderRegistry, model string) ProviderTurn {
        let kind = if model.StartsWith("claude-sonnet", StringComparison.Ordinal) { ProviderKind.Anthropic } else { ProviderKind.OpenAi }
        return fetch.CreateProviderTurn(providers, ProviderKey("fixture", kind), "fixture/" + model, model, model, nil, SessionRunDriver.Converter)
    }

    private func Fetch(handler CountingHandler) EngineFetch ->
        EngineFetch(LaunchConfiguration(), TimeProvider.System, _ -> nil, _ -> {}, buildClient: _ -> HttpMessageInvoker(handler))

    // The sampling members of a chat body in wire order, as name=raw pairs.
    private func Sampling(body JsonElement) string {
        let names = HashSet[string](StringComparer.Ordinal){"reasoning_effort", "think", "chat_template_kwargs",
            "thinking_budget", "temperature", "top_p", "frequency_penalty", "presence_penalty"}
        let fields = List[string]()
        for property in body.EnumerateObject() {
            if names.Contains(property.Name) { fields.Add(property.Name + "=" + property.Value.GetRawText()) }
        }
        return string.Join(";", fields)
    }

    // The effective sampling a sent body implies, read independently of the runtime's own projection.
    private func Sent(body JsonElement, messages bool) string {
        let result = System.Text.Json.Nodes.JsonObject()
        if body.TryGetProperty("temperature", out let temperature) { result["temperature"] = temperature.GetDouble() }
        let effort = if messages {
            if body.TryGetProperty("output_config", out let output) && output.TryGetProperty("effort", out let value) { value.GetString() }
            else { nil }
        } else if body.TryGetProperty("reasoning_effort", out let value) { value.GetString() } else { nil }
        if effort != nil { result["effort"] = effort }
        let think = (body.TryGetProperty("think", out let flag) && flag.ValueKind == JsonValueKind.False) ||
            (body.TryGetProperty("chat_template_kwargs", out let kwargs) &&
                kwargs.TryGetProperty("enable_thinking", out let enable) && enable.ValueKind == JsonValueKind.False)
        if think { result["think"] = false }
        return result.ToJsonString()
    }

    private sealed class NoopReader(observe Action[ProviderAttemptMetadata]? = nil) : IProviderStreamReader {
        public func ReadAsync(attempt ProviderAttemptMetadata, response ProviderHttpResponse, context TurnAttemptContext,
                              onChunk Func[StreamingChunk, ValueTask], httpToken CancellationToken) Task[ModelAttemptResult] {
            observe?.Invoke(attempt)
            return Task.FromResult(ModelAttemptResult(AttemptOutcome.ResponseEmitted(nil), context.Continuation))
        }
    }

    private sealed class CountingHandler(script Func[int32, HttpResponseMessage]? = nil) : HttpMessageHandler {
        internal let Bodies List[[]uint8] = List[[]uint8]()
        private var attempts int32
        internal prop Attempts int32 -> Volatile.Read(in attempts)

        protected override async func SendAsync(message HttpRequestMessage, token CancellationToken) Task[HttpResponseMessage] {
            let attempt = Interlocked.Increment(ref attempts)
            let body = await message.Content!!.ReadAsByteArrayAsync(token)
            lock Bodies { Bodies.Add(body) }
            if let send = script { return send(attempt) }
            let response = HttpResponseMessage(HttpStatusCode.OK)
            response.Content = StringContent("{}")
            return response
        }
    }
}
