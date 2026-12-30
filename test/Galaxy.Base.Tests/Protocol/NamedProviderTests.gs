package Galaxy.Base.Tests.Protocol

import Galaxy.Base.Configuration
import Galaxy.Base.Protocol
import Galaxy.Base.Strings
import Galaxy.Base.Time
import Galaxy.Runtime.Core
import Galaxy.Runtime.Core.Providers
import Galaxy.Testing.Common
import System
import System.Collections.Generic
import System.Collections.Immutable
import System.IO
import System.IO.Pipelines
import System.Linq
import System.Text
import System.Text.Json
import System.Threading
import System.Threading.Channels
import System.Threading.Tasks
import Xunit

public class NamedProviderTests {
    private let watchdog TimeSpan = TestLiveness.Watchdog

    @Fact
    public async func CreateRejectsSingleAndNamedProvidersAndSessionRowsWin() Task {
        using let source = TestTempDirectory("named-providers")
        File.WriteAllText(source.ChildPath("providers.json"),
            "{\"providers\":[{\"name\":\"x\",\"baseUrl\":\"https://config.invalid\"}]," +
            "\"models\":[{\"provider\":\"x\",\"id\":\"small\",\"wireModel\":\"file-wire\",\"name\":\"File name\"}]}")
        await using let engine = OpenEngine(source)
        using let connection = engine.OpenConnection(authenticated: true)
        let conflict = await Assert.ThrowsAsync[StructuredRequestException](() -> Dispatch(connection, "session.create",
            "{\"availableTools\":[],\"provider\":{},\"providers\":[]}"))
        Assert.Equal(-32602, conflict.Error.Code)
        Assert.Contains("cannot be combined", conflict.Error.Message)

        let _ = await Dispatch(connection, "session.create",
            "{\"sessionId\":\"named\",\"availableTools\":[],\"model\":\"x/small\"," +
            "\"providers\":[{\"name\":\"x\",\"baseUrl\":\"https://session.invalid\"}]," +
            "\"models\":[{\"provider\":\"x\",\"id\":\"small\",\"wireModel\":\"session-wire\",\"name\":\"Session name\"}]}")
        let session = engine.FindSession("named")!!
        let identity = session.ModelSelection.RequireIdentity()
        Assert.Equal("session-wire", identity.WireModel)
        Assert.Equal("session.invalid", session.Providers.Resolve(identity.Provider!!).ResolveBaseUrl().Host)
        Assert.Equal("Session name", Assert.Single(session.Providers.ListModels()).Entry.Name)
    }

    @Theory
    @InlineData("{\"providers\":[{\"name\":\"x\"},{\"name\":\"x\"}]}", "Duplicate provider name")
    @InlineData("{\"models\":[{\"id\":\"y\",\"provider\":\"x\"},{\"id\":\"y\",\"provider\":\"x\"}]}", "Duplicate model selection id")
    public async func DuplicateWithinOneFileIsARegistryError(file string, message string) Task {
        using let source = TestTempDirectory("duplicate-provider")
        File.WriteAllText(source.ChildPath("providers.json"), file)
        await using let engine = OpenEngine(source)
        using let connection = engine.OpenConnection(authenticated: true)
        let failure = await Assert.ThrowsAsync[StructuredRequestException](() -> Dispatch(connection, "models.list", "{}"))
        Assert.Equal(-32602, failure.Error.Code)
        Assert.Contains(message, failure.Error.Message)
    }

    @Theory
    @InlineData("hub", "openai/gpt-oss-20b")
    @InlineData("openai", "gpt-oss-20b")
    public async func SelectionSplitsOnlyAtAConfiguredProviderName(provider string, nativeId string) Task {
        using let source = TestTempDirectory("provider-selection")
        await using let engine = OpenEngine(source)
        let options = JsonElement.Parse("{\"model\":\"openai/gpt-oss-20b\",\"providers\":[" +
            "{\"name\":\"$provider\",\"baseUrl\":\"https://model.invalid\"}],\"models\":[" +
            "{\"provider\":\"$provider\",\"id\":\"$nativeId\",\"wireModel\":\"wire\"}]}")
        let session = engine.OpenSession(CancellationToken.None, sessionOptions: options)
        Assert.Equal(nativeId, session.Providers.ResolveModel("openai/gpt-oss-20b")?.NativeId)
        Assert.Equal("wire", session.ModelSelection.RequireIdentity().WireModel)
    }

    @Theory
    @InlineData("x/gpt-oss-20b", true, "exact-wire")
    @InlineData("gpt-oss-20b", true, "exact-wire")
    @InlineData("gpt-oss-20b", false, "alias-wire")
    public async func ExactSelectionWinsWithinTheChosenProvider(id string, includeExact bool, expectedWire string) Task {
        using let source = TestTempDirectory("provider-exact-selection")
        await using let engine = OpenEngine(source)
        let exact = if includeExact { "{\"provider\":\"x\",\"id\":\"gpt-oss-20b\",\"wireModel\":\"exact-wire\"}," } else { "" }
        let options = JsonElement.Parse("{\"model\":\"$id\",\"providers\":[" +
            "{\"name\":\"x\",\"baseUrl\":\"https://first.invalid\"},{\"name\":\"y\",\"baseUrl\":\"https://second.invalid\"}],\"models\":[" +
            "{\"provider\":\"x\",\"id\":\"openai/gpt-oss-20b\",\"wireModel\":\"alias-wire\"}," +
            exact + "{\"provider\":\"y\",\"id\":\"gpt-oss-20b\",\"wireModel\":\"second-wire\"}]}")
        let session = engine.OpenSession(CancellationToken.None, sessionOptions: options)
        let selected = session.ModelSelection.RequireIdentity()
        Assert.Equal(id, selected.SelectionId)
        Assert.Equal("x", selected.Provider?.Id)
        Assert.Equal(expectedWire, selected.WireModel)
    }

    @Theory
    @InlineData(true, "-1", -1)
    @InlineData(false, "-1", -1)
    @InlineData(true, "0", 0)
    @InlineData(false, "0", 0)
    @InlineData(true, "32768.0", 32768)
    @InlineData(false, "32768.0", 32768)
    public async func NestedContextWindowIsValidatedBeforeSynthesis(file bool, value string, expected int32) Task {
        using let source = TestTempDirectory("provider-nested-window")
        let options = "{\"providers\":[{\"name\":\"x\",\"baseUrl\":\"https://model.invalid\"}],\"models\":[" +
            "{\"provider\":\"x\",\"id\":\"gpt-oss-20b\",\"capabilities\":{\"limits\":{\"max_context_window_tokens\":$value}}}]}"
        if file { File.WriteAllText(source.ChildPath("providers.json"), options) }
        await using let engine = OpenEngine(source)
        let sdk JsonElement? = if file { nil } else { JsonElement.Parse(options) }
        if expected < 0 {
            let failure = Assert.Throws[StructuredRequestException](() -> {
                let _ = engine.OpenSession(CancellationToken.None, sessionOptions: sdk)
            })
            Assert.Contains("capabilities.limits.max_context_window_tokens", failure.Error.Message)
        } else {
            let session = engine.OpenSession(CancellationToken.None, sessionOptions: sdk)
            let limits = Assert.Single(session.Providers.ListModels()).Entry.Capabilities!!.Limits!!
            let (staticModel, _) = ModelCatalog.BuiltIn.FindBehaviorMatch("gpt-oss-20b", "openai")
            let window = if expected == 0 { int64(staticModel!!.Limits.Context!!) } else { int64(expected) }
            Assert.Equal(window, limits.MaxContextWindowTokens)
        }
    }

    @Theory
    @InlineData(true, "null", -1)
    @InlineData(false, "null", -1)
    @InlineData(true, "0", 32768)
    @InlineData(false, "", 32768)
    @InlineData(false, "65536", 65536)
    public async func ConfiguredLongContextLimitIsValidatedAndNeverComesFromPricing(file bool, value string, expected int32) Task {
        using let source = TestTempDirectory("provider-limits")
        let limits = if value.Length == 0 { "" } else { "\"max_long_context_prompt_tokens\":$value" }
        let options = "{\"providers\":[{\"name\":\"x\",\"baseUrl\":\"https://model.invalid\"}],\"models\":[" +
            "{\"provider\":\"x\",\"id\":\"fixture\",\"maxPromptTokens\":32768.0,\"maxContextWindowTokens\":100000," +
            "\"capabilities\":{\"limits\":{$limits}},\"prices\":{\"input\":1,\"output\":2}," +
            "\"metadata\":{\"billing\":{\"token_prices\":{\"long_context\":{\"max_prompt_tokens\":90000}}}}}]}"
        if file { File.WriteAllText(source.ChildPath("providers.json"), options) }
        await using let engine = OpenEngine(source)
        let sdk JsonElement? = if file { nil } else { JsonElement.Parse(options) }
        if expected < 0 {
            let failure = Assert.Throws[StructuredRequestException](() -> {
                let _ = engine.OpenSession(CancellationToken.None, sessionOptions: sdk)
            })
            Assert.Contains("capabilities.limits.max_long_context_prompt_tokens", failure.Error.Message)
        } else {
            let session = engine.OpenSession(CancellationToken.None, sessionOptions: sdk)
            let entry = Assert.Single(session.Providers.ListModels()).Entry
            // Tier support is independent of the configured override.
            let supported = entry with { SupportedContextTiers = ImmutableArray.Create(ContextTier.LongContext) }
            Assert.Equal(float64(expected), ContextBudget.ForModel(supported, 0, 128000, ContextTier.LongContext))
        }
    }

    @Theory
    @InlineData("github-copilot", "GITHUB_COPILOT_PROVIDER")
    @InlineData("claude-agent", "CLAUDE_AGENT_PROVIDER")
    public async func GatedNamedProviderWarnsOnceAndSkipsItsModels(type string, flag string) Task {
        using let source = TestTempDirectory("gated-provider")
        File.WriteAllText(source.ChildPath("providers.json"),
            "{\"providers\":[{\"name\":\"gated\",\"type\":\"$type\"}]," +
            "\"models\":[{\"provider\":\"gated\",\"id\":\"first\"},{\"provider\":\"gated\",\"id\":\"second\"}]}")
        await using let engine = OpenEngine(source, captureHostLogs: true)
        Assert.True(engine.Process.Logging.TryRegisterHostSink())
        let session = engine.OpenSession(CancellationToken.None, suppressStart: true)
        let logs = engine.HostEvents.LogRecords!!
        let warnings = List[string]()
        while logs.TryRead(out let record) {
            let message = record.Payload.GetProperty("message").GetString()!!
            if message.StartsWith("Skipped provider", StringComparison.Ordinal) { warnings.Add(message) }
        }
        let expected = InterfaceStrings.Format(if type == "github-copilot" { StringKeys.S06_024 } else { StringKeys.S06_062 },
            []StringSlot{StringSlot("name value", "gated")})
        Assert.Equal("Skipped provider \"gated\": the $type provider type is off (feature flag $flag).", expected)
        Assert.Equal(expected, Assert.Single(warnings))
        Assert.Empty(session.Providers.ListModels())
    }

    @Fact
    public async func ModelRpcsAdvertiseTheirFeatureAndListPricedRowsInProviderOrder() Task {
        using let source = TestTempDirectory("models-rpc")
        File.WriteAllText(source.ChildPath("providers.json"),
            "{\"providers\":[{\"name\":\"second-in-alphabet\",\"baseUrl\":\"https://second.invalid\"}," +
            "{\"name\":\"first-in-alphabet\",\"baseUrl\":\"https://first.invalid\"}]," +
            "\"models\":[{\"provider\":\"first-in-alphabet\",\"id\":\"one\",\"prices\":{\"input\":3,\"output\":4}}," +
            "{\"provider\":\"second-in-alphabet\",\"id\":\"two\",\"prices\":{\"input\":1,\"output\":2,\"cacheWrite1h\":0.5}}]}")
        await using let engine = OpenEngine(source)
        using let connection = engine.OpenConnection(authenticated: true)
        let pipe = Pipe()
        let replies = Channel.CreateUnbounded[JsonElement]()
        let sink = InProcessFrameSink(frame -> { let _ = replies.Writer.TryWrite(JsonElement.Parse(frame.Span)) })
        let serving = connection.RunFramedAsync(pipe.Reader, FramingKind.Ndjson, sink, engine.Clock, () -> {}, CancellationToken.None)
        try {
            let connected = await Call(pipe.Writer, replies.Reader, 1, "connect", "{\"experimental\":true}")
            let features = connected.GetProperty("result").GetProperty("features").EnumerateArray().Select(x -> x.GetString()).ToArray()
            Assert.Contains("session.model", features)
            Assert.DoesNotContain("providers", features)
            let listed = await Call(pipe.Writer, replies.Reader, 2, "models.list", "{\"streamerMode\":true}")
            let models = listed.GetProperty("result").GetProperty("models")
            Assert.Equal("second-in-alphabet/two", models[0].GetProperty("id").GetString())
            Assert.Equal(0.5, models[0].GetProperty("prices").GetProperty("cacheWrite1h").GetDouble())
            Assert.Equal("first-in-alphabet/one", models[1].GetProperty("id").GetString())
            Assert.Equal(3.0, models[1].GetProperty("prices").GetProperty("input").GetDouble())
            let created = await Call(pipe.Writer, replies.Reader, 3, "session.create",
                "{\"sessionId\":\"model-rpcs\",\"availableTools\":[],\"model\":\"first-in-alphabet/one\"}")
            Assert.Equal("model-rpcs", created.GetProperty("result").GetProperty("sessionId").GetString())
            let current = await Call(pipe.Writer, replies.Reader, 4, "session.model.getCurrent", "{\"sessionId\":\"model-rpcs\"}")
            Assert.Equal("first-in-alphabet/one", current.GetProperty("result").GetProperty("modelId").GetString())
            Assert.Equal("first-in-alphabet", current.GetProperty("result").GetProperty("providerId").GetString())
            let scoped = await Call(pipe.Writer, replies.Reader, 5, "session.model.list", "{\"sessionId\":\"model-rpcs\",\"skipCache\":true}")
            Assert.True(JsonElement.DeepEquals(models, scoped.GetProperty("result").GetProperty("list")))
            let unavailable = await Call(pipe.Writer, replies.Reader, 6, "session.model.switchTo",
                "{\"sessionId\":\"model-rpcs\",\"modelId\":\"second-in-alphabet/two\"}")
            Assert.Equal(-32601, unavailable.GetProperty("error").GetProperty("code").GetInt32())
        } finally {
            pipe.Writer.Complete()
            await serving.WaitAsync(watchdog)
        }
    }

    @Theory
    @InlineData(80, "2.00")
    @InlineData(0, "{ \"note\" : \"\\ud800\", \"\\udc00\" : 2.00 }")
    public async func OpaqueProviderAndModelJsonSurvivesByteForByte(depth int32, core string) Task {
        let opaque = String('[', depth) + core + String(']', depth)
        let metadata = "{ \"opaque\" : $opaque }"
        using let source = TestTempDirectory("opaque-provider-json")
        File.WriteAllText(source.ChildPath("providers.json"),
            "{\"providers\":[{\"name\":\"az\",\"baseUrl\":\"https://az.invalid\",\"apiKey\":\"fixture\"," +
            "\"azure\":{\"apiVersion\":\"2024-10-21\",\"managedIdentity\":{\"clientId\":\"id\"},\"extension\":$opaque}," +
            "\"extension\":$opaque}],\"models\":[{\"provider\":\"az\",\"id\":\"m\",\"metadata\":$metadata}]}")
        await using let engine = OpenEngine(source)
        using let connection = engine.OpenConnection(authenticated: true)
        let pipe = Pipe()
        let replies = Channel.CreateUnbounded[string]()
        let sink = InProcessFrameSink(frame -> { let _ = replies.Writer.TryWrite(Encoding.UTF8.GetString(frame.Span)) })
        let serving = connection.RunFramedAsync(pipe.Reader, FramingKind.ContentLength, sink, engine.Clock, () -> {}, CancellationToken.None)
        try {
            let _ = await CallRaw(pipe.Writer, replies.Reader, 1, "connect", "{\"experimental\":true}")
            let listed = await CallRaw(pipe.Writer, replies.Reader, 2, "models.list", "{}")
            Assert.Contains("\"metadata\":$metadata", listed)
            let created = await CallRaw(pipe.Writer, replies.Reader, 3, "session.create",
                "{\"sessionId\":\"opaque\",\"availableTools\":[],\"model\":\"az/m\"}")
            Assert.Contains("\"sessionId\":\"opaque\"", created)
            let scoped = await CallRaw(pipe.Writer, replies.Reader, 4, "session.model.list", "{\"sessionId\":\"opaque\"}")
            Assert.Contains("\"metadata\":$metadata", scoped)
            let current = await CallRaw(pipe.Writer, replies.Reader, 5, "session.model.getCurrent", "{\"sessionId\":\"opaque\"}")
            Assert.Contains("\"result\":{\"modelId\":\"az/m\",\"providerId\":\"az\"}", current)
        } finally {
            pipe.Writer.Complete()
            await serving.WaitAsync(watchdog)
        }
    }

    @Theory
    @InlineData(80, "2.00")
    @InlineData(0, "{ \"note\" : \"\\ud800\", \"\\udc00\" : 2.00 }")
    public func MemberReplacementCopiesOtherMembersByteForByte(depth int32, core string) {
        let opaque = String('[', depth) + core + String(']', depth)
        let source = JsonElement.Parse("{ \"\\ud800\" : $opaque , \"azure\" : { \"managedIdentity\" : true }, \"tail\" : $opaque }",
            JsonDocumentOptions{MaxDepth: Limits.MaxJsonNestingDepth})
        let replacement = JsonElement.Parse("{ \"value\" : $opaque }", JsonDocumentOptions{MaxDepth: Limits.MaxJsonNestingDepth})
        let replaced = SessionPreparation.WithMemberValue(source, "azure", replacement)
        Assert.Equal("{\"\\ud800\" : $opaque,\"azure\" : { \"value\" : $opaque },\"tail\" : $opaque}", replaced.GetRawText())
        Assert.Equal(source.GetRawText(), SessionPreparation.WithMemberValue(source, "missing", replacement).GetRawText())
    }

    private func OpenEngine(source TestTempDirectory, captureHostLogs bool = false) EngineScope {
        let process = ProcessScope(HostScopeFixture.CreateRegistry(RuntimeCore.CreateStandaloneHostProtocolEngine()))
        let knobs = EnvironmentKnobRegistry(LogEnvironment(Dictionary[string, string?]()), TimeProvider.System)
        return process.OpenEngine(LaunchConfiguration(dataDirectory: source.Path, configSources: []string{source.Path}),
            knobs: knobs, captureHostLogs: captureHostLogs)
    }

    private func Dispatch(connection ConnectionScope, method string, body string) Task[JsonElement] {
        let pending = connection.Dispatch(method, JsonElement.Parse(body), nil, CancellationToken.None)
        return Assert.IsType[NativeResult](pending).Response.WaitAsync(watchdog)
    }

    private async func Call(writer PipeWriter, replies ChannelReader[JsonElement], id int32, method string, args string) Task[JsonElement] {
        let request = "{\"jsonrpc\":\"2.0\",\"id\":$id,\"method\":\"$method\",\"params\":$args}\n"
        let _ = await writer.WriteAsync(Encoding.UTF8.GetBytes(request)).AsTask().WaitAsync(watchdog)
        while true {
            let reply = await replies.ReadAsync().AsTask().WaitAsync(watchdog)
            if reply.TryGetProperty("id", out let current) && current.ValueKind == JsonValueKind.Number && current.GetInt32() == id {
                return reply
            }
        }
    }

    private async func CallRaw(writer PipeWriter, replies ChannelReader[string], id int32, method string, args string) Task[string] {
        // Content-Length framing keeps insignificant whitespace, so opaque values can be compared byte for byte.
        let body = Encoding.UTF8.GetBytes("{\"jsonrpc\":\"2.0\",\"id\":$id,\"method\":\"$method\",\"params\":$args}")
        let header = Encoding.ASCII.GetBytes("Content-Length: ${body.Length}\r\n\r\n")
        let _ = await writer.WriteAsync(header.Concat(body).ToArray()).AsTask().WaitAsync(watchdog)
        while true {
            let frame = await replies.ReadAsync().AsTask().WaitAsync(watchdog)
            let reply = frame.Substring(frame.IndexOf("\r\n\r\n", StringComparison.Ordinal) + 4)
            using let document = JsonDocument.Parse(reply, JsonDocumentOptions{MaxDepth: Limits.MaxJsonNestingDepth})
            if document.RootElement.TryGetProperty("id", out let current) && current.ValueKind == JsonValueKind.Number &&
                current.GetInt32() == id {
                Assert.False(document.RootElement.TryGetProperty("error", out _), reply)
                return reply
            }
        }
    }
}
