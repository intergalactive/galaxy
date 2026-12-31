package Galaxy.Base.Tests

import Galaxy.Base.Configuration
import Galaxy.Base.Concurrency
import Galaxy.Base.Network
import Galaxy.Base.Protocol
import Galaxy.Base.Redaction
import Galaxy.Base.Strings
import Galaxy.Base.Time
import Galaxy.Base.Tests.Protocol
import Galaxy.Contracts
import Galaxy.Runtime
import Galaxy.Runtime.Core
import Galaxy.Runtime.Core.Events
import Galaxy.Runtime.Core.PromptPreparation
import Galaxy.Runtime.Core.Providers
import Galaxy.Runtime.Host
import Galaxy.Testing.Common
import System
import System.Collections.Generic
import System.Collections.Immutable
import System.IO
import System.Linq
import System.Net
import System.Net.Http
import System.Net.Http.Headers
import System.Net.Sockets
import System.Text
import System.Text.Json
import System.Threading
import System.Threading.Channels
import System.Threading.Tasks
import Xunit

public class ProviderDispatchTests {
    private let fixtureAgent ProviderUserAgent = ProviderUserAgent("1.2.3", "Galaxy", "test-platform", "11.0", "test-term")

    @Fact
    public async func OneToolInputChangeRefreshesThePrefixAndDefinitionsTogether() Task {
        let clock = ManualTimeProvider()
        let process = ProcessScope(HostScopeFixture.CreateRegistry(RuntimeCore.CreateStandaloneHostProtocolEngine(),
            tools: FixtureToolHandlers()))
        await using let engine = process.OpenEngine(LaunchConfiguration(), clock: clock)
        using let connection = engine.OpenConnection(authenticated: true)
        let options = JsonElement.Parse(
            "{\"sessionId\":\"tool-snapshot\",\"infiniteSessions\":false,\"availableTools\":[\"builtin:view\",\"mcp:fixtures/*\"]," +
            "\"provider\":{\"type\":\"anthropic\",\"baseUrl\":\"https://provider.invalid\",\"apiKey\":\"fixture\"}," +
            "\"model\":\"claude-sonnet-5.5\"}")
        let created = await SessionCreate.CreateAsync(connection, options, CancellationToken.None)
        Assert.Equal[string]([]string{"view", "fixture_mcp"}, created.GetProperty("sessionConfiguration").GetProperty("activeTools")
            .EnumerateArray().Select(tool -> tool.GetString()!!))
        let session = engine.FindSession("tool-snapshot")!!
        let route = session.Route!!
        route.Tools.Inputs = route.Tools.Inputs!!.WithBuiltinInstructions(
            ImmutableDictionary[string, string].Empty.Add("view", "Read guidance.").Add("glob", "Search guidance."))
        let handler = CaptureHandler()
        using let fetch = FixtureFetch(handler)
        let client = ProviderModelClient(fetch, session.Providers, _ -> AnthropicConverter(_ -> throw NotSupportedException()),
            _ -> JsonElement.Parse("{\"messages\":[]}"), FixtureStreamReader())
        let names = []string{"view", "glob", "glob"}
        for name in names {
            if name == "glob" {
                route.Tools.Policy = SessionToolPolicy(ImmutableArray.Create("builtin:glob", "mcp:fixtures/*"),
                    route.Tools.Policy.Excluded)
            }
            Assert.True(route.TurnDriver.TryEnqueue(TurnRunWork(ScriptedModelClient.Config(), client, ContinuationState())))
            let drained = Assert.IsType[QueueDrainResult.Drained](await route.TurnDriver.DrainQueueAsync())
            Assert.IsType[RunResult.Completed](Assert.Single(drained.Runs))
        }
        let wires = handler.Requests.Select(item -> JsonElement.Parse(item.BodyBytes)).ToArray()
        Assert.Equal(names.Length, wires.Length)
        for i in 0 ... wires.Length {
            let name = names[i]
            let prefix = string.Join("\n\n", wires[i].GetProperty("system").EnumerateArray()
                .Select(block -> block.GetProperty("text").GetString()!!))
            Assert.Contains("<$name>", prefix)
            let other = if name == "view" { "glob" } else { "view" }
            Assert.DoesNotContain("<$other>", prefix)
            Assert.Equal[string]([]string{name, "fixture_mcp"}, wires[i].GetProperty("tools").EnumerateArray()
                .Select(tool -> tool.GetProperty("name").GetString()!!))
        }
    }

    private class FixtureToolHandlers : IToolHandlers {
        public prop FeatureId string -> "fixture-tools"
        public func ValidateSessionTools(available IReadOnlyList[string], excluded IReadOnlyList[string], external JsonElement) {}
        public func BuildSessionToolSurface(sessionId string, available IReadOnlyList[string], excluded IReadOnlyList[string],
                                            external JsonElement) JsonElement -> JsonElement.Parse(
            "[{\"name\":\"fixture_mcp\",\"server\":\"fixtures\",\"serverTool\":\"lookup\"," +
            "\"definition\":{\"type\":\"function\",\"function\":{\"name\":\"fixture_mcp\",\"description\":\"Fixture MCP lookup\"," +
            "\"parameters\":{\"type\":\"object\",\"properties\":{}}}}}]")
    }

    @Fact
    public async func WireSystemPrefixStaysStableAndRefreshesOnPromptInputChange() Task {
        let clock = ManualTimeProvider()
        let handler = CaptureHandler()
        using let fetch = FixtureFetch(handler)
        let key = Key("anthropic")
        using let registry = Registry(key, ProviderConfig{Type: ProviderConfigType("anthropic"), ApiKey: "fixture"})
        using let cancellation = SessionTurnCancellation()
        let session = RegistryKey.Issue("prefix-stability")
        using let events = SessionEventCore(session, RecursiveReadWriteLock.CreateSessionLock(clock), clock, () -> true)
        var version = "1.0"
        let driver = TurnLoopDriver(events, cancellation, clock, (_, _, _) -> PromptCapture(JsonElement.Parse(
            "{\"assembler\":{\"currentWorkingDirectory\":\"/work\",\"osType\":\"linux\"," +
            "\"version\":\"$version\",\"modelId\":\"fixture\"},\"variables\":{}}")))
        let client = ProviderModelClient(_ -> fetch.CreateProviderTurn(registry, key, "fixture/fixture", "fixture", "fixture", 42.0,
            _ -> AnthropicConverter(_ -> throw NotSupportedException()), userAgent: fixtureAgent), context -> {
            let turn = context.TurnId
            return JsonElement.Parse("{\"model\":\"fixture\",\"messages\":[{\"role\":\"user\",\"content\":\"fixture-user-text-$turn\"}]}")
        }, FixtureStreamReader())
        using let run = cancellation.BeginRun()
        let finish Func[TurnAttemptContext, ModelAttemptResult, Task[ModelAttemptResult]] = (_, result) -> {
            Assert.IsType[AttemptOutcome.ResponseEmitted](result.Outcome)
            let count = handler.Requests.Count
            Assert.InRange(count, 1, 3)
            if count == 2 { version = "1.1" }
            clock.Advance(TimeSpan.FromMinutes(1))
            if count < 3 { return Task.FromResult(result with { Outcome = AttemptOutcome.ContinuationAdded(nil) }) }
            return Task.FromResult(result)
        }
        let work = TurnRunWork(ScriptedModelClient.Config(), client, ContinuationState(), FinishAttempt: finish)
        Assert.IsType[RunResult.Completed](await driver.RunAsync(work, run).WaitAsync(TestLiveness.Watchdog))
        Assert.Equal(3, handler.Attempts)
        let wires = handler.Requests.Select(item -> JsonElement.Parse(item.BodyBytes)).ToArray()
        Assert.NotEqual(wires[0].GetProperty("messages").GetRawText(), wires[1].GetProperty("messages").GetRawText())
        let systems = wires.Select(wire -> wire.GetProperty("system")).ToArray()
        for system in systems {
            Assert.Equal(2, system.GetArrayLength())
            Assert.DoesNotContain("fixture-user-text-", system.GetRawText())
        }
        Assert.Equal(systems[0].GetRawText(), systems[1].GetRawText())
        Assert.Equal(systems[0][0].GetRawText(), systems[2][0].GetRawText())
        let stable = systems[0][0].GetProperty("text").GetString()!!
        let before = systems[0][1].GetProperty("text").GetString()!!
        let after = systems[2][1].GetProperty("text").GetString()!!
        Assert.EndsWith("<environment_limitations></environment_limitations>", stable)
        Assert.StartsWith("<version_information>Version number: 1.0</version_information>", before)
        Assert.Equal(before.Replace("Version number: 1.0", "Version number: 1.1", StringComparison.Ordinal), after)
        let published = Assert.Single(events.Read(nil, 100).Where(item -> item.Type == "system.message")).Snapshot().Data
        let blocks = published.GetProperty("contentBlocks")
        Assert.Equal(2, blocks.GetArrayLength())
        Assert.Equal(stable, blocks[0].GetProperty("content").GetString())
        Assert.True(blocks[0].GetProperty("isStatic").GetBoolean())
        Assert.Equal(before, blocks[1].GetProperty("content").GetString())
        Assert.False(blocks[1].GetProperty("isStatic").GetBoolean())
    }

    @Fact
    public func ExplicitEmptyToolSnapshotClearsCallerTools() {
        using let fetch = FixtureFetch(CaptureHandler())
        let key = Key("anthropic")
        using let registry = Registry(key, ProviderConfig{Type: ProviderConfigType("anthropic"), ApiKey: "fixture"})
        using let turn = fetch.CreateProviderTurn(registry, key, "fixture/fixture", "fixture", "fixture", 42.0,
            _ -> AnthropicConverter(_ -> throw NotSupportedException()), userAgent: fixtureAgent)
        let body = JsonElement.Parse("{\"model\":\"fixture\",\"messages\":[],\"tools\":[{\"name\":\"caller\"}]}")
        let pending = PreparedPromptCache().Prepare(PromptCapture(JsonElement.Parse(
            "{\"assembler\":{\"currentWorkingDirectory\":\"/work\",\"osType\":\"linux\",\"version\":\"1.0\"},\"variables\":{}}")))
        let composed = pending with { Tools = JsonElement.Parse("[{\"name\":\"composed\"}]") }
        let cleared = composed with { Tools = JsonElement.Parse("[]") }
        let initial = JsonElement.Parse(turn.SerializeRequest(turn.PrepareHistory(body, nil, nil, pending)))
        Assert.Equal("caller", Assert.Single(initial.GetProperty("tools").EnumerateArray()).GetProperty("name").GetString())
        let previous = JsonElement.Parse(turn.SerializeRequest(turn.PrepareHistory(body, nil, nil, composed)))
        Assert.Equal("composed", Assert.Single(previous.GetProperty("tools").EnumerateArray()).GetProperty("name").GetString())
        let next = turn.PrepareHistory(body, nil, nil, cleared)
        Assert.Empty(next.GetProperty("tools").EnumerateArray())
        Assert.False(JsonElement.Parse(turn.SerializeRequest(next)).TryGetProperty("tools", out _))
    }

    @Fact
    public async func ExplicitRunModelBindsBothInferenceAndPreparedPrompt() Task {
        let clock = ManualTimeProvider()
        let knobs = EnvironmentKnobRegistry(LogEnvironment(Dictionary[string, string?]()), clock)
        let process = ProcessScope(FeatureRegistrationCatalog.CreateRegistry())
        using let engine = process.OpenEngine(LaunchConfiguration(), clock: clock, knobs: knobs)
        let handler = CaptureHandler()
        using let fetch = FixtureFetch(handler)
        let options = JsonElement.Parse("{\"model\":\"initial/default\",\"providers\":[" +
            "{\"name\":\"initial\",\"type\":\"anthropic\",\"baseUrl\":\"https://initial.invalid\",\"apiKey\":\"initial-fixture\"}," +
            "{\"name\":\"override\",\"type\":\"anthropic\",\"baseUrl\":\"https://override.invalid\",\"apiKey\":\"override-fixture\"}]," +
            "\"models\":[{\"provider\":\"initial\",\"id\":\"default\",\"name\":\"Session default\",\"wireModel\":\"default-wire\"," +
            "\"systemMessage\":{\"content\":\"default prompt\"}},{\"provider\":\"override\",\"id\":\"run\",\"name\":\"Run offering\"," +
            "\"wireModel\":\"run-wire\",\"systemMessage\":{\"content\":\"run prompt fixture-private-fragment\"}}]}")
        using let session = engine.OpenSession(CancellationToken.None, sessionOptions: options, suppressStart: true)
        let config = TurnLoopConfig.ForTurn(session.TurnLoop, "override/run", "{}", ClientKind.Anthropic, []string{})
        let converter = AnthropicConverter(_ -> throw NotSupportedException())
        let client = ProviderModelClient(fetch, session.Providers, _ -> converter,
            _ -> JsonElement.Parse("{\"messages\":[]}"), FixtureStreamReader())
        let route = session.Route!!
        using let secret = process.Redaction.Register("fixture-private-fragment")
        Assert.True(route.TurnDriver.TryEnqueue(TurnRunWork(config, client, ContinuationState())))
        let drained = Assert.IsType[QueueDrainResult.Drained](await route.TurnDriver.DrainQueueAsync())
        Assert.IsType[RunResult.Completed](Assert.Single(drained.Runs))
        let sent = Assert.Single(handler.Requests)
        Assert.Equal("https://override.invalid/v1/messages", sent.Url.AbsoluteUri)
        let wire = JsonElement.Parse(sent.Body)
        Assert.Equal("run-wire", wire.GetProperty("model").GetString())
        Assert.Equal("initial/default", session.ModelSelection.Model)
        let record = Assert.Single(route.Events.Read(nil, 100).Where(item -> item.Type == "system.message")).Snapshot()
        let content = record.Data.GetProperty("content").GetString()!!
        Assert.Contains("name=\"Run offering\" id=\"override/run\"", content)
        Assert.EndsWith("run prompt ******", content)
        Assert.DoesNotContain("default prompt", content)
        Assert.Equal(content, string.Join("\n\n", wire.GetProperty("system").EnumerateArray()
            .Select(block -> block.GetProperty("text").GetString()!!)))
        Assert.DoesNotContain("fixture-private-fragment", sent.Body)
    }

    @Theory
    @InlineData(false)
    @InlineData(true)
    public async func DispatchCarriesHeadersFromSingleAndBatchTurnOptions(batch bool) Task {
        let process = ProcessScope(FeatureRegistrationCatalog.CreateRegistry())
        await using let engine = process.OpenEngine(LaunchConfiguration())
        let options = JsonElement.Parse(
            "{\"provider\":{\"type\":\"anthropic\",\"baseUrl\":\"https://provider.invalid\",\"apiKey\":\"fixture\"}," +
            "\"model\":\"claude-fable-5.1\"}")
        await using let session = engine.OpenSession(CancellationToken.None, sessionOptions: options, suppressStart: true)
        let route = session.Route!!
        let queue = route.QueueAndTurn.Queue
        let fields = "\"sessionId\":\"" + session.PublicId +
            "\",\"requestHeaders\":{\"X-Fixture-Turn\":\"send-options\"},"
        let input = if batch {
            let request = SendRequests.ReadBatch(JsonElement.Parse("{" + fields +
                "\"messages\":[{\"prompt\":\"before\"},{\"prompt\":\"primary\"}]}"))
            FifoWork(await queue.EnqueueMessagesAsync(request))
        } else {
            let request = SendRequests.ReadSingle(JsonElement.Parse("{" + fields + "\"prompt\":\"primary\"}"))
            FifoWork(await queue.EnqueueMessageAsync(request), request.Options)
        }
        let handler = CaptureHandler()
        using let fetch = FixtureFetch(handler)
        let client = ProviderModelClient(fetch, session.Providers, _ -> AnthropicConverter(_ -> throw NotSupportedException()),
            _ -> JsonElement.Parse("{}"), FixtureStreamReader())
        using let run = route.QueueAndTurn.Cancellation.BeginRun()
        let result = await route.TurnDriver.RunAsync(TurnRunWork(ScriptedModelClient.Config(), client,
            ContinuationState(), Input: input), run)
        Assert.IsType[RunResult.Completed](result)
        Assert.Equal("send-options", Assert.Single(handler.Requests).Headers["x-fixture-turn"])
    }

    @Fact
    public async func DispatchedRequestUsesRedactedPreparedPromptAndFrozenFlags() Task {
        let clock = ManualTimeProvider()
        let process = ProcessScope(FeatureRegistrationCatalog.CreateRegistry())
        await using let engine = process.OpenEngine(LaunchConfiguration(), clock: clock)
        using let secret = process.Redaction.Register("dispatch-fixture-secret")
        let options = JsonElement.Parse(
            "{\"provider\":{\"type\":\"anthropic\",\"baseUrl\":\"https://provider.invalid\",\"apiKey\":\"fixture\"}," +
            "\"model\":\"claude-fable-5.1\",\"systemMessage\":{\"content\":\"dispatch prompt dispatch-fixture-secret\"}}")
        let initial = Dictionary[string, bool]{["THINKING_DISPLAY_UPDATES"] = true}
        await using let session = engine.OpenSession(CancellationToken.None, sessionOptions: options, overrides: initial)
        let route = session.Route!!
        using let listener = route.Events.Listen(record -> {
            if record.Type == "system.message" {
                let _ = session.FeatureFlags.ApplyOverrides(Dictionary[string, bool]{["THINKING_DISPLAY_UPDATES"] = false})
            }
        })
        let handler = CaptureHandler()
        using let fetch = FixtureFetch(handler)
        let converter = AnthropicConverter(_ -> throw NotSupportedException())
        let stages = List[ModelRequestStep]()
        let hooks = ModelRequestHooks(Observe: stages.Add)
        let client = ProviderModelClient(fetch, session.Providers, _ -> converter,
            _ -> JsonElement.Parse("{\"messages\":[]}"), FixtureStreamReader(), hooks)
        Assert.True(route.TurnDriver.TryEnqueue(TurnRunWork(ScriptedModelClient.Config(), client, ContinuationState())))
        let result = Assert.IsType[QueueDrainResult.Drained](await route.TurnDriver.DrainQueueAsync())
        Assert.IsType[RunResult.Completed](Assert.Single(result.Runs))
        Assert.Contains(ModelRequestStep.Dispatch, stages)
        Assert.False(session.FeatureFlags.IsEnabled("THINKING_DISPLAY_UPDATES"))
        let wire = JsonElement.Parse(Assert.Single(handler.Requests).BodyBytes)
        let prompt = Assert.Single(route.Events.Read(nil, 100).Where(item -> item.Type == "system.message"))
            .Snapshot().Data.GetProperty("content").GetString()!!
        Assert.EndsWith("dispatch prompt ******", prompt)
        Assert.Equal(prompt, string.Join("\n\n", wire.GetProperty("system").EnumerateArray()
            .Select(block -> block.GetProperty("text").GetString()!!)))
        Assert.DoesNotContain("dispatch-fixture-secret", wire.GetRawText())
        Assert.Equal("updates", wire.GetProperty("thinking").GetProperty("display").GetString())
    }

    @Theory
    @InlineData(false)
    @InlineData(true)
    public async func InFlightModelRunKeepsItsFlagSnapshotAfterUpdate(named bool) Task {
        let clock = ManualTimeProvider()
        await using let engine = ProcessScope(FeatureRegistrationCatalog.CreateRegistry()).OpenEngine(LaunchConfiguration(), clock: clock)
        using let connection = engine.OpenDirectConnection()
        let options = JsonElement.Parse(if named {
            "{\"model\":\"custom/opus\",\"providers\":[{\"name\":\"custom\",\"type\":\"anthropic\",\"baseUrl\":\"https://provider.invalid\",\"apiKey\":\"fixture\"}]," +
            "\"models\":[{\"provider\":\"custom\",\"id\":\"opus\",\"modelId\":\"claude-opus-5.5\"," +
            "\"capabilities\":{\"supports\":{\"adaptive_thinking\":false}}}]}"
        } else {
            "{\"provider\":{\"type\":\"anthropic\",\"baseUrl\":\"https://provider.invalid\",\"apiKey\":\"fixture\"},\"model\":\"claude-opus-5.5\"}"
        })
        let initial = Dictionary[string, bool]{["THINKING_DISPLAY_UPDATES"] = true}
        await using let session = engine.OpenSession(CancellationToken.None, sessionOptions: options, overrides: initial)
        let delay = ModelStep.Delay(TimeSpan.FromSeconds(1))
        let model = ScriptedModelClient(clock, []ModelScript{
            ModelScript(AttemptOutcome.ContinuationAdded(nil), []ModelStep{delay}),
            ModelScript(AttemptOutcome.ResponseEmitted(nil))
        })
        using let runningCancellation = session.TurnCancellation.BeginRun()
        let work = TurnRunWork(ScriptedModelClient.Config(), model, ContinuationState())
        let pending = session.Route!!.TurnDriver.RunAsync(work, runningCancellation)
        let _ = await delay.NextArmingAsync().AsTask().WaitAsync(TestLiveness.Watchdog)
        let first = model.Calls[0]
        let snapshot = first.FlagSnapshot!!
        let prompt = first.PreparedPrompt!!
        using let running = engine.Fetch.CreateProviderTurn(session.Providers, first.BoundModel!!, _ -> RecordingConverter(), snapshot)
        Assert.True(running.Policy.Reasoning.Anthropic.DisplayUpdates)
        if named { Assert.Equal(AdaptiveThinking.Unsupported, running.Policy.Reasoning.Anthropic.Adaptive) }

        let update = JsonElement.Parse("{\"overrides\":{\"THINKING_DISPLAY_UPDATES\":false}}")
        let dispatched = Assert.IsType[NativeResult](connection.Dispatch("session.featureFlags.update", update, session, CancellationToken.None))
        let _ = await dispatched.Response.WaitAsync(TestLiveness.Watchdog)
        clock.Advance(TimeSpan.FromSeconds(1))
        Assert.IsType[RunResult.Completed](await pending.WaitAsync(TestLiveness.Watchdog))
        Assert.Equal(2, model.Calls.Length)
        let second = model.Calls[1]
        Assert.Same(snapshot, second.FlagSnapshot)
        Assert.Same(prompt, second.PreparedPrompt)
        Assert.Equal(first.BoundModel, second.BoundModel)
        using let followUp = engine.Fetch.CreateProviderTurn(session.Providers, second.BoundModel!!,
            _ -> RecordingConverter(), second.FlagSnapshot)
        Assert.True(followUp.Policy.Reasoning.Anthropic.DisplayUpdates)

        let provider = session.Providers.Resolve(session.ModelSelection.RequireIdentity().Provider!!)
        Assert.False(provider.Configuration.ResolvePolicy("claude-opus-5.5", nil).Reasoning.Anthropic.DisplayUpdates)
        using let next = engine.Fetch.CreateProviderTurn(session.Providers, session.ModelSelection, _ -> RecordingConverter())
        Assert.False(next.Policy.Reasoning.Anthropic.DisplayUpdates)
        Assert.True(running.Policy.Reasoning.Anthropic.DisplayUpdates)
    }

    @Theory
    @InlineData(false, nil)
    @InlineData(true, nil)
    @InlineData(true, "api-key-fixture")
    public func NoModelFailsBeforeAnyHttp(configured bool, apiKey string?) {
        let handler = CaptureHandler()
        using let fetch = FixtureFetch(handler)
        let key = Key("openai")
        let process = ProcessScope(FeatureRegistrationCatalog.CreateRegistry())
        using let engine = process.OpenEngine(LaunchConfiguration())
        using let unconfigured = engine.OpenSession(CancellationToken.None,
            sessionOptions: JsonElement.Parse("{\"model\":\"gpt-6.1-sol\"}"), suppressStart: true)
        using let registry = if configured {
            Registry(key, ProviderConfig{ApiKey: apiKey})
        } else { ProviderRegistry(Array.Empty[ProviderInstance]()) }
        let selection = if configured {
            ModelSelection.Resolve(ModelCatalog.BuiltIn, true, singleProvider: registry.Resolve(key))
        } else { unconfigured.ModelSelection }
        let noProvider = InterfaceStrings.Format("SX-010")
        Assert.Equal("No model provider is configured. Supply provider configuration in the session or client options, or name a config source that contains providers.json.", noProvider)
        let error = Assert.Throws[ProviderHttpConfigurationException](() -> {
            using let _ = fetch.CreateProviderTurn(registry, selection, _ -> RecordingConverter())
        })
        Assert.Equal(if apiKey == nil { noProvider } else { InterfaceStrings.Format("SX-017") }, error.Message)
        Assert.Equal(0, handler.Attempts)
    }

    @Fact
    public async func LoopbackOpenAiNeedsNoCredential() Task {
        let handler = CaptureHandler()
        using let fetch = FixtureFetch(handler)
        let key = Key("openai")
        using let registry = Registry(key, ProviderConfig{BaseUrl: "http://127.0.0.1:8000/v1/", ModelId: "claude-sonnet-5-5"})
        let selection = ModelSelection.Resolve(ModelCatalog.BuiltIn, true,
            availableModels: registry.ListModels())
        Assert.Equal("claude-sonnet-5.5", selection.Model)
        using let turn = fetch.CreateProviderTurn(registry, selection, _ -> RecordingConverter())
        let body = JsonElement.Parse("{\"model\":\"claude-sonnet-5.5\"}")
        using let response = await turn.PrepareAttempt(body).OpenAsync(CancellationToken.None)
        let request = Assert.Single(handler.Requests)
        Assert.Equal("http://127.0.0.1:8000/v1/chat/completions", request.Url.ToString())
        Assert.False(request.Headers.ContainsKey("authorization"))
        Assert.Equal("text/event-stream", request.Headers["accept"])
        Assert.Equal("claude-sonnet-5-5", JsonElement.Parse(request.Body).GetProperty("model").GetString())
    }

    @Theory
    @InlineData(nil, "default", "second", "claude-sonnet-5-5")
    @InlineData("first/claude-sonnet-4.6", "config", "first", "first-deployment")
    @InlineData("second/claude-sonnet-5-5", "client", "second", "claude-sonnet-5-5")
    @InlineData("first/claude-sonnet-4.6", "session", "first", "first-deployment")
    public async func DispatchUsesTheSelectedProvidersEndpointAndWireModel(requested string?, source string,
                                                                           owner string, wireModel string) Task {
        let handler = CaptureHandler()
        using let fetch = FixtureFetch(handler)
        let redaction = RedactionFilter(TimeProvider.System)
        using let registry = ProviderRegistry([]ProviderInstance{
            ProviderInstance("first", ProviderConfiguration.Validate(ProviderConfig{
                Type: ProviderConfigType("anthropic"), BaseUrl: "https://first.invalid", ApiKey: "first-fixture",
                ModelId: "claude-sonnet-4.6", WireModel: "first-deployment"
            }, redaction, _ -> {})),
            ProviderInstance("second", ProviderConfiguration.Validate(ProviderConfig{
                Type: ProviderConfigType("anthropic"), BaseUrl: "https://second.invalid", ApiKey: "second-fixture",
                ModelId: "claude-sonnet-5-5"
            }, redaction, _ -> {}))
        })
        let selection = ModelSelection.Resolve(ModelCatalog.BuiltIn, true, availableModels: registry.ListModels(),
            sessionModel: if source == "client" { requested } else { nil },
            persistedModel: if source == "session" { requested } else { nil },
            configModel: if source == "config" { requested } else { nil })
        Assert.Equal(source, selection.Source)
        let selectedId = requested ?? "claude-sonnet-5.5"
        Assert.Equal(selectedId, selection.Model)
        using let turn = fetch.CreateProviderTurn(registry, selection, _ -> RecordingConverter())
        Assert.Equal(selectedId, turn.Model.SelectionId)
        using let response = await turn.PrepareAttempt(JsonElement.Parse("{}")).OpenAsync(CancellationToken.None)
        let request = Assert.Single(handler.Requests)
        Assert.Equal("https://$owner.invalid/v1/messages", request.Url.AbsoluteUri)
        Assert.Equal("$owner-fixture", request.Headers["x-api-key"])
        Assert.Equal(wireModel, JsonElement.Parse(request.Body).GetProperty("model").GetString())
    }

    @Theory
    @InlineData("client")
    @InlineData("session")
    @InlineData("config")
    public async func ReselectingTheCanonicalDefaultKeepsTheOfferingAndWireId(source string) Task {
        let handler = CaptureHandler()
        using let fetch = FixtureFetch(handler)
        let redaction = RedactionFilter(TimeProvider.System)
        using let registry = ProviderRegistry([]ProviderInstance{
            ProviderInstance("first", ProviderConfiguration.Validate(ProviderConfig{
                Type: ProviderConfigType("anthropic"), BaseUrl: "https://first.invalid", ApiKey: "first-fixture",
                ModelId: "claude-sonnet-5-5"
            }, redaction, _ -> {})),
            ProviderInstance("second", ProviderConfiguration.Validate(ProviderConfig{
                Type: ProviderConfigType("anthropic"), BaseUrl: "https://second.invalid", ApiKey: "second-fixture",
                ModelId: "claude-sonnet-5.5"
            }, redaction, _ -> {}))
        })
        let catalog = ModelCatalog.BuiltIn
        let chosen = ModelSelection.Resolve(catalog, true, availableModels: registry.ListModels())
        Assert.Equal("default", chosen.Source)
        Assert.Equal("claude-sonnet-5.5", chosen.Model)
        let selection = ModelSelection.Resolve(catalog, true,
            sessionModel: if source == "client" { chosen.Model } else { nil },
            persistedModel: if source == "session" { chosen.Model } else { nil },
            configModel: if source == "config" { chosen.Model } else { nil })
        Assert.Equal(source, selection.Source)
        using let turn = fetch.CreateProviderTurn(registry, selection, _ -> RecordingConverter())
        Assert.Equal(chosen.Model, turn.Model.SelectionId)
        using let response = await turn.PrepareAttempt(JsonElement.Parse("{}")).OpenAsync(CancellationToken.None)
        let request = Assert.Single(handler.Requests)
        Assert.Equal("https://first.invalid/v1/messages", request.Url.AbsoluteUri)
        Assert.Equal("first-fixture", request.Headers["x-api-key"])
        Assert.Equal("claude-sonnet-5-5", JsonElement.Parse(request.Body).GetProperty("model").GetString())
    }

    @Fact
    public func OfflineCatalogKeepsDeniedRowsWithoutHttp() {
        using let directory = TestTempDirectory()
        let (launch, error, _) = LaunchArguments.Parse([]string{
            "--data-dir", WrapperArgumentTests.PrivateDataDirectory(directory), "--offline", "--offline-allow-host=allowed.example:8443"
        })
        Assert.Null(error)
        let handler = CaptureHandler()
        using let fetch = EngineFetch(launch!!, TimeProvider.System, _ -> nil, _ -> {},
            buildClient: _ -> HttpMessageInvoker(handler))
        let redaction = RedactionFilter(TimeProvider.System)
        using let registry = ProviderRegistry([]ProviderInstance{
            ProviderInstance("remote", ProviderConfiguration.Validate(ProviderConfig{
                BaseUrl: "https://allowed.example/v1", ModelId: "gpt-unlisted"
            }, redaction, _ -> {})),
            ProviderInstance("local", ProviderConfiguration.Validate(ProviderConfig{
                BaseUrl: "http://127.0.0.1:11434/v1"
            }, redaction, _ -> {}), "gpt-unlisted"),
            ProviderInstance("allowed", ProviderConfiguration.Validate(ProviderConfig{
                BaseUrl: "https://allowed.example:8443/v1", ModelId: "gpt-unlisted"
            }, redaction, _ -> {}))
        }, fetch.Admission)
        let models = registry.ListModels()
        Assert.Equal(3, models.Length)
        Assert.Equal("offline", models[0].UnavailableReason)
        Assert.False(models[0].Executable)
        Assert.Null(registry.ResolveModel("remote/gpt-unlisted"))
        Assert.True(models[1].Executable)
        Assert.NotNull(registry.ResolveModel("local/gpt-unlisted"))
        Assert.True(models[2].Executable)
        Assert.Equal(0, handler.Attempts)
    }

    @Fact
    public async func ReplayCountUsesEstimateWithoutProviderRequest() Task {
        using let directory = TestTempDirectory()
        let recording = directory.ChildPath("recording.galaxy-replay.yaml")
        File.WriteAllText(recording, "format: 1\nruntimeVersion: test\n")
        let (launch, error, _) = LaunchArguments.Parse([]string{"--data-dir", WrapperArgumentTests.PrivateDataDirectory(directory), "--replay", recording})
        Assert.Null(error)
        let handler = CaptureHandler()
        using let fetch = EngineFetch(launch!!, TimeProvider.System, _ -> nil, _ -> {},
            buildClient: _ -> HttpMessageInvoker(handler))
        let key = Key("anthropic")
        using let registry = Registry(key, ProviderConfig{Type: ProviderConfigType("anthropic")})
        using let turn = Turn(fetch, registry, key, fixtureAgent)
        let body = JsonElement.Parse("{\"messages\":[{\"role\":\"user\",\"content\":\"hello\"}]}")
        var providerCalls = 0
        let count = await turn.CountTokensAsync(body, () -> {
            providerCalls++
            return Task.FromResult(100L)
        })
        Assert.Equal(5L, count)
        Assert.Equal(0, providerCalls)
        Assert.Empty(handler.Requests)
    }

    @Fact
    public async func ReplayOfflineStreamsTheRecordingWithoutCredentialsOrNetwork() Task {
        using let directory = TestTempDirectory()
        let fixture = CommandFixture()
        let handler = CaptureHandler()
        let launch = ReplayLaunch(directory)
        using let engine = fixture.Process.OpenEngine(LaunchConfiguration(), clock: fixture.Clock)
        using let session = engine.OpenSession(CancellationToken.None, suppressStart: true, cwd: "C:\\workspace\\example")
        let route = session.Route!!
        route.Tools.Policy = SessionToolPolicy(ImmutableArray.Create("builtin:*"), ImmutableArray[string].Empty)
        route.Tools.Inputs = SessionToolInputs(default(ImmutableArray[string]), ImmutableArray[SessionTool].Empty,
            SessionToolSelection.Default, ImmutableArray[SessionTool].Empty)
        let inputs = SessionPromptInputs(route, default(JsonElement), engine.Knobs.ReadExact, windowsFlavor: true)
        var connections = 0
        let replayFactory = ReplayRequestSpy()
        using let fetch = EngineFetch(launch, fixture.Clock, _ -> nil, _ -> {},
            buildClient: _ -> {
                connections++
                return HttpMessageInvoker(handler)
            }, credentialCommand: fixture.Command, redaction: fixture.Filter,
            replayFactory: replayFactory)
        using let registry = ProviderRegistry([]ProviderInstance{ProviderInstance("fixture", fixture.Configuration(type: "anthropic"))})
        let key = Key("anthropic")
        var tokenCountCalls = 0
        let request = JsonElement.Parse("{\"messages\":[{\"role\":\"user\",\"content\":\"Where should I run the example?\"}]}")
        using let turn = ReplayAnthropicTurn(fetch, registry, key)
        let _ = await turn.CountTokensAsync(request, () -> {
            tokenCountCalls++
            return Task.FromResult(100L)
        })
        let client = ProviderModelClient(_ -> ReplayAnthropicTurn(fetch, registry, key), _ -> request)
        let capture = await inputs.CaptureAsync(TurnRunWork(ScriptedModelClient.Config(), client, ContinuationState()),
            nil, nil, CancellationToken.None)
        let toolNames = capture.BuildTools!!.Invoke().Tools.Select(tool -> tool.Name)
        Assert.Contains("powershell", toolNames)
        Assert.Contains("read_powershell", toolNames)
        let chunks = List[StreamingChunk]()
        using let events = SessionEventCore(RegistryKey.Issue("replay-usage"), RecursiveReadWriteLock.CreateSessionLock(fixture.Clock),
            fixture.Clock, () -> true)
        using let writer = events.AdmitRun()!!
        let result = await client.AttemptAsync(ModelContext() with { ReplayEnvironment = capture.Replay, UsageWriter = writer }, chunk -> {
            chunks.Add(chunk)
            return ValueTask.CompletedTask
        }, CancellationToken.None)
        Assert.IsType[AttemptOutcome.ResponseEmitted](result.Outcome)
        Assert.True(chunks.Count > 1)
        let message = Assert.Single(result.Response!!.Completion.Choices).Message
        Assert.Equal("Use powershell to run the example from C:\\workspace\\example and read_powershell to read its output.",
            Assert.IsType[TextContent](message.Content).Value)
        Assert.True(capture.Replay!!.WindowsPathFlavor)
        Assert.Equal(0, capture.Replay!!.Session!!.Count)
        let wire = replayFactory.Request!!.WireRequest
        Assert.Equal(Uri("https://provider.invalid/v1/messages"), wire.Target)
        Assert.Equal(HttpMethod.Post, wire.Method)
        let body = JsonElement.Parse(wire.Body.Span)
        Assert.Equal("claude-sonnet-4-5", body.GetProperty("model").GetString())
        Assert.Contains("Where should I run the example?", body.GetProperty("messages").GetRawText())
        Assert.Equal(0, tokenCountCalls)
        Assert.Equal(0, connections)
        Assert.Equal(0, handler.Attempts)
        Assert.Empty(fixture.Target.Requests)
        let usage = Assert.Single(events.TailEphemeral(), item -> item.Type == "assistant.usage").Snapshot().Data
        Assert.Equal("replay", usage.GetProperty("responseOrigin").GetString())
        Assert.False(usage.TryGetProperty("partial", out _))
        Assert.DoesNotContain(events.TailEphemeral(), item -> item.Type == "model.call_failure")
    }

    @Fact
    public async func ReplayHookOmitsQueryCredentialsWithoutChangingPreparedEndpoint() Task {
        using let directory = TestTempDirectory()
        let clock = ManualTimeProvider()
        let spy = ReplayRequestSpy()
        using let fetch = EngineFetch(ReplayLaunch(directory), clock, _ -> nil, _ -> {},
            buildClient: _ -> throw InvalidOperationException("Unexpected HTTP transport."), replayFactory: spy)
        let key = Key("anthropic")
        let query = "?key=fixture%2Ftoken&stream=on"
        using let registry = Registry(key, ProviderConfig{Type: ProviderConfigType("anthropic"),
            BaseUrl: "https://provider.invalid:8443/example%2Fpath" + query})
        using let turn = ReplayAnthropicTurn(fetch, registry, key)
        let body = JsonElement.Parse("{\"messages\":[{\"role\":\"user\",\"content\":\"Where should I run the example?\"}]}")
        let attempt = turn.PrepareAttempt(body, interceptDispatch: true)
        using let response = await turn.ReplayProxy!!.DispatchAsync(turn, attempt, ModelContext(), CancellationToken.None)
        Assert.Equal("https://provider.invalid:8443/example%2Fpath/v1/messages", spy.Request!!.WireRequest.Target.OriginalString)
        Assert.Equal(query, attempt.Url.Query)
    }

    @Fact
    public async func ReplayRetainsToolIdsAcrossInteractionsUntilTheSessionCloses() Task {
        using let directory = TestTempDirectory()
        let path = directory.ChildPath("tool-reply.galaxy-replay.yaml")
        File.WriteAllText(path, "format: 1\nruntimeVersion: fixture\nconversations:\n  - messages:\n" +
            "      - {role: user, content: Run the example}\n" +
            "      - {role: assistant, finishReason: tool_calls, toolCalls: [{id: toolcall_0, name: view, arguments: '{}'}]}\n")
        let launch = ReplayLaunch(directory, path)
        let clock = ManualTimeProvider()
        let process = ProcessScope(FeatureRegistrationCatalog.CreateRegistry())
        using let engine = process.OpenEngine(LaunchConfiguration(), clock: clock)
        using let session = engine.OpenSession(CancellationToken.None, suppressStart: true)
        let inputs = SessionPromptInputs(session.Route!!, default(JsonElement), engine.Knobs.ReadExact)
        using let fetch = EngineFetch(launch, clock, _ -> nil, _ -> {},
            buildClient: _ -> throw InvalidOperationException("Unexpected HTTP transport."),
            replayFactory: ReplayTransportFactory())
        let key = Key("anthropic")
        using let registry = Registry(key, ProviderConfig{Type: ProviderConfigType("anthropic")})
        let client = ProviderModelClient(_ -> ReplayAnthropicTurn(fetch, registry, key),
            _ -> JsonElement.Parse("{\"messages\":[{\"role\":\"user\",\"content\":\"Run the example\"}]}"))
        let capture = (await inputs.CaptureAsync(TurnRunWork(ScriptedModelClient.Config(), client, ContinuationState()),
            nil, nil, CancellationToken.None)).Replay!!
        let context = ModelContext() with {
            ReplayEnvironment = capture, Origin = ModelCallOrigin(session.PublicId, "agent", "first")
        }
        let first = await client.AttemptAsync(context, _ -> ValueTask.CompletedTask, CancellationToken.None)
        let second = await client.AttemptAsync(context with { Origin = ModelCallOrigin(session.PublicId, "agent", "second") },
            _ -> ValueTask.CompletedTask, CancellationToken.None)
        let firstId = Assert.Single(Assert.IsType[AttemptOutcome.ToolCallsReady](first.Outcome).CallIds)
        let secondId = Assert.Single(Assert.IsType[AttemptOutcome.ToolCallsReady](second.Outcome).CallIds)
        Assert.Equal(firstId, secondId)
        let state = capture.Session!!
        Assert.Equal(1, state.Count)
        await session.DisposeAsync()
        Assert.Equal(0, state.Count)
        Assert.Null(state.GetOrAdd("agent", 0, () -> throw InvalidOperationException("Closed replay state must stay closed.")))
    }

    private sealed class ReplayRequestSpy : IModelReplayFactory {
        public prop FeatureId string -> "replay"
        internal var Request ModelReplayRequest? = nil

        public func Create(launch LaunchConfiguration, redaction RedactionFilter) Func[ModelReplayRequest, ModelReplayReply?]? {
            let dispatch = ReplayTransportFactory().Create(launch, redaction)!!
            return request -> {
                Request = request
                return dispatch(request)
            }
        }
    }

    @Theory
    @InlineData("fixture-error", true)
    @InlineData("script-error", true)
    @InlineData("script-error", false)
    @InlineData("script-abort", true)
    @InlineData("script-success-abort", true)
    public async func ReplayedCallsReportDecodedOutcomeAndOnlyPublishUsageForABody(mode string, hasBody bool) Task {
        using let directory = TestTempDirectory()
        let path = directory.ChildPath("error.galaxy-replay.yaml")
        File.WriteAllText(path, "format: 1\nruntimeVersion: fixture\nconversations:\n" +
            "  - messages: [{role: user, content: Run the example}]\n" +
            "    error: {status: 500, code: fixture_error, message: Fixture error}\n")
        let clock = ManualTimeProvider()
        let redaction = RedactionFilter(clock)
        using let secret = redaction.Register("replay")
        let script = mode != "fixture-error"
        let succeeded = mode == "script-success-abort"
        let factory IModelReplayFactory = if script { ScriptedReplayOutcome(hasBody, succeeded) } else { ReplayTransportFactory() }
        using let fetch = EngineFetch(ReplayLaunch(directory, path), clock, _ -> nil, _ -> {},
            buildClient: _ -> throw InvalidOperationException("Unexpected HTTP transport."), replayFactory: factory)
        let key = Key("anthropic")
        using let registry = Registry(key, ProviderConfig{Type: ProviderConfigType("anthropic")})
        using let scriptTurn = if script { ReplayAnthropicTurn(fetch, registry, key) } else { nil }
        let hooks = if script {
            ModelRequestHooks(Dispatch: (context TurnAttemptContext, attempt ProviderAttempt, token CancellationToken) ->
                scriptTurn!!.ReplayProxy!!.DispatchAsync(scriptTurn!!, attempt, context, token))
        } else { nil }
        let client = ProviderModelClient(_ -> ReplayAnthropicTurn(fetch, registry, key),
            _ -> JsonElement.Parse("{\"messages\":[{\"role\":\"user\",\"content\":\"Run the example\"}]}"), nil, hooks)
        using let events = SessionEventCore(RegistryKey.Issue("replay-failure"), RecursiveReadWriteLock.CreateSessionLock(clock),
            clock, () -> true, redaction: redaction)
        using let cancellation = SessionTurnCancellation()
        using let run = cancellation.BeginRun()
        let abortOnUsage = succeeded || mode == "script-abort"
        using let listener = events.Listen(record -> {
            if abortOnUsage && record.Type == "assistant.usage" { run.RequestCancellation() }
        })
        let work = TurnRunWork(ScriptedModelClient.Config(), client, ContinuationState(RetryBudgetRemaining: false))
        let result = await TurnLoopDriver(events, cancellation, clock).RunAsync(work, run).WaitAsync(TestLiveness.Watchdog)
        let failure = Assert.IsType[RunResult.Failed](result)
        if abortOnUsage { Assert.IsType[FailedRun.AbortedRun](failure.Failure) }
        else { Assert.IsType[AttemptOutcome.ApiError](failure.Failure.LastAttempt) }
        let records = events.TailEphemeral()
        if succeeded {
            Assert.DoesNotContain(records, item -> item.Type == "model.call_failure")
        } else {
            let diagnostic = Assert.Single(records, item -> item.Type == "model.call_failure").Snapshot().Data
            Assert.Equal("api", diagnostic.GetProperty("failureKind").GetString())
            Assert.Equal(500, diagnostic.GetProperty("statusCode").GetInt32())
            Assert.Equal("replay", diagnostic.GetProperty("responseOrigin").GetString())
            Assert.Equal("top_level", diagnostic.GetProperty("source").GetString())
        }
        if hasBody {
            let usage = Assert.Single(records, item -> item.Type == "assistant.usage").Snapshot().Data
            Assert.Equal("replay", usage.GetProperty("responseOrigin").GetString())
            Assert.Equal(!succeeded, usage.TryGetProperty("partial", out let partial) && partial.GetBoolean())
        } else {
            Assert.DoesNotContain(records, item -> item.Type == "assistant.usage")
        }
        await events.EmitShutdownAsync(clock.GetUtcNow(), "routine", "replay-test")
        let shutdown = Assert.Single(events.Read(nil, 100), item -> item.Type == "session.shutdown").Snapshot().Data
        Assert.Empty(shutdown.GetProperty("modelMetrics").EnumerateObject())
    }

    private sealed class ScriptedReplayOutcome(hasBody bool, succeeded bool) : IModelReplayFactory {
        public prop FeatureId string -> "replay"

        public func Create(launch LaunchConfiguration, redaction RedactionFilter) Func[ModelReplayRequest, ModelReplayReply?]? ->
            _ -> ModelReplayReply(if succeeded { 200 } else { 500 }, ImmutableDictionary[string, []string].Empty,
                if succeeded { File.ReadAllBytes(Path.Combine(AppContext.BaseDirectory, "AnthropicStreams", "text.sse")) }
                else if hasBody { Encoding.UTF8.GetBytes("{\"error\":{\"message\":\"Script error\"}}") }
                else { Array.Empty[uint8]() })
    }

    @Fact
    public async func ReplayMissEmitsExactTerminalErrorWithoutRetry() Task {
        using let directory = TestTempDirectory()
        let clock = ManualTimeProvider()
        let handler = CaptureHandler()
        using let fetch = EngineFetch(ReplayLaunch(directory), clock, _ -> nil, _ -> {},
            buildClient: _ -> HttpMessageInvoker(handler),
            replayFactory: FeatureRegistrationCatalog.CreateRegistry().ModelReplay.Lookup().Provider)
        let key = Key("anthropic")
        using let registry = Registry(key, ProviderConfig{Type: ProviderConfigType("anthropic")})
        var dispatches = 0
        let hooks = ModelRequestHooks(Observe: (step ModelRequestStep) -> {
            if step == ModelRequestStep.Dispatch { dispatches++ }
        })
        let client = ProviderModelClient((_ TurnAttemptContext) -> ReplayAnthropicTurn(fetch, registry, key),
            _ -> JsonElement.Parse("{\"messages\":[{\"role\":\"user\",\"content\":\"A different request\"}]}"), nil, hooks)
        using let events = SessionEventCore(RegistryKey.Issue("replay-miss"), RecursiveReadWriteLock.CreateSessionLock(clock), clock, () -> true)
        using let cancellation = SessionTurnCancellation()
        using let run = cancellation.BeginRun()
        let pending = TurnLoopDriver(events, cancellation, clock).RunAsync(
            TurnRunWork(ScriptedModelClient.Config(), client, ContinuationState()), run)
        let result = await pending.WaitAsync(TestLiveness.Watchdog)
        let failure = Assert.IsType[RunResult.Failed](result)
        let attempt = Assert.IsType[AttemptOutcome.NonRetryableError](failure.Failure.LastAttempt)
        Assert.Equal(TransportFailureKind.Configuration, attempt.Transport!!.Kind)
        let records = events.Read(nil, 100)
        let data = Assert.Single(records, item -> item.Type == "session.error").Snapshot().Data
        let expected = "Replay miss: no recorded reply matches this model request."
        Assert.Equal(expected, InterfaceStrings.Format(StringKeys.S16_001))
        Assert.Equal(expected, data.GetProperty("message").GetString())
        Assert.Equal("replay", data.GetProperty("errorType").GetString())
        Assert.DoesNotContain(records, item -> item.Type == "assistant.turn_retry")
        Assert.DoesNotContain(events.TailEphemeral(), item -> item.Type is ("assistant.usage" or "model.call_failure" or "assistant.turn_retry"))
        Assert.Equal(1, dispatches)
        Assert.Equal(0, handler.Attempts)
    }

    @Theory
    @InlineData(ReplayMode.Replay)
    @InlineData(ReplayMode.Record)
    @InlineData(ReplayMode.Rerecord)
    public async func ReplayRefusesNonTransportProviderInEveryMode(mode ReplayMode) Task {
        let clock = ManualTimeProvider()
        let launch = LaunchConfiguration(replayRecordingPath: "recording.galaxy-replay.yaml", replayMode: mode)
        using let fetch = EngineFetch(launch, clock, _ -> nil, _ -> {},
            buildClient: _ -> throw InvalidOperationException("Unexpected HTTP transport."))
        let config = ProviderConfiguration.Validate(ProviderConfig{Type: ProviderConfigType("anthropic"),
            ProviderName: "test-backend", BaseUrl: "https://provider.invalid"}, RedactionFilter(clock), _ -> {})
        using let registry = ProviderRegistry([]ProviderInstance{ProviderInstance("fixture", config, usesModelTransport: false)})
        let client = ProviderModelClient(_ -> ReplayAnthropicTurn(fetch, registry, Key("anthropic")),
            _ -> throw InvalidOperationException("Unexpected model request."))
        using let events = SessionEventCore(RegistryKey.Issue("replay-unsupported"), RecursiveReadWriteLock.CreateSessionLock(clock), clock, () -> true)
        using let cancellation = SessionTurnCancellation()
        using let run = cancellation.BeginRun()
        let result = await TurnLoopDriver(events, cancellation, clock).RunAsync(
            TurnRunWork(ScriptedModelClient.Config(), client, ContinuationState()), run)
        Assert.IsType[RunResult.Failed](result)
        let data = Assert.Single(events.Read(nil, 100), item -> item.Type == "session.error").Snapshot().Data
        Assert.Equal("replay", data.GetProperty("errorType").GetString())
        let kind = InterfaceStrings.Format(StringKeys.S16_002, 3, []StringSlot{StringSlot("name value", "test-backend")})
        let expected = "Replay does not support model calls through provider 'test-backend'."
        Assert.Equal(expected, InterfaceStrings.Format(StringKeys.S16_002, []StringSlot{StringSlot("kind", kind)}))
        Assert.Equal(expected, data.GetProperty("message").GetString())
        let report = fetch.ReplayRun!!.Finish()
        Assert.Equal(1, report.GetProperty("refused").GetInt64())
        Assert.Equal(0, report.GetProperty("misses").GetArrayLength())
        let late = Assert.Throws[ModelReplayFailure](() -> { using let _ = ReplayAnthropicTurn(fetch, registry, Key("anthropic")) })
        Assert.Equal(InterfaceStrings.Format(StringKeys.S16_001), late.Message)
        Assert.Equal(report.GetRawText(), fetch.ReplayRun!!.Finish().GetRawText())
    }

    @Theory
    @InlineData(false, 0)
    @InlineData(true, 1)
    public async func ReplayCountsNonTransportRefusalOnlyAfterAModelCall(attempt bool, expected int64) Task {
        let clock = ManualTimeProvider()
        let process = ProcessScope(FeatureRegistrationCatalog.CreateRegistry())
        await using let engine = process.OpenEngine(LaunchConfiguration(replayRecordingPath: "recording.galaxy-replay.yaml"),
            clock: clock)
        let defaults = engine.OpenSession(CancellationToken.None, suppressStart: true)
        let config = ProviderConfiguration.Validate(ProviderConfig{Type: ProviderConfigType("anthropic"),
            ProviderName: "test-backend", BaseUrl: "https://provider.invalid"}, process.Redaction, _ -> {})
        let provider = ProviderInstance("fixture", config, usesModelTransport: false)
        let registry = ProviderRegistry([]ProviderInstance{provider})
        let selection = ModelSelection.Resolve(process.Catalog, true, sessionModel: "claude-sonnet-4.6", singleProvider: provider)
        let id = "refusal-descriptor"
        await using let session = SessionScope(engine, defaults.FeatureFlags, CancellationToken.None, JsonElement(),
            nil, id, id, nil, defaults.Settings, defaults.Repository, defaults.TurnLoop, registry, selection)
        let route = engine.Routes.Reserve(session, clock.GetUtcNow(), SessionRouteMetadata(), nil, nil, LargeOutputConfig())
        session.Route = route
        let descriptor = SessionCreatePlan.Describe(route)
        Assert.Equal(id, descriptor.GetProperty("sessionId").GetString())
        Assert.False(descriptor.GetProperty("sessionConfiguration").TryGetProperty("effectiveSampling", out _))

        if attempt {
            let client = ProviderModelClient(_ -> engine.Fetch.CreateProviderTurn(registry, selection, SessionRunDriver.Converter),
                _ -> throw InvalidOperationException("Unexpected model request."))
            using let events = SessionEventCore(RegistryKey.Issue("replay-call"), RecursiveReadWriteLock.CreateSessionLock(clock),
                clock, () -> true)
            using let cancellation = SessionTurnCancellation()
            using let run = cancellation.BeginRun()
            let result = await TurnLoopDriver(events, cancellation, clock).RunAsync(
                TurnRunWork(ScriptedModelClient.Config(), client, ContinuationState()), run)
            Assert.IsType[RunResult.Failed](result)
            let error = Assert.Single(events.Read(nil, 100), item -> item.Type == "session.error").Snapshot().Data
            Assert.Equal("replay", error.GetProperty("errorType").GetString())
        }
        Assert.Equal(expected, engine.Fetch.ReplayRun!!.Finish().GetProperty("refused").GetInt64())
    }

    private func ReplayLaunch(directory TestTempDirectory, recordingPath string? = nil) LaunchConfiguration {
        let recording = recordingPath ?? Path.Combine(AppContext.BaseDirectory, "one-turn-anthropic.galaxy-replay.yaml")
        let (launch, error, _) = LaunchArguments.Parse([]string{"--data-dir",
            WrapperArgumentTests.PrivateDataDirectory(directory), "--replay", recording, "--offline"})
        Assert.Null(error)
        return launch!!
    }

    private func ReplayAnthropicTurn(fetch EngineFetch, registry ProviderRegistry, key ProviderKey) ProviderTurn ->
        fetch.CreateProviderTurn(registry, key, "fixture/claude-sonnet-4-5", "claude-sonnet-4-5", "claude-sonnet-4-5",
            nil, _ -> AnthropicConverter(_ -> throw NotSupportedException()))

    @Fact
    public async func RecordAllowsLiveProviderAttempt() Task {
        let launch = LaunchConfiguration(replayRecordingPath: "recording.json", replayMode: ReplayMode.Record)
        let handler = CaptureHandler()
        using let fetch = EngineFetch(launch, TimeProvider.System, _ -> nil, _ -> {},
            buildClient: _ -> HttpMessageInvoker(handler))
        let key = Key("anthropic")
        using let registry = Registry(key, ProviderConfig{Type: ProviderConfigType("anthropic")})
        using let turn = Turn(fetch, registry, key, fixtureAgent)
        let attempt = turn.PrepareAttempt(JsonElement.Parse("{}"))
        using let response = await attempt.OpenAsync(CancellationToken.None)
        Assert.Equal(200, response.Status)
        let _ = Assert.Single(handler.Requests)
    }

    @Fact
    public func DispatchMatrixRefusesAllOtherPairs() {
        for kind in Enum.GetValues[ProviderKind]() {
            for family in []string?{ClientKind.Chat, ClientKind.Anthropic, ClientKind.Responses,
                                    ClientKind.WebSocketResponses, ClientKind.Interactions, nil} {
                for transport in []string{"http", "websockets"} {
                    let binding = ProviderBinding("fixture", kind, "", transport)
                    if transport == "http" && kind == ProviderKind.OpenAi && family == ClientKind.Chat {
                        let row = ProviderDispatcher.Require(binding, family)
                        Assert.Equal("/chat/completions", row.Endpoint.Path)
                        Assert.Equal("Authorization", row.ApiKeyHeader)
                    } else if transport == "http" && kind == ProviderKind.Anthropic && family == ClientKind.Anthropic {
                        let row = ProviderDispatcher.Require(binding, family)
                        Assert.Equal("/v1/messages", row.Endpoint.Path)
                        Assert.Equal("x-api-key", row.ApiKeyHeader)
                    } else {
                        let _ = Assert.Throws[ProviderHttpConfigurationException](() -> {
                            let _ = ProviderDispatcher.Require(binding, family)
                        })
                    }
                }
            }
        }
    }

    @Theory
    @InlineData("openai", "/chat/completions")
    @InlineData("anthropic", "/v1/messages")
    public async func RequestHeadersMatchGolden(type string, path string) Task {
        let handler = CaptureHandler()
        using let fetch = FixtureFetch(handler)
        let credentialHeader = if type == "openai" { "Authorization" } else { "x-api-key" }
        let configured = Dictionary[string, string]{
            ["X-Example"] = "configured", ["aCcEpT"] = "application/fixture",
            ["CoNtEnT-lEnGtH"] = "bogus", ["Content-TYPE"] = "application/fixture",
            ["x-ReQuEsT-Id"] = "configured-id", [credentialHeader.ToUpperInvariant()] = "configured-credential",
            ["x-stainless-lang"] = "forbidden", ["TRACEPARENT"] = "forbidden"
        }
        if type == "anthropic" {
            configured.Add("Anthropic-Version", "2026-10-21")
            configured.Add("Anthropic-Beta", "mid-conversation-tool-changes-2026-07-01")
        }
        let config = ProviderConfig{
            Type: ProviderConfigType(type), BaseUrl: "https://provider.invalid/prefix/?deployment=fixture",
            ApiKey: "fixture-key", BearerToken: if type == "openai" { "fixture-token" } else { nil },
            Headers: configured
        }
        let warnings = List[string]()
        let key = Key(type)
        using let registry = Registry(key, config, warnings.Add)
        let owned = []string{"Accept", "Content-Length", "Content-Type", "X-Request-Id", credentialHeader}
        Assert.Equal(owned.Length, warnings.Count)
        for name in owned {
            Assert.Contains("Provider headers conflict with runtime-owned header \"$name\"; configured value ignored.", warnings)
        }
        warnings.Clear()
        let agent = if type == "openai" { fixtureAgent } else { ProviderUserAgent("1.2.3", nil, "test-platform", "11.0", nil) }
        using let turn = Turn(fetch, registry, key, agent)
        let extras = []FetchHeader{FetchHeader("x-example", "request"),
            FetchHeader("Editor-Version", "forbidden"), FetchHeader("Editor-Plugin-Version", "forbidden"),
            FetchHeader("X-Goog-Api-Client", "forbidden"), FetchHeader("TrAcEsTaTe", "forbidden"),
            FetchHeader("Copilot-Integration-Id", "forbidden"), FetchHeader("X-Request-ID", "not-the-attempt-id"),
            FetchHeader("Accept", "application/fixture"), FetchHeader("content-length", "bogus"),
            FetchHeader("content-TYPE", "application/fixture"),
            FetchHeader(credentialHeader.ToUpperInvariant(), "per-call")}
        let attempt = turn.PrepareAttempt(JsonElement.Parse("{\"stream\":true}"),
            if type == "anthropic" { extras.Append(FetchHeader("authorization", "per-call"))
                .Append(FetchHeader("anthropic-version", "2026-10-21"))
                .Append(FetchHeader("anthropic-beta", "mid-conversation-tool-changes-2026-07-01")) } else { extras.AsEnumerable() })
        Assert.Equal(owned.Length, warnings.Count)
        for name in owned {
            Assert.Contains("Provider request header \"$name\" conflicts with a runtime-owned header and was dropped.", warnings)
        }
        using let response = await attempt.OpenAsync(CancellationToken.None)
        Assert.Equal(200, response.Status)
        Assert.Equal("POST", attempt.Method.Method)
        Assert.Equal("https://provider.invalid/prefix$path?deployment=fixture", attempt.Url.AbsoluteUri)
        Assert.Equal(path, attempt.Metadata.ApiEndpoint)
        Assert.Equal("http", attempt.Metadata.Transport)
        let observed = Assert.Single(handler.Requests)
        Assert.Equal(attempt.Method, observed.Method)
        Assert.Equal(attempt.Url, observed.Url)
        Assert.Equal(attempt.Metadata.RequestId, observed.Headers["x-request-id"])
        observed.Headers["x-request-id"] = "<request-id>"
        let lines = observed.Headers.OrderBy(pair -> pair.Key, StringComparer.Ordinal).Select(pair -> pair.Key + ": " + pair.Value)
        let actual = "$type\n" + string.Join("\n", lines) + "\n"
        let golden = File.ReadAllText(Path.Combine(AppContext.BaseDirectory, "provider-headers.golden.txt")).ReplaceLineEndings("\n")
        let start = golden.IndexOf("$type\n", StringComparison.Ordinal)
        let end = golden.IndexOf("\n\n", start, StringComparison.Ordinal)
        Assert.Equal(if end < 0 { golden.Substring(start) } else { golden.Substring(start, end - start + 1) }, actual)
    }

    @Fact
    public async func SessionsOwnTheirCredentialsAndTurnsReleaseClients() Task {
        let handler = CaptureHandler()
        using let fetch = FixtureFetch(handler)
        let key = ProviderKey("openai", ProviderKind.OpenAi)
        let process = ProcessScope(FeatureRegistrationCatalog.CreateRegistry())
        Assert.True(process.Logging.TryRegisterHostSink())
        await using let engine = process.OpenEngine(LaunchConfiguration(), captureHostLogs: true)
        await using let first = engine.OpenSession(CancellationToken.None,
            sessionOptions: JsonElement.Parse("{\"model\":\"gpt-6.1-sol\",\"provider\":{\"apiKey\":\"first\",\"baseUrl\":\"https://api.openai.com/v1\"}}"),
            suppressStart: true)
        await using let second = engine.OpenSession(CancellationToken.None,
            sessionOptions: JsonElement.Parse("{\"model\":\"gpt-6.1-sol\",\"provider\":{\"apiKey\":\"second\"," +
                "\"baseUrl\":\"https://custom.invalid\",\"modelId\":\"declared-model\",\"maxPromptTokens\":1}}"),
            suppressStart: true)
        let wrongKind = ProviderKey(key.Id, ProviderKind.Anthropic)
        let _ = Assert.Throws[ProviderHttpConfigurationException](() -> {
            using let ignored = Turn(fetch, first.Providers, wrongKind, fixtureAgent)
        })
        Assert.Empty(handler.Requests)
        Assert.Null(first.Providers.Resolve(key).Configuration.DeclaredModelId)
        Assert.Equal("declared-model", second.Providers.Resolve(key).Configuration.DeclaredModelId)
        using let one = Turn(fetch, first.Providers, key, fixtureAgent, "gpt-6.1-sol")
        Assert.Equal("gpt-6.1-sol", one.Model.WireModel)
        using let two = Turn(fetch, second.Providers, key, fixtureAgent)
        Assert.NotSame(one.Client, two.Client)
        let a = one.PrepareAttempt(JsonElement.Parse("{}"), []FetchHeader{FetchHeader("Authorization", "unlogged-extra")})
        Assert.True(engine.HostEvents.LogRecords!!.TryRead(out let record))
        Assert.Equal(first.PublicId, record.Payload.GetProperty("sessionId").GetString())
        Assert.Equal("Provider request header \"Authorization\" conflicts with a runtime-owned header and was dropped.",
            record.Payload.GetProperty("message").GetString())
        Assert.DoesNotContain("unlogged-extra", record.Payload.GetRawText())
        let b = two.PrepareAttempt(JsonElement.Parse("{}"))
        let unsent = one.PrepareAttempt(JsonElement.Parse("{}"))
        using let responseA = await a.OpenAsync(CancellationToken.None)
        using let responseB = await b.OpenAsync(CancellationToken.None)
        Assert.Equal("Bearer first", handler.Requests[0].Headers["authorization"])
        Assert.Equal("Bearer second", handler.Requests[1].Headers["authorization"])
        Assert.NotEqual(a.Metadata.CallId, b.Metadata.CallId)
        one.Dispose()
        Assert.Null(one.Client)
        let _ = Assert.Throws[ObjectDisposedException](() -> { let _ = one.PrepareAttempt(JsonElement.Parse("{}")) })
        let _ = Assert.Throws[ObjectDisposedException](() -> { let _ = unsent.OpenAsync(CancellationToken.None) })
        Assert.Equal(2, handler.Requests.Count)
        Assert.NotNull(two.Client)
    }

    @Theory
    @InlineData("{\"type\":\"function\",\"function\":{\"name\":\"enabled\"}}")
    @InlineData("\"required\"")
    public async func AttemptsUseFreshIdsAndApplyChatRules(choice string) Task {
        let handler = CaptureHandler()
        using let fetch = FixtureFetch(handler)
        let key = Key("openai")
        using let registry = Registry(key, ProviderConfig{})
        using let turn = Turn(fetch, registry, key, fixtureAgent, "o3-mini")
        let request = JsonElement.Parse("{\"temperature\":1,\"messages\":[" +
            "{\"role\":\"assistant\",\"reasoning_content\":\"reasoning only\"}," +
            "{\"role\":\"assistant\",\"content\":null,\"tool_calls\":[]}," +
            "{\"role\":\"assistant\",\"content\":null,\"tool_calls\":[{\"id\":\"call\"}]}]," +
            "\"tools\":[{\"type\":\"function\",\"function\":{\"name\":\"enabled\"}}," +
            "{\"type\":\"function\",\"function\":{\"name\":\"disabled\"}}]," +
            "\"tool_choice\":" + choice + "}")
        let allowed = HashSet[string](StringComparer.Ordinal){"enabled"}
        let first = turn.PrepareAttempt(request, allowedTools: allowed)
        let retry = turn.PrepareAttempt(request, allowedTools: allowed)
        using let initial = await first.OpenAsync(CancellationToken.None)
        using let repeated = await retry.OpenAsync(CancellationToken.None)
        Assert.NotEqual(first.Metadata.RequestId, retry.Metadata.RequestId)
        Assert.NotEqual(first.Metadata.CorrelationId, retry.Metadata.CorrelationId)
        Assert.Equal(first.Metadata.CallId, retry.Metadata.CallId)
        Assert.Equal(first.Metadata.RequestId, handler.Requests[0].Headers["x-request-id"])
        Assert.Equal(retry.Metadata.RequestId, handler.Requests[1].Headers["x-request-id"])
        Assert.Equal("text/event-stream", handler.Requests[0].Headers["accept"])
        let body = JsonElement.Parse(handler.Requests[0].Body)
        Assert.True(body.GetProperty("stream").GetBoolean())
        Assert.Equal(42, body.GetProperty("max_completion_tokens").GetInt32())
        Assert.False(body.TryGetProperty("max_tokens", out _))
        Assert.False(body.TryGetProperty("temperature", out _))
        Assert.Equal(request.GetProperty("tool_choice").GetRawText(), body.GetProperty("tool_choice").GetRawText())
        Assert.Equal("", body.GetProperty("messages")[0].GetProperty("content").GetString())
        Assert.Equal("", body.GetProperty("messages")[1].GetProperty("content").GetString())
        Assert.Equal(JsonValueKind.Null, body.GetProperty("messages")[2].GetProperty("content").ValueKind)
        Assert.Equal("enabled", Assert.Single(body.GetProperty("tools").EnumerateArray()).GetProperty("function").GetProperty("name").GetString())
    }

    @Theory
    @InlineData("{\"tool_choice\":\"required\"}", nil)
    @InlineData("{\"tool_choice\":\"required\",\"tools\":[{\"function\":{\"name\":\"disabled\"}}]}", "enabled")
    @InlineData("{\"tool_choice\":{\"function\":{\"name\":\"disabled\"}},\"tools\":[{\"function\":{\"name\":\"enabled\"}},{\"function\":{\"name\":\"disabled\"}}]}", "enabled")
    @InlineData("{\"tool_choice\":{\"type\":\"function\",\"function\":{\"name\":\"render\"}},\"tools\":[{\"type\":\"custom\",\"custom\":{\"name\":\"render\"}}]}", nil)
    @InlineData("{\"tool_choice\":{\"type\":\"custom\",\"name\":\"render\"},\"tools\":[{\"type\":\"function\",\"name\":\"render\"}]}", "render")
    @InlineData("{\"tool_choice\":{\"type\":\"allowed_tools\",\"allowed_tools\":{\"mode\":\"required\",\"tools\":[{\"type\":\"function\",\"function\":{\"name\":\"read\"}}]}},\"tools\":[{\"function\":{\"name\":\"read\"}},{\"function\":{\"name\":\"write\"}}]}", "write")
    @InlineData("{\"tool_choice\":{\"type\":\"allowed_tools\",\"mode\":\"required\",\"tools\":[{\"type\":\"function\",\"name\":\"read\"}]},\"tools\":[{\"function\":{\"name\":\"read\"}},{\"function\":{\"name\":\"write\"}}]}", "write")
    @InlineData("{\"tool_choice\":\"required\",\"tools\":[{\"type\":\"tool_search\",\"execution\":\"client\"}]}", nil)
    @InlineData("{\"tool_choice\":{\"type\":\"web_search\",\"name\":\"web_search\"},\"tools\":[{\"type\":\"function\",\"name\":\"write\"}]}", nil)
    @InlineData("{\"tool_choice\":\"required\",\"tools\":[{\"function\":{\"name\":\"read\"},\"defer_loading\":true}]}", nil)
    @InlineData("{\"tool_choice\":{\"function\":{\"name\":\"read\"}},\"tools\":[{\"function\":{\"name\":\"read\"},\"defer_loading\":true},{\"function\":{\"name\":\"write\"}}]}", nil)
    public async func UnavailableForcedToolFailsBeforeOmission(json string, allowedName string?) Task {
        let handler = CaptureHandler()
        using let fetch = FixtureFetch(handler)
        let key = Key("openai")
        using let registry = Registry(key, ProviderConfig{})
        let converter = RecordingConverter()
        using let turn = fetch.CreateProviderTurn(registry, key, "fixture/model", "model", "model", 42.0,
            _ -> converter, userAgent: fixtureAgent)
        let request = JsonElement.Parse(json)
        let allowed = if allowedName != nil { HashSet[string](StringComparer.Ordinal){allowedName} } else { nil }
        let error = Assert.Throws[ProviderHttpConfigurationException](() -> {
            let _ = turn.PrepareAttempt(request, allowedTools: allowed)
        })
        let expected = InterfaceStrings.Format(StringKeys.S06_093)
        Assert.Equal("The selected model and available tools cannot satisfy the required tool choice.", expected)
        Assert.Equal(expected, error.Message)
        Assert.Empty(converter.RequestOptions)
        if allowed == nil {
            let client = ProviderModelClient(_ -> Turn(fetch, registry, key, fixtureAgent), _ -> request, FailingReader())
            let result = await client.AttemptAsync(ModelContext(), _ -> ValueTask.CompletedTask, CancellationToken.None)
            let outcome = Assert.IsType[AttemptOutcome.NonRetryableError](result.Outcome)
            Assert.Equal("configuration_failure", outcome.ResultClass)
            Assert.Equal(expected, outcome.Message)
        }
        Assert.Equal(0, handler.Attempts)
    }

    @Theory
    @InlineData("{\"type\":\"custom\",\"custom\":{\"name\":\"render\"}}", "{\"type\":\"tool\",\"name\":\"render\"}", false, false)
    @InlineData("{\"type\":\"tool\",\"name\":\"render\"}", "{\"type\":\"tool\",\"name\":\"render\"}", true, true)
    @InlineData("\"required\"", "\"required\"", true, false)
    @InlineData("\"required\"", "{\"type\":\"any\"}", true, true)
    public async func AnthropicChecksCanonicalKindAndFinalChoiceSyntax(choice string, converted string,
                                                                       converts bool, succeeds bool) Task {
        let handler = CaptureHandler()
        using let fetch = FixtureFetch(handler)
        let key = Key("anthropic")
        using let registry = Registry(key, ProviderConfig{Type: ProviderConfigType("anthropic"), ApiKey: "fixture"})
        let request = JsonElement.Parse("{\"tools\":[{\"type\":\"function\",\"function\":{\"name\":\"render\"}}],\"tool_choice\":$choice}")
        let wire = JsonElement.Parse("{\"tools\":[{\"name\":\"render\"}],\"tool_choice\":$converted}")
        let converter = RecordingConverter((_ JsonElement) -> wire)
        using let turn = fetch.CreateProviderTurn(registry, key, "fixture/model", "model", "model", 42.0,
            _ -> converter, userAgent: fixtureAgent)
        if succeeds {
            let attempt = turn.PrepareAttempt(request)
            using let response = await attempt.OpenAsync(CancellationToken.None)
            let body = JsonElement.Parse(Assert.Single(handler.Requests).Body)
            Assert.Equal(converted, body.GetProperty("tool_choice").GetRawText())
        } else {
            let error = Assert.Throws[ProviderHttpConfigurationException](() -> { let _ = turn.PrepareAttempt(request) })
            Assert.Equal(InterfaceStrings.Format(StringKeys.S06_093), error.Message)
            Assert.Equal(0, handler.Attempts)
        }
        Assert.Equal(if converts { 1 } else { 0 }, converter.RequestOptions.Count)
    }

    @Theory
    @InlineData("claude-fable-5.1", "fixture-deployment")
    @InlineData("claude-fable-5-1", "fixture-deployment")
    @InlineData("claude-fable-5.2", "fixture-deployment")
    @InlineData("claude-fable-5-2", "fixture-deployment")
    @InlineData("claude-fable-5-2-20261130", "fixture-deployment")
    @InlineData("claude-opus-5.5", "fixture-deployment")
    @InlineData("claude-opus-5-5", "fixture-deployment")
    @InlineData("claude-opus-5.5-20261130", "fixture-deployment")
    @InlineData("claude-opus-5.6", "fixture-deployment")
    @InlineData("claude-opus-5-6", "fixture-deployment")
    @InlineData("claude-sonnet-5.5", "fixture-deployment")
    @InlineData("claude-sonnet-5-5", "fixture-deployment")
    @InlineData("claude-sonnet-5.6", "fixture-deployment")
    @InlineData("claude-sonnet-5-6", "fixture-deployment")
    @InlineData("claude-sonnet-4.6", "claude-sonnet-5-5")
    public async func UnsupportedForcedChoiceFailsLocallyWithoutSending(model string, wireModel string) Task {
        let handler = CaptureHandler()
        using let fetch = FixtureFetch(handler)
        let key = Key("anthropic")
        using let registry = Registry(key, ProviderConfig{Type: ProviderConfigType("anthropic"), ApiKey: "fixture",
            ModelId: model, WireModel: wireModel})
        let converter = RecordingConverter()
        let expected = InterfaceStrings.Format(StringKeys.S06_093)
        for choice in []string{"\"required\"", "{\"type\":\"any\"}", "{\"type\":\"tool\",\"name\":\"read\"}"} {
            let request = JsonElement.Parse("{\"tools\":[{\"name\":\"read\"}],\"tool_choice\":" + choice + "}")
            let client = ProviderModelClient(_ -> fetch.CreateProviderTurn(registry, key, "fixture/" + model, model, model,
                42.0, clientKind -> converter, userAgent: fixtureAgent), _ -> request, FailingReader())
            let result = await client.AttemptAsync(ModelContext(), _ -> ValueTask.CompletedTask, CancellationToken.None)
            let outcome = Assert.IsType[AttemptOutcome.NonRetryableError](result.Outcome)
            Assert.Equal("configuration_failure", outcome.ResultClass)
            Assert.Equal(expected, outcome.Message)
        }
        Assert.Empty(converter.RequestOptions)
        Assert.Equal(0, handler.Attempts)
    }

    @Theory
    @InlineData("claude-fable-5.3", "{\"type\":\"function\",\"function\":{\"name\":\"read\"}}", "{\"type\":\"tool\",\"name\":\"read\"}")
    @InlineData("claude-fable-5.3", "{\"type\":\"custom\",\"custom\":{\"name\":\"render\"}}", "{\"type\":\"tool\",\"name\":\"render\"}")
    @InlineData("claude-fable-5.3", "{\"type\":\"tool\",\"name\":\"read\"}", "{\"type\":\"tool\",\"name\":\"read\"}")
    @InlineData("claude-opus-5.5", "\"auto\"", "{\"type\":\"auto\"}")
    @InlineData("claude-sonnet-5.5", "\"none\"", "{\"type\":\"none\"}")
    public async func SupportedToolChoicesKeepWireMapping(model string, choice string, expected string) Task {
        let handler = CaptureHandler()
        using let fetch = FixtureFetch(handler)
        let key = Key("anthropic")
        using let registry = Registry(key, ProviderConfig{Type: ProviderConfigType("anthropic"), ApiKey: "fixture"})
        using let turn = fetch.CreateProviderTurn(registry, key, "fixture/" + model, model, model, 42.0,
            _ -> AnthropicConverter(_ -> throw NotSupportedException()), userAgent: fixtureAgent)
        for hint in []string{"", ",\"parallel_tool_calls\":true", ",\"parallel_tool_calls\":false"} {
            let request = JsonElement.Parse("{\"tools\":[{\"name\":\"read\"},{\"type\":\"custom\",\"name\":\"render\"}]," +
                "\"tool_choice\":$choice$hint}")
            let attempt = turn.PrepareAttempt(request)
            using let response = await attempt.OpenAsync(CancellationToken.None)
            let body = JsonElement.Parse(handler.Requests[handler.Requests.Count - 1].Body)
            let shape = if hint.EndsWith(":false", StringComparison.Ordinal) && choice != "\"none\"" {
                expected.Substring(0, expected.Length - 1) + ",\"disable_parallel_tool_use\":true}"
            } else { expected }
            Assert.Equal(shape, body.GetProperty("tool_choice").GetRawText())
        }
    }

    @Theory
    @InlineData("\"required\"", "any", "", nil, nil)
    @InlineData("{\"type\":\"function\",\"function\":{\"name\":\"read\"}}", "tool", "", nil, nil)
    @InlineData("\"auto\"", "auto", "", nil, "enabled")
    @InlineData("\"none\"", "none", "", nil, "enabled")
    @InlineData("\"required\"", nil, ",\"thinking\":{\"type\":\"enabled\",\"budget_tokens\":1024}", nil, nil)
    @InlineData("{\"type\":\"tool\",\"name\":\"read\"}", nil, ",\"requestOptions\":{\"thinkingBudget\":1024}", nil, nil)
    @InlineData("\"required\"", nil, ",\"thinkingMode\":true", nil, nil)
    @InlineData("{\"type\":\"tool\",\"name\":\"read\"}", nil, ",\"requestOptions\":{\"thinkingMode\":true}", nil, nil)
    @InlineData("\"required\"", nil, "", "low", nil)
    public async func AnthropicForcedChoiceSuppressesDefaultManualThinkingAndRejectsExplicitRequests(
        choice string, wireChoice string?, controls string, effort string?, thinking string?) Task {
        let handler = CaptureHandler()
        using let fetch = FixtureFetch(handler)
        let key = Key("anthropic")
        let model = if effort == nil { "claude-haiku-4.5" } else { "claude-opus-4.6" }
        using let registry = Registry(key, ProviderConfig{Type: ProviderConfigType("anthropic"), ApiKey: "fixture",
            ModelCapabilities: JsonElement.Parse("{\"supports\":{\"adaptive_thinking\":false}}")})
        using let turn = fetch.CreateProviderTurn(registry, key, "fixture/$model", model, model, nil,
            _ -> AnthropicConverter(_ -> throw NotSupportedException()), userAgent: fixtureAgent)
        let request = JsonElement.Parse("{\"temperature\":0.5,\"max_tokens\":1000,\"tools\":[{\"name\":\"read\"}]," +
            "\"tool_choice\":$choice$controls}")
        let reasoning = ProviderReasoningOptions(ReasoningPolicy.ParseEffort(effort))
        if wireChoice == nil {
            let error = Assert.Throws[ProviderHttpConfigurationException](() -> {
                let _ = turn.PrepareAttempt(request, reasoning: reasoning)
            })
            Assert.Equal(InterfaceStrings.Format(StringKeys.S06_093), error.Message)
            Assert.Equal(0, handler.Attempts)
            return
        }
        using let response = await turn.PrepareAttempt(request, reasoning: reasoning).OpenAsync(CancellationToken.None)
        let body = JsonElement.Parse(Assert.Single(handler.Requests).BodyBytes)
        let selected = body.GetProperty("tool_choice")
        Assert.Equal(wireChoice, ProjectionField.Text(selected, "type"))
        if wireChoice == "tool" { Assert.Equal("read", ProjectionField.Text(selected, "name")) }
        Assert.Equal(thinking, ProjectionField.Text(ProjectionField.Member(body, "thinking"), "type"))
        Assert.Equal(if thinking == nil { 1000 } else { 1025 }, body.GetProperty("max_tokens").GetInt32())
        Assert.Equal(if thinking == nil { 0.5 } else { 1.0 }, body.GetProperty("temperature").GetDouble())
    }

    @Theory
    @InlineData("\"required\"", "{\"tool_choice\":\"required\"}")
    @InlineData("{\"function\":{\"name\":\"read\"}}", "{\"tool_choice\":{\"type\":\"function\",\"function\":{\"name\":\"read\"}},\"tools\":[{\"type\":\"function\",\"function\":{\"name\":\"write\"}}]}")
    @InlineData("{\"function\":{\"name\":\"read\"}}", "{\"tool_choice\":{\"type\":\"function\",\"function\":{\"name\":\"read\"}},\"tools\":[{\"type\":\"custom\",\"custom\":{\"name\":\"read\"}}]}")
    @InlineData("\"required\"", "{\"tool_choice\":\"required\",\"tools\":[{\"type\":\"web_search\"},{\"type\":\"tool_search\"},{\"type\":\"function\",\"function\":{\"name\":\"read\"},\"defer_loading\":true}]}")
    @InlineData("\"required\"", "{\"tool_choice\":\"auto\",\"tools\":[{\"type\":\"function\",\"function\":{\"name\":\"read\"}}]}")
    @InlineData("\"required\"", "{\"tools\":[{\"type\":\"function\",\"function\":{\"name\":\"read\"}}]}")
    public async func ConversionCannotRemoveForcedChoiceOrItsOffer(choice string, wire string) Task {
        let handler = CaptureHandler()
        using let fetch = FixtureFetch(handler)
        let key = Key("openai")
        using let registry = Registry(key, ProviderConfig{})
        let converter = RecordingConverter((_ JsonElement) -> JsonElement.Parse(wire))
        let tools = if choice == "\"required\"" { "[{\"function\":{\"name\":\"read\"}}]" }
                    else { "[{\"function\":{\"name\":\"read\"}},{\"function\":{\"name\":\"write\"}}]" }
        let request = JsonElement.Parse("{\"tools\":" + tools + ",\"tool_choice\":" + choice + "}")
        let client = ProviderModelClient(_ -> fetch.CreateProviderTurn(registry, key, "fixture/model", "model", "model",
            42.0, clientKind -> converter, userAgent: fixtureAgent), _ -> request, FailingReader())
        let result = await client.AttemptAsync(ModelContext(), _ -> ValueTask.CompletedTask, CancellationToken.None)
        let outcome = Assert.IsType[AttemptOutcome.NonRetryableError](result.Outcome)
        Assert.Equal("configuration_failure", outcome.ResultClass)
        Assert.Equal(InterfaceStrings.Format(StringKeys.S06_093), outcome.Message)
        Assert.Single(converter.RequestOptions)
        Assert.Equal(0, handler.Attempts)
    }

    @Theory
    @InlineData(false, "\"required\"", false)
    @InlineData(false, "{\"type\":\"allowed_tools\",\"allowed_tools\":{\"mode\":\"required\",\"tools\":[{\"type\":\"function\",\"function\":{\"name\":\"read\"}},{\"type\":\"function\",\"function\":{\"name\":\"write\"}}]}}", false)
    @InlineData(true, "{\"type\":\"allowed_tools\",\"allowed_tools\":{\"mode\":\"required\",\"tools\":[{\"type\":\"function\",\"name\":\"read\"}]}}", false)
    @InlineData(false, "{\"type\":\"allowed_tools\",\"allowed_tools\":{\"mode\":\"required\",\"tools\":[{\"type\":\"function\",\"function\":{\"name\":\"read\"}}]}}", true)
    @InlineData(true, "{\"type\":\"allowed_tools\",\"allowed_tools\":{\"mode\":\"required\",\"tools\":[{\"type\":\"function\",\"function\":{\"name\":\"read\"}}]}}", true)
    public async func ChatPreservesRequiredToolRestrictions(unrestricted bool, converted string, succeeds bool) Task {
        let handler = CaptureHandler()
        using let fetch = FixtureFetch(handler)
        let key = Key("openai")
        using let registry = Registry(key, ProviderConfig{})
        let tools = "\"tools\":[{\"type\":\"function\",\"function\":{\"name\":\"read\"}}," +
            "{\"type\":\"function\",\"function\":{\"name\":\"write\"}}]"
        let choice = if unrestricted { "\"required\"" } else {
            "{\"type\":\"allowed_tools\",\"allowed_tools\":{\"mode\":\"required\",\"tools\":[{\"type\":\"function\",\"function\":{\"name\":\"read\"}}]}}"
        }
        let request = JsonElement.Parse("{$tools,\"tool_choice\":$choice}")
        let wire = JsonElement.Parse("{$tools,\"tool_choice\":$converted}")
        let converter = RecordingConverter((_ JsonElement) -> wire)
        using let turn = fetch.CreateProviderTurn(registry, key, "fixture/model", "model", "model", 42.0,
            _ -> converter, userAgent: fixtureAgent)
        if succeeds {
            let attempt = turn.PrepareAttempt(request)
            using let response = await attempt.OpenAsync(CancellationToken.None)
            let body = JsonElement.Parse(Assert.Single(handler.Requests).Body)
            Assert.Equal(converted, body.GetProperty("tool_choice").GetRawText())
        } else {
            let error = Assert.Throws[ProviderHttpConfigurationException](() -> { let _ = turn.PrepareAttempt(request) })
            Assert.Equal(InterfaceStrings.Format(StringKeys.S06_093), error.Message)
            Assert.Equal(0, handler.Attempts)
        }
        Assert.Single(converter.RequestOptions)
    }

    @Theory
    @InlineData("\"required\"", "\"auto\"")
    @InlineData("\"required\"", nil)
    @InlineData("{\"type\":\"function\",\"name\":\"read\"}", "{\"type\":\"function\",\"name\":\"write\"}")
    @InlineData("{\"type\":\"function\",\"name\":\"read\"}", "{\"type\":\"custom\",\"name\":\"read\"}")
    @InlineData("\"required\"", "{\"type\":\"allowed_tools\",\"mode\":\"auto\",\"tools\":[{\"type\":\"function\",\"name\":\"read\"}]}")
    @InlineData("\"required\"", "{\"type\":\"allowed_tools\",\"mode\":\"required\",\"tools\":[{\"type\":\"custom\",\"name\":\"write\"}]}")
    public async func ResponsesRejectsChangedOrOmittedForcedChoice(choice string, convertedChoice string?) Task {
        let tools = "\"tools\":[{\"type\":\"function\",\"name\":\"read\"},{\"type\":\"function\",\"name\":\"write\"}," +
            "{\"type\":\"custom\",\"name\":\"read\"}]"
        let request = JsonElement.Parse("{$tools,\"tool_choice\":$choice}")
        let convertedField = if convertedChoice != nil { ",\"tool_choice\":$convertedChoice" } else { "" }
        let wire = JsonElement.Parse("{" + tools + convertedField + "}")
        for route in []string{ClientKind.Responses, ClientKind.WebSocketResponses} {
            let handler = CaptureHandler()
            using let fetch = FixtureFetch(handler)
            let key = Key("openai")
            using let registry = Registry(key, ProviderConfig{})
            let converter = RecordingConverter((_ JsonElement) -> wire)
            let client = ProviderModelClient(_ -> ResponsesTurn(fetch, registry, key, converter, route),
                _ -> request, FailingReader())
            let result = await client.AttemptAsync(ModelContext(), _ -> ValueTask.CompletedTask, CancellationToken.None)
            let error = Assert.IsType[AttemptOutcome.NonRetryableError](result.Outcome)
            Assert.Equal("configuration_failure", error.ResultClass)
            Assert.Equal(InterfaceStrings.Format(StringKeys.S06_093), error.Message)
            Assert.Single(converter.RequestOptions)
            Assert.Equal(0, handler.Attempts)
        }
    }

    @Theory
    @InlineData("\"required\"", "\"required\"", false)
    @InlineData("\"required\"", "{\"type\":\"allowed_tools\",\"mode\":\"required\",\"tools\":[{\"type\":\"function\",\"name\":\"read\"}]}", false)
    @InlineData("{\"function\":{\"name\":\"read\"}}", "{\"type\":\"function\",\"name\":\"read\"}", true)
    @InlineData("{\"type\":\"allowed_tools\",\"mode\":\"required\",\"tools\":[{\"type\":\"function\",\"name\":\"read\"}]}", "{\"type\":\"allowed_tools\",\"mode\":\"required\",\"tools\":[{\"type\":\"function\",\"name\":\"read\"}]}", false)
    public async func ResponsesPreservesEquivalentForcedChoice(choice string, convertedChoice string, namespaced bool) Task {
        let request = JsonElement.Parse("{\"tools\":[{\"function\":{\"name\":\"read\"}}],\"tool_choice\":$choice}")
        let definition = "{\"type\":\"function\",\"name\":\"read\",\"allowed_callers\":[\"programmatic\",\"direct\"]}"
        let tool = if namespaced { "{\"type\":\"namespace\",\"name\":\"files\",\"tools\":[$definition]}" } else { definition }
        let wire = JsonElement.Parse("{\"tools\":[$tool],\"tool_choice\":$convertedChoice}")
        for route in []string{ClientKind.Responses, ClientKind.WebSocketResponses} {
            let handler = CaptureHandler()
            using let fetch = FixtureFetch(handler)
            let key = Key("openai")
            using let registry = Registry(key, ProviderConfig{})
            let converter = RecordingConverter((_ JsonElement) -> wire)
            using let turn = ResponsesTurn(fetch, registry, key, converter, route)
            let attempt = turn.PrepareAttempt(request)
            using let response = await attempt.OpenAsync(CancellationToken.None)
            let body = JsonElement.Parse(Assert.Single(handler.Requests).Body)
            Assert.Equal(convertedChoice, body.GetProperty("tool_choice").GetRawText())
        }
    }

    @Theory
    @InlineData("\"required\"", "{\"type\":\"function\",\"function\":{\"name\":\"read\"}}")
    @InlineData("{\"type\":\"function\",\"name\":\"read\"}", "{\"type\":\"namespace\",\"name\":\"files\",\"tools\":[{\"type\":\"function\",\"function\":{\"name\":\"read\"}}]}")
    @InlineData("\"required\"", "{\"type\":\"function\",\"name\":\"read\",\"allowed_callers\":[\"programmatic\"]}")
    @InlineData("{\"type\":\"custom\",\"name\":\"read\"}", "{\"type\":\"namespace\",\"name\":\"files\",\"tools\":[{\"type\":\"custom\",\"name\":\"read\",\"allowed_callers\":[\"programmatic\"]}]}")
    public func ResponsesRequiresDirectCallableWireShapes(choice string, definition string) {
        let request = JsonElement.Parse("{\"tools\":[{\"type\":\"function\",\"name\":\"read\"},{\"type\":\"custom\",\"name\":\"read\"}],\"tool_choice\":$choice}")
        let wire = JsonElement.Parse("{\"tools\":[$definition],\"tool_choice\":$choice}")
        for route in []string{ClientKind.Responses, ClientKind.WebSocketResponses} {
            let handler = CaptureHandler()
            using let fetch = FixtureFetch(handler)
            let key = Key("openai")
            using let registry = Registry(key, ProviderConfig{})
            let converter = RecordingConverter((_ JsonElement) -> wire)
            using let turn = ResponsesTurn(fetch, registry, key, converter, route)
            let error = Assert.Throws[ProviderHttpConfigurationException](() -> { let _ = turn.PrepareAttempt(request) })
            Assert.Equal(InterfaceStrings.Format(StringKeys.S06_093), error.Message)
            Assert.Single(converter.RequestOptions)
            Assert.Equal(0, handler.Attempts)
        }
    }

    @Theory
    @InlineData("\"required\"", false)
    @InlineData("\"required\"", true)
    @InlineData("{\"type\":\"function\",\"name\":\"web_search\"}", false)
    public func ResponsesRejectsForcedChoiceWhenOnlyHostedSearchRemains(choice string, filterClientTools bool) {
        let handler = CaptureHandler()
        using let fetch = FixtureFetch(handler)
        let key = Key("openai")
        using let registry = Registry(key, ProviderConfig{})
        let converter = RecordingConverter()
        using let turn = ResponsesTurn(fetch, registry, key, converter, ClientKind.Responses)
        Assert.True(turn.Policy.Capabilities.AllowsHostedWebSearch(turn.Route.ClientKind))
        let clientTools = if filterClientTools { ",\"tools\":[{\"type\":\"function\",\"name\":\"disabled\"}]" } else { "" }
        let request = JsonElement.Parse("{\"tool_choice\":" + choice + clientTools + "}")
        let allowed = if filterClientTools { HashSet[string](StringComparer.Ordinal) } else { nil }
        let error = Assert.Throws[ProviderHttpConfigurationException](() -> {
            let _ = turn.PrepareAttempt(request, allowedTools: allowed, hostedWebSearch: true)
        })
        Assert.Equal(InterfaceStrings.Format(StringKeys.S06_093), error.Message)
        Assert.Empty(converter.RequestOptions)
        Assert.Equal(0, handler.Attempts)
    }

    @Fact
    public async func ChatOmitsToolOptionsWhenAllowListRemovesEveryTool() Task {
        let handler = CaptureHandler()
        using let fetch = FixtureFetch(handler)
        let key = Key("openai")
        using let registry = Registry(key, ProviderConfig{})
        using let turn = Turn(fetch, registry, key, fixtureAgent)
        let request = JsonElement.Parse("{\"tools\":[{\"function\":{\"name\":\"disabled\"}}]," +
            "\"tool_choice\":\"auto\",\"parallel_tool_calls\":true}")
        let attempt = turn.PrepareAttempt(request, allowedTools: HashSet[string](StringComparer.Ordinal))
        using let response = await attempt.OpenAsync(CancellationToken.None)
        let body = JsonElement.Parse(Assert.Single(handler.Requests).Body)
        Assert.False(body.TryGetProperty("tools", out _))
        Assert.False(body.TryGetProperty("tool_choice", out _))
        Assert.False(body.TryGetProperty("parallel_tool_calls", out _))
    }

    @Fact
    public async func FilteredMessagesAttemptReplaysNativeThinkingBytes() Task {
        let handler = CaptureHandler()
        using let fetch = FixtureFetch(handler)
        let key = Key("anthropic")
        using let registry = Registry(key, ProviderConfig{Type: ProviderConfigType("anthropic"), ApiKey: "fixture",
            ModelCapabilities: JsonElement.Parse("{\"supports\":{\"reasoning_effort\":[\"none\",\"low\"]}}")})
        using let turn = fetch.CreateProviderTurn(registry, key, "fixture/gpt-5.2", "gpt-5.2",
            "gpt-5.2", 42.0, _ -> AnthropicConverter(_ -> throw NotSupportedException()), userAgent: fixtureAgent)
        let block = "{ \"type\":\"thinking\", \"thinking\":\"\\u0061\\/\", \"signature\":\"s\\/\" }"
        let request = JsonElement.Parse("{\"messages\":[{\"role\":\"assistant\",\"reasoningBlocks\":" +
            "{\"provider\":\"anthropic-messages\",\"blocks\":[],\"orderedBlocks\":[" + block + "]}}]," +
            "\"tools\":[{\"function\":{\"name\":\"keep\"}},{\"function\":{\"name\":\"drop\"}}]}")
        let allowed = HashSet[string](StringComparer.Ordinal){"keep"}
        let attempt = turn.PrepareAttempt(request, allowedTools: allowed, reasoning: ProviderReasoningOptions(CatalogEffort.None))
        using let response = await attempt.OpenAsync(CancellationToken.None)
        let sent = JsonElement.Parse(Assert.Single(handler.Requests).Body)
        Assert.Equal("disabled", sent.GetProperty("thinking").GetProperty("type").GetString())
        Assert.Equal("keep", Assert.Single(sent.GetProperty("tools").EnumerateArray()).GetProperty("name").GetString())
        Assert.Equal(block, sent.GetProperty("messages")[0].GetProperty("content")[0].GetRawText())
    }

    @Theory
    @InlineData(true, true, false)
    @InlineData(true, false, false)
    @InlineData(false, true, false)
    @InlineData(true, false, true)
    @InlineData(false, false, true)
    public async func ManualThinkingFollowupPreservesSignedToolResultBoundaryOrFailsLocally(signedFirst bool, nextUser bool,
                                                                                           siblings bool) Task {
        let handler = CaptureHandler()
        using let fetch = FixtureFetch(handler)
        let key = Key("anthropic")
        using let registry = Registry(key, ProviderConfig{Type: ProviderConfigType("anthropic"), ApiKey: "fixture"})
        let thinking = "{ \"type\":\"thinking\", \"thinking\":\"\\u0061\\/\", \"signature\":\"s\\/\" }"
        let tool = "{\"type\":\"tool_use\",\"id\":\"call_read\",\"name\":\"read\",\"input\":{}}"
        let identity = if siblings { "\"apiCallId\":\"same-call\",\"providerId\":\"fixture\"," } else { "" }
        let signed = "{$identity\"role\":\"assistant\",\"content\":null,\"reasoningBlocks\":{\"provider\":\"anthropic-messages\"," +
            "\"blocks\":[$thinking],\"orderedBlocks\":[$thinking,$tool]},\"tool_calls\":[{\"type\":\"function\"," +
            "\"id\":\"call_read\",\"function\":{\"name\":\"read\",\"arguments\":\"{}\"}}]}"
        let plain = "{$identity\"role\":\"assistant\",\"content\":\"plain reply\"}"
        let result = "{\"role\":\"tool\",\"tool_call_id\":\"call_read\",\"content\":\"ok\"}"
        let history = if signedFirst { "$signed,$plain,$result" } else { "$plain,$signed,$result" }
        let next = if nextUser { ",{\"role\":\"user\",\"content\":\"continue\"}" } else { "" }
        let request = JsonElement.Parse("{\"model\":\"claude-sonnet-4-5\",\"max_tokens\":2048,\"messages\":[" +
            "{\"role\":\"user\",\"content\":\"read\"},$history$next],\"thinking\":{\"type\":\"enabled\",\"budget_tokens\":1024}}")
        let makeTurn = () -> fetch.CreateProviderTurn(registry, key, "fixture/claude-sonnet-4-5",
            "claude-sonnet-4-5", "claude-sonnet-4-5", 2048.0,
            _ -> AnthropicConverter(_ -> throw NotSupportedException()), userAgent: fixtureAgent)
        if !siblings && (!signedFirst || !nextUser) {
            let client = ProviderModelClient(_ -> makeTurn(), _ -> request, FailingReader())
            let response = await client.AttemptAsync(ModelContext(), _ -> ValueTask.CompletedTask, CancellationToken.None)
            let outcome = Assert.IsType[AttemptOutcome.NonRetryableError](response.Outcome)
            Assert.Equal("configuration_failure", outcome.ResultClass)
            let expected = if signedFirst {
                "Anthropic manual thinking cannot continue: plain assistant text after a signed tool result would prefill the response."
            } else {
                "Anthropic manual thinking cannot continue: adjacent assistant messages would merge a signed tool turn and invalidate its thinking replay."
            }
            Assert.Equal(expected, outcome.Message)
            Assert.Equal(0, handler.Attempts)
            return
        }
        using let turn = makeTurn()
        using let response = await turn.PrepareAttempt(turn.PrepareHistory(request, nil)).OpenAsync(CancellationToken.None)
        let sent = JsonElement.Parse(Assert.Single(handler.Requests).Body)
        let messages = sent.GetProperty("messages")
        if siblings && !signedFirst {
            Assert.False(sent.TryGetProperty("thinking", out _))
        } else {
            Assert.Equal("enabled", sent.GetProperty("thinking").GetProperty("type").GetString())
        }
        Assert.Equal(if siblings { 3 } else { 5 }, messages.GetArrayLength())
        let visible = "{\"type\":\"text\",\"text\":\"plain reply\"}"
        let expected = if !siblings { "[$thinking,$tool]" } else if signedFirst { "[$thinking,$tool,$visible]" }
            else { "[$visible,$thinking,$tool]" }
        Assert.Equal(expected, messages[1].GetProperty("content").GetRawText())
        Assert.Equal("call_read", messages[2].GetProperty("content")[0].GetProperty("tool_use_id").GetString())
        if !siblings {
            Assert.Equal("plain reply", messages[3].GetProperty("content")[0].GetProperty("text").GetString())
            Assert.Equal("user", messages[4].GetProperty("role").GetString())
        }
    }

    @Theory
    @InlineData("missing")
    @InlineData("separated")
    @InlineData("duplicate")
    @InlineData("different-caller")
    @InlineData("changed-input")
    @InlineData("dropped-call")
    @InlineData("remapped-call")
    public async func ManualThinkingRejectsInvalidSignedToolResultPrefixBeforeSending(kind string) Task {
        let handler = CaptureHandler()
        using let fetch = FixtureFetch(handler)
        let key = Key("anthropic")
        using let registry = Registry(key, ProviderConfig{Type: ProviderConfigType("anthropic"), ApiKey: "fixture"})
        let id = if kind == "remapped-call" { "old id" } else { "call_read" }
        let caller = if kind == "different-caller" { ",\"responses_caller\":{\"type\":\"program\",\"callerId\":\"other\"}" } else { "" }
        let result = "{\"role\":\"tool\",\"tool_call_id\":\"$id\",\"content\":\"ok\"$caller}"
        let suffix = switch kind {
            case "separated": ",{\"role\":\"user\",\"content\":\"intervening text\"},$result"
            case "duplicate": ",$result,$result"
            case "changed-input" or "dropped-call" or "remapped-call" or "different-caller": ",$result"
            default: ""
        }
        let stale = kind is ("changed-input" or "dropped-call" or "remapped-call")
        let thinking = "{\"type\":\"thinking\",\"thinking\":\"read first\",\"signature\":\"sig\"}"
        let tool = "{\"type\":\"tool_use\",\"id\":\"$id\",\"name\":\"read\",\"input\":{\"path\":\"old\"}}"
        let ordered = if stale { ",\"orderedBlocks\":[$thinking,$tool]" } else { "" }
        let args = switch kind {
            case "remapped-call": "{\\\"path\\\":\\\"old\\\"}"
            case "changed-input": "{\\\"path\\\":\\\"new\\\"}"
            default: "{}"
        }
        let calls = if kind == "dropped-call" { "" } else {
            ",\"tool_calls\":[{\"type\":\"function\",\"id\":\"$id\",\"function\":{\"name\":\"read\",\"arguments\":\"$args\"}}]"
        }
        let request = JsonElement.Parse("{\"model\":\"claude-sonnet-4-5\",\"max_tokens\":2048,\"messages\":[" +
            "{\"role\":\"user\",\"content\":\"read\"},{\"role\":\"assistant\",\"content\":null," +
            "\"reasoningBlocks\":{\"provider\":\"anthropic-messages\",\"blocks\":[$thinking]$ordered}$calls}$suffix]," +
            "\"thinking\":{\"type\":\"enabled\",\"budget_tokens\":1024}}")
        let client = ProviderModelClient(_ -> fetch.CreateProviderTurn(registry, key, "fixture/claude-sonnet-4-5",
            "claude-sonnet-4-5", "claude-sonnet-4-5", 2048.0,
            _ -> AnthropicConverter(_ -> throw NotSupportedException()), userAgent: fixtureAgent), _ -> request, FailingReader())
        let response = await client.AttemptAsync(ModelContext(), _ -> ValueTask.CompletedTask, CancellationToken.None)
        let outcome = Assert.IsType[AttemptOutcome.NonRetryableError](response.Outcome)
        Assert.Equal("configuration_failure", outcome.ResultClass)
        let expected = if stale {
            "Anthropic manual thinking cannot continue: a signed tool turn no longer matches its recorded blocks."
        } else {
            "Anthropic manual thinking cannot continue: every signed tool call needs one matching tool result at the start of the immediately following user turn."
        }
        Assert.Equal(expected, outcome.Message)
        Assert.Equal(0, handler.Attempts)
    }

    @Theory
    @InlineData("missing")
    @InlineData("adjacent")
    @InlineData("separated")
    public async func ManualThinkingChecksConversationResultsBeforeRepair(resultPosition string) Task {
        let clock = ManualTimeProvider()
        let session = RegistryKey.Issue("signed-history")
        using let core = SessionEventCore(session, RecursiveReadWriteLock.CreateSessionLock(clock), clock, () -> true)
        let thinking = "{\"type\":\"thinking\",\"thinking\":\"read first\",\"signature\":\"sig\"}"
        let tool = "{\"type\":\"tool_use\",\"id\":\"call_read\",\"name\":\"read\",\"input\":{}}"
        let durable = JsonElement.Parse("{\"messageId\":\"a\",\"content\":\"\",\"reasoningBlocks\":{" +
            "\"provider\":\"anthropic-messages\",\"blocks\":[$thinking],\"orderedBlocks\":[$thinking,$tool]}," +
            "\"toolRequests\":[{\"toolCallId\":\"call_read\",\"name\":\"read\",\"arguments\":{}}]}")
        let token = CancellationToken.None
        let _ = await core.EmitAsync(session.Id, EventEmission("assistant.message", durable), token)
        if resultPosition == "separated" {
            let user = JsonElement.Parse("{\"content\":\"intervening text\"}")
            let _ = await core.EmitAsync(session.Id, EventEmission("user.message", user), token)
        }
        if resultPosition != "missing" {
            let result = JsonElement.Parse("{\"toolCallId\":\"call_read\",\"success\":true,\"result\":{\"content\":\"ok\"}}")
            let _ = await core.EmitAsync(session.Id, EventEmission("tool.execution_complete", result), token)
        }
        using let writer = core.AdmitRun()!!
        using let run = writer.BeginConversation()
        let handler = CaptureHandler()
        using let fetch = FixtureFetch(handler)
        let key = Key("anthropic")
        using let registry = Registry(key, ProviderConfig{Type: ProviderConfigType("anthropic"), ApiKey: "fixture"})
        let request = JsonElement.Parse("{\"max_tokens\":2048,\"thinking\":{\"type\":\"enabled\",\"budget_tokens\":1024}}")
        using let turn = fetch.CreateProviderTurn(registry, key, "fixture/claude-sonnet-4-5",
            "claude-sonnet-4-5", "claude-sonnet-4-5", 2048.0,
            _ -> AnthropicConverter(_ -> throw NotSupportedException()), userAgent: fixtureAgent)
        if resultPosition != "adjacent" {
            let error = Assert.Throws[ProviderHttpConfigurationException](() -> { let _ = turn.PrepareHistory(request, run) })
            Assert.Contains("every signed tool call needs one matching tool result", error.Message)
            Assert.Equal(0, handler.Attempts)
            return
        }
        using let response = await turn.PrepareAttempt(turn.PrepareHistory(request, run)).OpenAsync(token)
        let sent = JsonElement.Parse(Assert.Single(handler.Requests).BodyBytes)
        Assert.Equal("enabled", sent.GetProperty("thinking").GetProperty("type").GetString())
        let messages = sent.GetProperty("messages")
        Assert.Equal("[$thinking,$tool]", messages[0].GetProperty("content").GetRawText())
        Assert.Equal("call_read", messages[1].GetProperty("content")[0].GetProperty("tool_use_id").GetString())
    }

    @Fact
    public async func AnthropicAttemptSendsOpaqueSystemBlockBytesUnchanged() Task {
        let handler = CaptureHandler()
        using let fetch = FixtureFetch(handler)
        let key = Key("anthropic")
        using let registry = Registry(key, ProviderConfig{Type: ProviderConfigType("anthropic"), ApiKey: "fixture"})
        using let turn = Turn(fetch, registry, key, fixtureAgent)
        let system = "[ { \"type\":\"text\", \"text\":\"policy\", \"cache_control\" : { \"\\ud800\" : \"\\uDC00\", \"n\" : 1e0 } } ]"
        let request = JsonElement.Parse("{\"system\":$system,\"max_tokens\":42.0}")
        let attempt = turn.PrepareAttempt(request)
        using let response = await attempt.OpenAsync(CancellationToken.None)
        Assert.Equal[uint8](Encoding.UTF8.GetBytes("{\"system\":$system,\"max_tokens\":42,\"model\":\"fixture\",\"stream\":true}"),
            Assert.Single(handler.Requests).BodyBytes)
    }

    @Fact
    public async func AnthropicConverterUsesThePlannedRouteAndDispatcher() Task {
        let handler = CaptureHandler()
        using let fetch = FixtureFetch(handler)
        let key = Key("anthropic")
        using let registry = Registry(key, ProviderConfig{Type: ProviderConfigType("anthropic"), ApiKey: "fixture",
            ModelId: "claude-sonnet-5.5", WireModel: "claude-sonnet-5-5"})
        using let turn = fetch.CreateProviderTurn(registry, key, "claude-sonnet-5.5", "claude-sonnet-5.5", "claude-sonnet-5.5", 42.0,
            kind -> AnthropicConverter(_ -> throw NotSupportedException()), userAgent: fixtureAgent)
        let request = JsonElement.Parse("{\"model\":\"claude-sonnet-5.5\",\"messages\":[{\"role\":\"tool\",\"tool_call_id\":\"call\"," +
            "\"content\":[{\"type\":\"file\",\"file\":{\"filename\":\"a.pdf\",\"file_data\":\"data:application/pdf;base64,YQ==\"," +
            "\"title\":\"Report\",\"citations\":true}}]}]}")
        let preview = JsonElement.Parse(turn.SerializeRequest(request))
        Assert.Equal("claude-sonnet-5-5", preview.GetProperty("model").GetString())
        let attempt = turn.PrepareAttempt(request)
        using let response = await attempt.OpenAsync(CancellationToken.None)
        let body = JsonElement.Parse(Assert.Single(handler.Requests).BodyBytes)
        Assert.Equal("claude-sonnet-5-5", body.GetProperty("model").GetString())
        Assert.True(body.GetProperty("stream").GetBoolean())
        let document = body.GetProperty("messages")[0].GetProperty("content")[0].GetProperty("content")[0]
        Assert.Equal("document", document.GetProperty("type").GetString())
        Assert.Equal("Report", document.GetProperty("title").GetString())
        Assert.True(document.GetProperty("citations").GetProperty("enabled").GetBoolean())
    }

    @Theory
    @InlineData("claude-fable-5", true, false, "updates", false)
    @InlineData("claude-fable-5.1", true, false, "updates", true)
    @InlineData("claude-sonnet-5-5", false, false, "summarized", true)
    @InlineData("claude-fable-5.1", true, true, "updates", false)
    @InlineData("claude-haiku-5.5", true, false, nil, false)
    public async func AnthropicBetasFollowOnlyTheSentThinkingFields(id string, updates bool, rejected bool,
                                                                   display string?, binding bool) Task {
        let handler = CaptureHandler()
        using let fetch = FixtureFetch(handler)
        let key = Key("anthropic")
        let flags = SessionFeatureFlags(ImmutableDictionary[string, bool].Empty.Add("THINKING_DISPLAY_UPDATES", updates), nil)
        using let registry = Registry(key, ProviderConfig{Type: ProviderConfigType("anthropic"), ApiKey: "fixture"}, flags: flags)
        let openTurn = () -> fetch.CreateProviderTurn(registry, key, "fixture/$id", id, id, nil,
            _ -> AnthropicConverter(_ -> throw NotSupportedException()), userAgent: fixtureAgent)
        if rejected {
            using let first = openTurn()
            first.RecordThinkingBindingRejection()
        }
        using let turn = openTurn()
        let request = JsonElement.Parse("{}")
        using let response = await turn.PrepareAttempt(request,
            reasoning: ProviderReasoningOptions(DisableThinking: display == nil)).OpenAsync(CancellationToken.None)
        let observed = Assert.Single(handler.Requests)
        let wire = JsonElement.Parse(observed.BodyBytes)
        let thinking = wire.GetProperty("thinking")
        Assert.Equal(display, ProjectionField.Text(thinking, "display"))
        let block = ProjectionField.Member(thinking, "block_binding")
        Assert.Equal(if binding { "drop_block" } else { nil }, ProjectionField.Text(block, "prefix_mismatch_behavior"))
        let expected = List[string]()
        if binding { expected.Add("thinking-binding-controls-2026-08-01") }
        if display == "updates" { expected.Add("thinking-display-updates-2026-08-18") }
        Assert.Equal("2023-06-01", observed.Headers["anthropic-version"])
        Assert.Equal(expected.Count != 0, observed.Headers.TryGetValue("anthropic-beta", out let beta))
        if expected.Count != 0 { Assert.Equal(string.Join(",", expected), beta) }
    }

    @Theory
    @InlineData("suffix")
    @InlineData("param")
    @InlineData("param-version")
    @InlineData("param-dot-index")
    @InlineData("missing-beta")
    @InlineData("veto")
    @InlineData("exhausted")
    @InlineData("nested")
    @InlineData("value")
    @InlineData("generic")
    @InlineData("signature")
    public async func BindingRejectionSuppressesFieldAndBetaWithinTheSession(mode string) Task {
        let clock = PlacementRetryClock()
        let handler = CaptureHandler(script: (attempt int32) -> {
            let response = HttpResponseMessage(if attempt == 1 { HttpStatusCode.BadRequest } else { HttpStatusCode.OK })
            if attempt == 1 {
                let error = switch mode {
                    case "param": "{\"error\":{\"type\":\"invalid_request_error\",\"param\":\"thinking.block_binding\",\"message\":\"UNSUPPORTED FIELD\"}}"
                    case "param-version": "{\"error\":{\"type\":\"invalid_request_error\",\"param\":\"thinking.block_binding\",\"message\":\"Unsupported field in API version v1.2\"}}"
                    case "param-dot-index": "{\"error\":{\"type\":\"invalid_request_error\",\"param\":\"thinking.block_binding\",\"message\":\"messages.1.content.0.input: Unsupported field\"}}"
                    case "nested": RenderPlacementError("messages[1].content[0].input.block_binding: Extra inputs are not permitted")
                    case "value": RenderPlacementError("thinking.block_binding.prefix_mismatch_behavior: Invalid value")
                    case "generic": RenderPlacementError("Invalid request")
                    case "signature": RenderPlacementError("Thinking block is bound to a different conversation; remove thinking.block_binding: Extra inputs are not permitted")
                    default: RenderPlacementError("thinking.adaptive.block_binding: Extra inputs are not permitted")
                }
                response.Content = StringContent(error)
                let _ = response.Headers.TryAddWithoutValidation("retry-after-ms", "200")
                if mode == "veto" { let _ = response.Headers.TryAddWithoutValidation("x-should-retry", "false") }
            }
            return response
        })
        using let fetch = FixtureFetch(handler)
        let key = Key("anthropic")
        let other = ProviderKey("other", ProviderKind.Anthropic)
        let flags = SessionFeatureFlags(ImmutableDictionary[string, bool].Empty.Add("THINKING_DISPLAY_UPDATES", true), nil)
        let config = () -> ProviderConfiguration.Validate(ProviderConfig{
            Type: ProviderConfigType("anthropic"), BaseUrl: "https://api.anthropic.com", ApiKey: "fixture",
            ModelId: "claude-fable-5.1", WireModel: "claude-fable-5-1"
        }, RedactionFilter(clock), (_ string) -> {}, flags: flags)
        using let registry = ProviderRegistry([]ProviderInstance{ProviderInstance(key.Id, config()), ProviderInstance(other.Id, config())})
        using let distinct = ProviderRegistry([]ProviderInstance{ProviderInstance(key.Id, config())})
        let missingBeta = mode == "missing-beta"
        let openTurn = (providers ProviderRegistry, selected ProviderKey, alias string, fieldOnly bool) -> {
            let converter Func[string, IProviderConverter?] = _ -> if fieldOnly {
                RecordingConverter((_ JsonElement) -> JsonElement.Parse("{\"model\":\"claude-fable-5-1\",\"max_tokens\":4096," +
                    "\"messages\":[{\"role\":\"user\",\"content\":\"hello\"}],\"thinking\":{\"type\":\"adaptive\"," +
                    "\"block_binding\":{\"prefix_mismatch_behavior\":\"drop_block\"}}}")) as IProviderConverter
            } else { AnthropicConverter(_ -> throw NotSupportedException()) as IProviderConverter }
            // The older behavior omits the beta while the converter injects the field on the same wire model.
            let behavior = if fieldOnly { "claude-fable-5" } else { "claude-fable-5.1" }
            return fetch.CreateProviderTurn(providers, selected, selected.Id + "/" + alias, behavior, alias, nil,
                converter, userAgent: fixtureAgent)
        }
        let request = JsonElement.Parse("{\"messages\":[{\"role\":\"user\",\"content\":\"hello\"}]}")
        let client = ProviderModelClient(_ -> openTurn(registry, key, "claude-fable-5.1", missingBeta), _ -> request, FixtureStreamReader())
        using let cancellation = SessionTurnCancellation()
        using let run = cancellation.BeginRun()
        using let events = SessionEventCore(RegistryKey.Issue("binding"), RecursiveReadWriteLock.CreateSessionLock(clock), clock, () -> true)
        let limits = ScriptedModelClient.Config() with { MaxRetries = if mode == "exhausted" { 0U } else { 1U } }
        let pending = TurnLoopDriver(events, cancellation, clock).RunAsync(TurnRunWork(limits, client, ContinuationState()), run)
        let retries = mode is ("suffix" or "param" or "param-version")
        let rejected = retries || mode is ("veto" or "exhausted")
        if retries {
            let delay = await clock.Armed.Reader.ReadAsync().AsTask().WaitAsync(TestWatchdog.Timeout)
            Assert.Equal(TimeSpan.FromSeconds(1), delay)
            Assert.Equal(1, handler.Attempts)
            clock.Advance(delay)
        } else if missingBeta || mode == "param-dot-index" {
            let first = await Task.WhenAny(pending, clock.Armed.Reader.WaitToReadAsync().AsTask()).WaitAsync(TestWatchdog.Timeout)
            Assert.Same(pending, first)
        }
        let result = await pending.WaitAsync(TestWatchdog.Timeout)
        if retries { Assert.IsType[RunResult.Completed](result) }
        else { Assert.IsType[RunResult.Failed](result) }
        Assert.Equal(if retries { 2 } else { 1 }, handler.Attempts)
        Assert.False(clock.Armed.Reader.TryRead(out _))
        if missingBeta {
            let sent = handler.Requests[0]
            let wire = JsonElement.Parse(sent.BodyBytes)
            Assert.Equal("claude-fable-5-1", wire.GetProperty("model").GetString())
            let thinking = wire.GetProperty("thinking")
            Assert.Equal("adaptive", thinking.GetProperty("type").GetString())
            Assert.True(thinking.TryGetProperty("block_binding", out _))
            if sent.Headers.TryGetValue("anthropic-beta", out let betas) {
                Assert.DoesNotContain(AnthropicRequest.BindingBeta, betas.Split(','))
            }
        } else { AssertThinkingBinding(handler.Requests[0], true) }
        if retries { AssertThinkingBinding(handler.Requests[1], false) }
        let failure = Assert.Single(events.TailEphemeral().Where(item -> item.Type == "model.call_failure")).Snapshot().Data
        Assert.Equal("api", failure.GetProperty("failureKind").GetString())

        using let alias = openTurn(registry, key, "claude-fable-5-1", false)
        using let separateProvider = openTurn(registry, other, "claude-fable-5.1", false)
        using let separateSession = openTurn(distinct, key, "claude-fable-5.1", false)
        for turn in []ProviderTurn{alias, separateProvider, separateSession} {
            using let response = await turn.PrepareAttempt(request).OpenAsync(CancellationToken.None).WaitAsync(TestWatchdog.Timeout)
            AssertThinkingBinding(handler.Requests[handler.Attempts - 1], turn != alias || !rejected)
        }
    }

    private func AssertThinkingBinding(request Captured, expected bool) {
        let wire = JsonElement.Parse(request.BodyBytes)
        let thinking = wire.GetProperty("thinking")
        Assert.Equal("adaptive", thinking.GetProperty("type").GetString())
        Assert.Equal(expected, thinking.TryGetProperty("block_binding", out _))
        let betas = request.Headers["anthropic-beta"].Split(',')
        Assert.Equal(expected, betas.Contains(AnthropicRequest.BindingBeta))
        Assert.Contains("thinking-display-updates-2026-08-18", betas)
    }

    @Fact
    public func BindingRecoveryRequiresTheFieldAndBetaOnTheOutgoingWire() {
        let wire = JsonElement.Parse("{\"thinking\":{\"type\":\"adaptive\",\"block_binding\":{\"prefix_mismatch_behavior\":\"drop_block\"}}}")
        let headers = []FetchHeader{FetchHeader("anthropic-beta", AnthropicRequest.BindingBeta)}
        Assert.False(AnthropicRequest.SendsThinkingBinding(wire, Array.Empty[FetchHeader]()))
        Assert.False(AnthropicRequest.SendsThinkingBinding(JsonElement.Parse("{\"thinking\":{\"type\":\"adaptive\"}}"), headers))
        Assert.True(AnthropicRequest.SendsThinkingBinding(wire, headers))
    }

    @Theory
    @InlineData("", 4096, 4096)
    @InlineData("\"maxOutputTokens\":100000,", 100000, 64000)
    public async func NamedAnthropicTurnUsesCatalogOutputLimitThenPolicyCap(direct string, catalogLimit int32, wireLimit int32) Task {
        let handler = CaptureHandler()
        using let fetch = FixtureFetch(handler)
        let process = ProcessScope(FeatureRegistrationCatalog.CreateRegistry())
        await using let engine = process.OpenEngine(LaunchConfiguration())
        let options = JsonElement.Parse("{\"model\":\"x/sonnet\",\"providers\":[" +
            "{\"name\":\"x\",\"type\":\"anthropic\",\"baseUrl\":\"https://api.anthropic.com\",\"apiKey\":\"fixture\"}]," +
            "\"models\":[{\"provider\":\"x\",\"id\":\"sonnet\",\"modelId\":\"claude-sonnet-5.5\",$direct" +
            "\"capabilities\":{\"limits\":{\"max_output_tokens\":4096}}}]}")
        let session = engine.OpenSession(CancellationToken.None, sessionOptions: options, suppressStart: true)
        let model = Assert.Single(session.Providers.ListModels())
        Assert.Equal(int64(catalogLimit), model.Entry.Capabilities!!.Limits!!.MaxOutputTokens)
        using let turn = fetch.CreateProviderTurn(session.Providers, session.ModelSelection,
            _ -> AnthropicConverter(_ -> throw NotSupportedException()))
        using let response = await turn.PrepareAttempt(JsonElement.Parse("{\"messages\":[]}")).OpenAsync(CancellationToken.None)
        let wire = JsonElement.Parse(Assert.Single(handler.Requests).BodyBytes)
        Assert.Equal(wireLimit, wire.GetProperty("max_tokens").GetInt32())
    }

    @Theory
    @InlineData(4096, 4096)
    @InlineData(0, 64000)
    public async func AnthropicTurnReadsDeclaredOutputLimitDespiteNullPromptLimit(declared int32, expected int32) Task {
        let handler = CaptureHandler()
        using let fetch = FixtureFetch(handler)
        let key = Key("anthropic")
        let model = "claude-sonnet-5.5"
        using let registry = Registry(key, ProviderConfig{Type: ProviderConfigType("anthropic"), ApiKey: "fixture",
            ModelId: model, ModelCapabilities: JsonElement.Parse(
                "{\"limits\":{\"max_output_tokens\":$declared,\"max_prompt_tokens\":null}}")})
        using let turn = fetch.CreateProviderTurn(registry, key, "fixture/$model", model, model, nil,
            _ -> AnthropicConverter(_ -> throw NotSupportedException()), userAgent: fixtureAgent)
        using let response = await turn.PrepareAttempt(JsonElement.Parse("{}")).OpenAsync(CancellationToken.None)
        let wire = JsonElement.Parse(Assert.Single(handler.Requests).BodyBytes)
        Assert.Equal(expected, wire.GetProperty("max_tokens").GetInt32())
    }

    @Theory
    @InlineData(4096, 100000, true, 100000)
    @InlineData(4096, 1024, true, 1024)
    @InlineData(4096, 0, false, 0)
    public async func AnthropicExplicitGenerationLimitTakesPrecedenceWithoutChangingCacheKeepAlive(catalogLimit int32,
                                                      requested int32, generation bool, wireLimit int32) Task {
        let handler = CaptureHandler()
        using let fetch = FixtureFetch(handler)
        let process = ProcessScope(FeatureRegistrationCatalog.CreateRegistry())
        await using let engine = process.OpenEngine(LaunchConfiguration())
        let options = JsonElement.Parse("{\"model\":\"x/sonnet\",\"providers\":[" +
            "{\"name\":\"x\",\"type\":\"anthropic\",\"baseUrl\":\"https://api.anthropic.com\",\"apiKey\":\"fixture\"}]," +
            "\"models\":[{\"provider\":\"x\",\"id\":\"sonnet\",\"modelId\":\"claude-sonnet-5.5\",\"maxOutputTokens\":$catalogLimit}]}")
        let session = engine.OpenSession(CancellationToken.None, sessionOptions: options, suppressStart: true)
        using let turn = fetch.CreateProviderTurn(session.Providers, session.ModelSelection,
            _ -> AnthropicConverter(_ -> throw NotSupportedException()))
        let mode = if generation { ProviderAttemptMode.Generation } else { ProviderAttemptMode.MessagesCacheKeepAlive }
        let attempt = turn.PrepareAttempt(JsonElement.Parse("{\"messages\":[],\"max_tokens\":$requested}"), mode: mode)
        using let response = await attempt.OpenAsync(CancellationToken.None)
        let wire = JsonElement.Parse(Assert.Single(handler.Requests).BodyBytes)
        Assert.Equal(generation, wire.GetProperty("stream").GetBoolean())
        Assert.Equal(wireLimit, wire.GetProperty("max_tokens").GetInt32())
    }

    @Fact
    public async func AnthropicTurnUsesTheCatalogLimitSynthesizedFromTheNamedProvider() Task {
        let handler = CaptureHandler()
        using let fetch = FixtureFetch(handler)
        let process = ProcessScope(FeatureRegistrationCatalog.CreateRegistry())
        await using let engine = process.OpenEngine(LaunchConfiguration())
        let options = JsonElement.Parse("{\"model\":\"claude-sonnet-5.5\",\"providers\":[" +
            "{\"name\":\"x\",\"type\":\"anthropic\",\"baseUrl\":\"https://api.anthropic.com\",\"apiKey\":\"fixture\"," +
            "\"modelId\":\"claude-sonnet-5.5\",\"maxOutputTokens\":4096}]}")
        let session = engine.OpenSession(CancellationToken.None, sessionOptions: options, suppressStart: true)
        let model = Assert.Single(session.Providers.ListModels())
        Assert.Equal("x/claude-sonnet-5.5", model.Entry.Id)
        Assert.Equal(4096L, model.Entry.Capabilities!!.Limits!!.MaxOutputTokens)
        using let turn = fetch.CreateProviderTurn(session.Providers, session.ModelSelection,
            _ -> AnthropicConverter(_ -> throw NotSupportedException()))
        using let response = await turn.PrepareAttempt(JsonElement.Parse("{\"messages\":[]}")).OpenAsync(CancellationToken.None)
        let wire = JsonElement.Parse(Assert.Single(handler.Requests).BodyBytes)
        Assert.Equal(4096, wire.GetProperty("max_tokens").GetInt32())
    }

    @Theory
    @InlineData("openai")
    @InlineData("anthropic")
    public async func FilteredProviderAttemptSendsDeepHistoryUnchanged(provider string) Task {
        let handler = CaptureHandler()
        using let fetch = FixtureFetch(handler)
        let key = Key(provider)
        using let registry = Registry(key, ProviderConfig{Type: ProviderConfigType(provider), ApiKey: "fixture"})
        using let turn = Turn(fetch, registry, key, fixtureAgent)
        let history = "[ { \"role\":\"user\", \"content\":\"hello\", \"metadata\" : " +
            String('[', 70) + "1e0" + String(']', 70) + " } ]"
        let options = JsonDocumentOptions{MaxDepth: Limits.MaxJsonNestingDepth}
        let request = JsonElement.Parse("{\"messages\":$history,\"temperature\":0.0,\"tools\":[" +
            "{\"function\":{\"name\":\"enabled\"}},{\"function\":{\"name\":\"disabled\"}}]}", options)
        let attempt = turn.PrepareAttempt(request, allowedTools: HashSet[string](StringComparer.Ordinal){"enabled"})
        using let response = await attempt.OpenAsync(CancellationToken.None)
        let body = JsonElement.Parse(Assert.Single(handler.Requests).BodyBytes, options)
        Assert.Equal(history, body.GetProperty("messages").GetRawText())
        Assert.Equal("0", body.GetProperty("temperature").GetRawText())
        Assert.Equal("enabled", Assert.Single(body.GetProperty("tools").EnumerateArray()).GetProperty("function").GetProperty("name").GetString())
    }

    @Theory
    @InlineData("10e-1", false)
    @InlineData("1.00000000000000001", true)
    public func ChatDropsOnlyExactUnitTemperatureOnOSeries(temperature string, retained bool) {
        using let fetch = FixtureFetch(CaptureHandler())
        let key = Key("openai")
        using let registry = Registry(key, ProviderConfig{})
        using let turn = Turn(fetch, registry, key, fixtureAgent, "o3-mini")
        let body = JsonElement.Parse(turn.SerializeRequest(JsonElement.Parse("{\"temperature\":$temperature}")))
        Assert.Equal(retained, body.TryGetProperty("temperature", out let value))
        if retained { Assert.Equal(temperature, value.GetRawText()) }
    }

    @Theory
    @InlineData("{}", true, "text/event-stream")
    @InlineData("{\"stream\":false,\"system\":[{\"type\":\"text\",\"text\":\"fixture\",\"cache_control\":{\"type\":\"ephemeral\"}}]}", true, "text/event-stream")
    @InlineData("{\"max_tokens\":0}", false, "application/json")
    @InlineData("{\"max_tokens\":0.0}", false, "application/json")
    @InlineData("{\"max_tokens\":0e0}", false, "application/json")
    public async func MessagesAttemptSetsBodyAndAcceptFromDispatchMode(input string, streaming bool, accept string) Task {
        let handler = CaptureHandler()
        using let fetch = FixtureFetch(handler)
        let key = Key("anthropic")
        using let registry = Registry(key, ProviderConfig{Type: ProviderConfigType("anthropic"), ApiKey: "fixture"})
        using let turn = Turn(fetch, registry, key, fixtureAgent)
        let mode = if streaming { ProviderAttemptMode.Generation } else { ProviderAttemptMode.MessagesCacheKeepAlive }
        let attempt = turn.PrepareAttempt(JsonElement.Parse(input), []FetchHeader{FetchHeader("Accept", "ignored")}, mode: mode)
        using let response = await attempt.OpenAsync(CancellationToken.None)
        let request = Assert.Single(handler.Requests)
        Assert.Equal(accept, request.Headers["accept"])
        Assert.False(request.Headers.ContainsKey("anthropic-beta"))
        let body = JsonElement.Parse(request.Body)
        Assert.Equal(streaming, body.GetProperty("stream").GetBoolean())
        if !streaming { Assert.Equal("0", body.GetProperty("max_tokens").GetRawText()) }
    }

    @Theory
    @InlineData("openai", "ollama", "reasoning_effort")
    @InlineData("openai", "llama-server", "chat_template_kwargs")
    @InlineData("openai", nil, nil)
    @InlineData("anthropic", nil, "thinking")
    public func NoneEffortUsesProviderThinkingOffShape(provider string, server string?, field string?) {
        let handler = CaptureHandler()
        using let fetch = FixtureFetch(handler)
        let key = Key(provider)
        using let registry = Registry(key, ProviderConfig{
            Type: ProviderConfigType(provider), ApiKey: "fixture",
            BaseUrl: if server == nil { nil } else { "http://localhost:8000/v1" },
            ServerKind: if server == nil { nil } else { ProviderConfigServerKind(server) },
            ModelCapabilities: JsonElement.Parse("{\"supports\":{\"reasoning_effort\":[\"none\",\"low\"]}}")
        })
        using let turn = if provider == "anthropic" {
            fetch.CreateProviderTurn(registry, key, "fixture/gpt-5.2", "gpt-5.2", "gpt-5.2", 42.0,
                _ -> AnthropicConverter(_ -> throw NotSupportedException()), userAgent: fixtureAgent)
        } else { Turn(fetch, registry, key, fixtureAgent, if server == nil { "gpt-5.2" } else { "fixture" }) }
        Assert.True(turn.Policy.Reasoning.AllowedEfforts.Contains(CatalogEffort.None))
        let input = if provider == "anthropic" {
            "{\"thinking\":{\"type\":\"adaptive\"},\"response_format\":{\"type\":\"json_schema\"," +
                "\"json_schema\":{\"schema\":{\"type\":\"object\"}}},\"reasoning_effort\":\"none\"}"
        } else if server == "llama-server" {
            "{\"reasoning_effort\":\"none\",\"chat_template_kwargs\":{\"enable_thinking\":true,\"other\":true}}"
        } else { "{\"reasoning_effort\":\"none\"}" }
        let body = JsonElement.Parse(turn.SerializeRequest(JsonElement.Parse(input), nil, false, effort: CatalogEffort.None))
        Assert.Equal(field == "reasoning_effort", body.TryGetProperty("reasoning_effort", out let sent))
        Assert.False(body.TryGetProperty("think", out _))
        switch field {
            case "thinking": {
                Assert.Equal("{\"type\":\"disabled\"}", body.GetProperty("thinking").GetRawText())
                let output = body.GetProperty("output_config")
                Assert.False(output.TryGetProperty("effort", out _))
                Assert.Equal("object", output.GetProperty("format").GetProperty("schema").GetProperty("type").GetString())
            }
            case "reasoning_effort": Assert.Equal("none", sent.GetString())
            case "chat_template_kwargs": {
                let kwargs = body.GetProperty("chat_template_kwargs")
                Assert.False(kwargs.GetProperty("enable_thinking").GetBoolean())
                Assert.True(kwargs.GetProperty("other").GetBoolean())
            }
            default: {
                Assert.False(body.TryGetProperty("think", out _))
                Assert.False(body.TryGetProperty("chat_template_kwargs", out _))
            }
        }
    }

    @Fact
    public func ChatFinalizationPreservesPositiveWireEffort() {
        let handler = CaptureHandler()
        using let fetch = FixtureFetch(handler)
        let key = Key("openai")
        using let registry = Registry(key, ProviderConfig{})
        using let turn = Turn(fetch, registry, key, fixtureAgent, "gpt-5.2")
        let request = JsonElement.Parse("{\"reasoning_effort\":\"low\"}")
        let body = JsonElement.Parse(turn.SerializeRequest(request, nil, false, effort: CatalogEffort.Low))
        Assert.Equal("low", body.GetProperty("reasoning_effort").GetString())
        let disabled = JsonElement.Parse(turn.SerializeRequest(request, nil, false, effort: CatalogEffort.None))
        Assert.False(disabled.TryGetProperty("reasoning_effort", out _))
    }

    @Theory
    @InlineData("openai")
    @InlineData("anthropic")
    public async func ProviderRequestsPreserveDeepOpaqueHistoryAndDoNotSendInternalMarkers(provider string) Task {
        let handler = CaptureHandler()
        using let fetch = FixtureFetch(handler)
        let key = Key(provider)
        using let registry = Registry(key, ProviderConfig{Type: ProviderConfigType(provider), ApiKey: "fixture"})
        let converter = RecordingConverter()
        let session = RegistryKey.Issue("projection")
        let clock = ManualTimeProvider()
        using let core = SessionEventCore(session, RecursiveReadWriteLock.CreateSessionLock(clock), clock, () -> true)
        let info = JsonElement.Parse("{\"infoType\":\"model\",\"message\":\"not chat\",\"responsesReasoning\":" +
            "{\"model\":\"fixture\",\"initialEffort\":\"low\",\"effort\":\"medium\"}}")
        let _ = await core.EmitAsync(session.Id, EventEmission("session.info", info), CancellationToken.None)
        // The event fits the duplicate-member scan; the assembled request adds two containers.
        let opaque = String('[', 60) + "{ \"note\" : \"\\ud800\", \"number\" : 2.00 }" + String(']', 60)
        let shape = "{\"provider\":\"anthropic-messages\",\"extra\":$opaque}"
        let reply = JsonElement.Parse("{\"messageId\":\"reply\",\"content\":\"\",\"reasoningBlocks\":$shape}",
            JsonDocumentOptions{MaxDepth: EventCoreLimits.RecordNesting})
        let _ = await core.EmitAsync(session.Id, EventEmission("assistant.message", reply), CancellationToken.None)
        using let admitted = core.AdmitRun()!!
        using let conversation = admitted.BeginConversation()
        let option = "{ \"nested\" : [\"\\udc00\", 3.00], \"deep\" : $opaque }"
        let input = JsonElement.Parse("{\"opaqueOption\":$option}", JsonDocumentOptions{MaxDepth: EventCoreLimits.RecordNesting})
        let client = ProviderModelClient(_ -> fetch.CreateProviderTurn(registry, key, "fixture/fixture", "fixture", "fixture", 42.0,
            _ -> converter, userAgent: fixtureAgent), _ -> input, FixtureStreamReader())
        let context = ModelContext() with { Conversation = conversation }
        let _ = await client.AttemptAsync(context, _ -> ValueTask.CompletedTask, CancellationToken.None)
        let canonical = converter.LastRequest.GetProperty("messages")
        let assistant = canonical[canonical.GetArrayLength() - 1]
        if provider == "anthropic" {
            let marker = canonical[0]
            Assert.Equal(MessageRole.ResponsesReasoningBoundary, marker.GetProperty("role").GetString())
            Assert.Equal("medium", marker.GetProperty("responsesReasoning").GetProperty("effort").GetString())
            Assert.Equal(shape, assistant.GetProperty("reasoningBlocks").GetRawText())
        } else { Assert.False(assistant.TryGetProperty("reasoningBlocks", out _)) }
        let body = JsonElement.Parse(Assert.Single(handler.Requests).Body, JsonDocumentOptions{MaxDepth: EventCoreLimits.RecordNesting})
        let output = Assert.Single(body.GetProperty("messages").EnumerateArray())
        Assert.Equal("assistant", output.GetProperty("role").GetString())
        Assert.False(output.TryGetProperty("reasoningBlocks", out _))
        Assert.Equal(option, body.GetProperty("opaqueOption").GetRawText())
        Assert.True(body.GetProperty("stream").GetBoolean())
    }

    @Fact
    public async func PreparedAnthropicRequestKeepsCacheMarkersAndPlacesInstructionsAfterFiltering() Task {
        let handler = CaptureHandler()
        using let fetch = FixtureFetch(handler)
        let key = Key("anthropic")
        using let registry = Registry(key, ProviderConfig{Type: ProviderConfigType("anthropic"), ApiKey: "fixture",
            ModelCapabilities: JsonElement.Parse("{\"supports\":{\"mid_conversation_system_messages\":true,\"vision\":true}}")})
        let marker = "{\"type\":\"ephemeral\"}"
        let request = JsonElement.Parse("{\"messages\":[" +
            "{\"role\":\"user\",\"content\":[]}," +
            "{\"role\":\"developer\",\"content\":\"leading\"}," +
            "{\"role\":\"user\",\"content\":[{\"type\":\"text\",\"text\":\"prompt\",\"cache_control\":" + marker + "}," +
            "{\"type\":\"image_url\",\"image_url\":{\"url\":\"data:image/png;base64,AA==\"},\"cache_control\":" + marker + "}," +
            "{\"type\":\"file\",\"file\":{\"filename\":\"fixture.pdf\",\"file_data\":\"data:application/pdf;base64,AA==\"}," +
            "\"cache_control\":" + marker + "}]}," +
            "{\"role\":\"developer\",\"content\":\"inline\"}]}")
        let client = ProviderModelClient(_ -> fetch.CreateProviderTurn(registry, key, "fixture/fixture", "fixture", "fixture", 42.0,
            _ -> AnthropicConverter(_response -> throw NotSupportedException()), userAgent: fixtureAgent),
            _ -> request, FixtureStreamReader())
        let _ = await client.AttemptAsync(ModelContext(), _ -> ValueTask.CompletedTask, CancellationToken.None)

        let body = JsonElement.Parse(Assert.Single(handler.Requests).Body)
        Assert.Equal("leading", body.GetProperty("system")[0].GetProperty("text").GetString())
        let messages = body.GetProperty("messages")
        Assert.Equal(2, messages.GetArrayLength())
        let parts = messages[0].GetProperty("content")
        Assert.Equal(3, parts.GetArrayLength())
        for part in parts.EnumerateArray() {
            Assert.Equal("ephemeral", part.GetProperty("cache_control").GetProperty("type").GetString())
        }
        Assert.Equal("system", messages[1].GetProperty("role").GetString())
        Assert.Equal("inline", messages[1].GetProperty("content")[0].GetProperty("text").GetString())
    }

    @Theory
    @InlineData(nil, "medium", false)
    @InlineData("max", "xhigh", true)
    public func GenerationPassesResolvedReasoningToWireConverter(effort string?, expectedEffort string, concise bool) {
        using let fetch = FixtureFetch(CaptureHandler())
        let key = Key("openai")
        using let registry = Registry(key, ProviderConfig{})
        let converter = RecordingConverter()
        using let turn = fetch.CreateProviderTurn(registry, key, "fixture/gpt-5.2", "gpt-5.2", "gpt-5.2", 42.0,
            _ -> converter, userAgent: fixtureAgent)
        let summary ReasoningSummary? = if concise { ReasoningSummary.Concise } else { nil }
        let _ = turn.PrepareAttempt(JsonElement.Parse("{}"), reasoning: ProviderReasoningOptions(
            ReasoningPolicy.ParseEffort(effort), summary))

        let options = Assert.Single(converter.RequestOptions)
        Assert.Equal(ReasoningPolicy.ParseEffort(expectedEffort), options.ReasoningEffort)
        Assert.Equal(if concise { ReasoningSummary.Concise } else { ReasoningSummary.Detailed }, options.Summary)
    }

    @Fact
    public func ChatCannotSelectBufferedCacheKeepAliveMode() {
        let handler = CaptureHandler()
        using let fetch = FixtureFetch(handler)
        let key = Key("openai")
        using let registry = Registry(key, ProviderConfig{})
        using let turn = Turn(fetch, registry, key, fixtureAgent)
        let error = Assert.Throws[ProviderHttpConfigurationException](() -> {
            let _ = turn.PrepareAttempt(JsonElement.Parse("{\"max_tokens\":0}"), mode: ProviderAttemptMode.MessagesCacheKeepAlive)
        })
        Assert.Contains("Messages cache keep-alive", error.Message)
        Assert.Empty(handler.Requests)
    }

    @Fact
    public async func RequestCredentialStaysRedactedUntilTheResponseIsDisposed() Task {
        let filter = RedactionFilter(TimeProvider.System)
        let secret = "request-only-fixture-token"
        using let fetch = FixtureFetch(CaptureHandler())
        using let config = ProviderConfiguration.Validate(ProviderConfig{BaseUrl: "https://provider.invalid"}, filter, _ -> {})
        let endpoint = Uri(config.BaseUrl)
        let extras = []FetchHeader{FetchHeader("x-api-key", secret)}
        using let response = await fetch.CreateProviderClient().OpenAsync(config, endpoint, HttpMethod.Post,
            extras, nil, CancellationToken.None)
        config.Dispose()
        Assert.DoesNotContain(secret, filter.RedactLogText("echo: " + secret))
        let _ = await response.ReadErrorBodyAsync(CancellationToken.None)
        Assert.DoesNotContain(secret, filter.RedactLogText("echo: " + secret))
        response.Dispose()
        Assert.Equal("echo: " + secret, filter.RedactLogText("echo: " + secret))
    }

    @Theory
    @InlineData(false)
    @InlineData(true)
    public async func UnsuccessfulOpenReleasesTheRequestCredential(cancel bool) Task {
        let filter = RedactionFilter(TimeProvider.System)
        let secret = "unsuccessful-request-token"
        using let cancellation = CancellationTokenSource()
        let handler = CaptureHandler(() -> {
            Assert.DoesNotContain(secret, filter.RedactLogText("echo: " + secret))
            if cancel {
                cancellation.Cancel()
                cancellation.Token.ThrowIfCancellationRequested()
            }
            throw HttpRequestException("Fixture request failed.")
        })
        using let fetch = FixtureFetch(handler)
        using let config = ProviderConfiguration.Validate(ProviderConfig{BaseUrl: "https://provider.invalid"}, filter, _ -> {})
        let client = fetch.CreateProviderClient()
        let extras = []FetchHeader{FetchHeader("x-api-key", secret)}
        let openRequest = () -> client.OpenAsync(config, Uri(config.BaseUrl), HttpMethod.Post, extras, nil, cancellation.Token)
        if cancel { let _ = await Assert.ThrowsAnyAsync[OperationCanceledException](openRequest) }
        else { let _ = await Assert.ThrowsAsync[HttpRequestException](openRequest) }
        Assert.Equal("echo: " + secret, filter.RedactLogText("echo: " + secret))
    }

    @Theory
    @InlineData("success")
    @InlineData("explicit")
    @InlineData("hoisted-503")
    @InlineData("hoisted-timeout")
    @InlineData("hoisted-slow-timeout")
    @InlineData("hoisted-slow-limit-one")
    @InlineData("exhausted")
    @InlineData("subagent")
    @InlineData("repeat")
    @InlineData("cancel")
    @InlineData("veto")
    @InlineData("nested-path")
    @InlineData("generic-rejection")
    @InlineData("absent-inline")
    @InlineData("credits")
    @InlineData("nested-credits")
    @InlineData("embedded-credits")
    @InlineData("budget")
    @InlineData("no-retries")
    @InlineData("delay-cap")
    public async func InlineSystemRejectionUsesTurnRetryPolicy(mode string) Task {
        let placement = switch mode {
            case "explicit": "System messages in the messages array are not supported"
            case "nested-path": "messages[1].content[0].role: Unexpected role \"system\"."
            case "generic-rejection": "Invalid request"
            default: "MESSAGES[1].ROLE and messages.3: Unexpected role \"system\"."
        }
        let message = if mode == "credits" { "credit balance is too low; " + placement } else { placement }
        let error = RenderPlacementError(message)
        let clock = PlacementRetryClock()
        let slowTimeout = mode is ("hoisted-slow-timeout" or "hoisted-slow-limit-one")
        let handler = CaptureHandler(script: (attempt int32) -> {
            if attempt == 2 && (mode == "hoisted-timeout" || slowTimeout) ||
                attempt == 3 && mode == "hoisted-slow-limit-one" {
                if slowTimeout { clock.Advance(TimeSpan.FromSeconds(if mode == "hoisted-slow-timeout" { 600 } else { 300 })) }
                throw TimeoutException()
            }
            let success = (attempt >= 3 && mode != "exhausted") || (attempt == 2 && mode is ("success" or "subagent" or "explicit"))
            let unavailable = !success && attempt > 1 && mode is ("hoisted-503" or "exhausted")
            let status = if success { HttpStatusCode.OK } else if unavailable { HttpStatusCode.ServiceUnavailable }
                         else if mode is ("nested-credits" or "embedded-credits") { HttpStatusCode.TooManyRequests } else { HttpStatusCode.BadRequest }
            let response = HttpResponseMessage(status)
            response.Content = StringContent(if success { "{}" } else if unavailable {
                "{\"error\":{\"message\":\"Unavailable\"}}"
            } else if mode == "nested-credits" {
                "{\"error\":{\"type\":\"rate_limit_error\",\"error\":{\"error\":{\"error\":{\"details\":" +
                    "{\"error_code\":\"enforced_spend_limit_reached\"}}}}}}"
            } else if mode == "embedded-credits" {
                let embedded = "429 {\"error\":{\"details\":{\"error_code\":\"enforced_spend_limit_reached\"}}}"
                "{\"error\":{\"type\":\"rate_limit_error\",\"message\":" + JsonSerializer.Serialize(embedded) + "}}"
            } else { error })
            if unavailable { let _ = response.Headers.TryAddWithoutValidation("request-id", "last-503") }
            if mode is not ("repeat" or "nested-credits" or "embedded-credits") {
                let _ = response.Headers.TryAddWithoutValidation("Retry-After", "999")
                let _ = response.Headers.TryAddWithoutValidation("retry-after-ms", if mode == "delay-cap" { "181000" } else { "200" })
            }
            if mode == "veto" { let _ = response.Headers.TryAddWithoutValidation("x-should-retry", "False") }
            if mode == "repeat" && attempt == 2 { let _ = response.Headers.TryAddWithoutValidation("x-should-retry", "true") }
            return response
        })
        using let fetch = FixtureFetch(handler)
        let key = Key("anthropic")
        using let registry = Registry(key, ProviderConfig{Type: ProviderConfigType("anthropic"), ApiKey: "fixture",
            ModelCapabilities: JsonElement.Parse(if mode == "absent-inline" { "{}" }
                else { "{\"supports\":{\"mid_conversation_system_messages\":true}}" })})
        let request = JsonElement.Parse("{\"model\":\"fixture\",\"messages\":[{\"role\":\"system\",\"content\":\"first\"}," +
            "{\"role\":\"user\",\"content\":\"one\"},{\"role\":\"user\",\"content\":\"adjacent\"}," +
            "{\"role\":\"developer\",\"content\":\"second\"}," +
            "{\"role\":\"user\",\"content\":\"two\"},{\"role\":\"system\",\"content\":\"third\"}]}")
        let client = ProviderModelClient(_ -> fetch.CreateProviderTurn(registry, key, "fixture/fixture", "fixture", "fixture", 42.0,
            _kind -> AnthropicConverter(_response -> throw NotSupportedException()), userAgent: fixtureAgent),
            _ -> request, FixtureStreamReader())
        using let cancellation = SessionTurnCancellation()
        let sessionKey = RegistryKey.Issue("placement")
        using let events = SessionEventCore(sessionKey, RecursiveReadWriteLock.CreateSessionLock(clock), clock, () -> true)
        using let subscription = events.SubscribeRecorded()
        let driver = TurnLoopDriver(events, cancellation, clock)
        let config = ScriptedModelClient.Config() with {
            MaxSlowStreamRetries = if mode == "hoisted-slow-limit-one" { 1U } else { 0U },
            MaxRetries = if mode == "no-retries" { 0U } else { 5U }
        }
        let work = TurnRunWork(config, client, ContinuationState(RetryBudgetRemaining: mode != "budget"),
            AgentId: if mode == "subagent" { "child" } else { nil })
        using let run = cancellation.BeginRun()
        let pending = driver.RunAsync(work, run)
        let limit = TestWatchdog.Timeout
        let retries = slowTimeout || mode is ("success" or "hoisted-503" or "hoisted-timeout" or "exhausted" or "subagent" or "repeat" or "cancel" or "explicit")
        if retries {
            let delay = await clock.Armed.Reader.ReadAsync().AsTask().WaitAsync(limit)
            if mode == "repeat" { Assert.InRange(delay.TotalMilliseconds, 400.0, 600.0) }
            else { Assert.Equal(TimeSpan.FromSeconds(1), delay) }
            clock.Advance(delay - TimeSpan.FromMilliseconds(1))
            Assert.Equal(1, handler.Attempts)
            if mode == "cancel" { await cancellation.AbortAsync() }
            else { clock.Advance(TimeSpan.FromMilliseconds(1)) }
        }
        let extraRetries = if mode == "exhausted" { int32(work.Config.MaxRetries) - 1 }
                           else if mode is ("hoisted-503" or "hoisted-timeout" or "hoisted-slow-limit-one") { 1 } else { 0 }
        for i in Enumerable.Range(2, extraRetries) {
            let delay = await clock.Armed.Reader.ReadAsync().AsTask().WaitAsync(limit)
            Assert.Equal(i, handler.Attempts)
            Assert.Equal(TimeSpan.FromSeconds(1), delay)
            clock.Advance(delay)
        }
        let result = await pending.WaitAsync(limit)
        await events.DrainAsync().WaitAsync(limit)
        let progress = List[RecordedSessionEvent]()
        let notices = List[RecordedSessionEvent]()
        let failures = List[RecordedSessionEvent]()
        while subscription.Reader.TryRead(out let record) {
            if record.Type == "assistant.turn_retry" { progress.Add(record) }
            if record.Type == "session.info" { notices.Add(record) }
            if record.Type == "model.call_failure" { failures.Add(record) }
        }
        Assert.Equal(if retries && mode != "cancel" { 1 + extraRetries } else { 0 }, progress.Count)
        Assert.Equal(if mode == "subagent" { 0 } else { progress.Count }, notices.Count)
        for i in Enumerable.Range(0, progress.Count) {
            let item = progress[i]
            Assert.True(item.Ephemeral)
            let reason = if i == 1 && (mode == "hoisted-timeout" || slowTimeout) { "streaming_error" } else { "api_error" }
            Assert.Equal(reason, item.Snapshot().Data.GetProperty("reason").GetString())
        }
        for i in Enumerable.Range(0, notices.Count) {
            let item = notices[i]
            Assert.True(item.Ephemeral)
            let data = item.Snapshot().Data
            Assert.Equal("model_retry", data.GetProperty("infoType").GetString())
            let key = if i == 1 && (mode == "hoisted-timeout" || slowTimeout) { StringKeys.S05_008 } else { StringKeys.S05_009 }
            Assert.Equal(InterfaceStrings.Format(key), data.GetProperty("message").GetString())
        }
        if mode is ("hoisted-503" or "hoisted-timeout" or "exhausted") {
            Assert.Equal(if mode == "exhausted" { 2 + extraRetries } else { 2 }, failures.Count)
            for i in Enumerable.Range(0, failures.Count) {
                let expectedKind = if i == 1 && mode == "hoisted-timeout" { "transport" } else { "api" }
                Assert.Equal(expectedKind, failures[i].Snapshot().Data.GetProperty("failureKind").GetString())
            }
        }
        let first = JsonElement.Parse(handler.Requests[0].Body)
        Assert.Equal(if mode == "absent-inline" { Array.Empty[int32]() } else { []int32{1, 3} },
            AnthropicRequest.InlineSystemIndices(first))
        if !retries || mode == "cancel" {
            Assert.Equal(1, handler.Attempts)
            Assert.False(clock.Armed.Reader.TryRead(out _))
            let failed = Assert.IsType[RunResult.Failed](result)
            if mode is ("budget" or "no-retries") { Assert.IsType[FailedRun.RetriesExhausted](failed.Failure) }
            else if mode == "cancel" { Assert.IsType[FailedRun.AbortedRun](failed.Failure) }
            else { Assert.IsType[FailedRun.RawApiFailure](failed.Failure) }
            return
        }
        let attempts = 2 + extraRetries
        Assert.Equal(attempts, handler.Attempts)
        let retry = JsonElement.Parse(handler.Requests[1].Body)
        Assert.Empty(AnthropicRequest.InlineSystemIndices(retry))
        let marker = ",\"cache_control\":{\"type\":\"ephemeral\"}"
        Assert.Equal("[{\"type\":\"text\",\"text\":\"first\"$marker},{\"type\":\"text\",\"text\":\"second\"}," +
            "{\"type\":\"text\",\"text\":\"third\"$marker}]", retry.GetProperty("system").GetRawText())
        Assert.Equal("[{\"role\":\"user\",\"content\":[{\"type\":\"text\",\"text\":\"one\"}," +
            "{\"type\":\"text\",\"text\":\"adjacent\"},{\"type\":\"text\",\"text\":\"two\"$marker}]}]",
            retry.GetProperty("messages").GetRawText())
        Assert.NotEqual(handler.Requests[0].Headers["x-request-id"], handler.Requests[1].Headers["x-request-id"])
        for i in Enumerable.Range(2, extraRetries) { Assert.Equal(handler.Requests[1].Body, handler.Requests[i].Body) }
        if mode == "repeat" {
            let failed = Assert.IsType[RunResult.Failed](result)
            let failure = Assert.IsType[FailedRun.RawApiFailure](failed.Failure)
            Assert.Equal("Provider error: 400 status code (no body)", failed.Message)
            Assert.Equal(handler.Requests[1].Headers["x-request-id"],
                Assert.IsType[AttemptOutcome.ApiError](failure.LastAttempt).LastRequestId)
        } else if slowTimeout {
            Assert.False(clock.Armed.Reader.TryRead(out _))
            let failed = Assert.IsType[RunResult.Failed](result)
            let failure = Assert.IsType[FailedRun.RetriesExhausted](failed.Failure)
            Assert.IsType[AttemptOutcome.NonApiRetry](failure.LastAttempt)
            Assert.Null(failure.LastApiError)
            Assert.Equal(1U + uint32(extraRetries), failure.RetryCount)
            Assert.Equal(TimeSpan.FromSeconds(1 + extraRetries), failure.TotalWait)
            let elapsed = if extraRetries == 0 { "601" } else { "602" }
            let last = "Request to https://api.anthropic.com timed out."
            let summary = InterfaceStrings.Format(StringKeys.S05_005, 1, []StringSlot{
                StringSlot("attempts", if extraRetries == 0 { "2" } else { "3" }), StringSlot("seconds", elapsed),
                StringSlot("last error", last)
            })
            Assert.Equal("Error: " + summary, failed.Message)
            Assert.Contains("($elapsed seconds elapsed) because the slow-stream retry limit was reached. Last error: $last", failed.Message)
        } else if mode == "exhausted" {
            Assert.False(clock.Armed.Reader.TryRead(out _))
            let failed = Assert.IsType[RunResult.Failed](result)
            let failure = Assert.IsType[FailedRun.RetriesExhausted](failed.Failure)
            Assert.Equal(5U, failure.RetryCount)
            Assert.Equal(TimeSpan.FromSeconds(5), failure.TotalWait)
            Assert.Equal("last-503", failure.LastRequestId)
            let last = "Provider error: 503 Unavailable"
            Assert.Equal(last, failure.LastMessage)
            let summary = InterfaceStrings.Format(StringKeys.S05_003, 1, []StringSlot{
                StringSlot("retries", "5"), StringSlot("seconds", "5.00"), StringSlot("request id", "last-503"),
                StringSlot("last error", last)
            })
            Assert.Equal(InterfaceStrings.Format(StringKeys.S05_004, []StringSlot{StringSlot("message value", summary)}) +
                InterfaceStrings.Format(StringKeys.S05_004, 1, []StringSlot{StringSlot("last API error message", last)}), failed.Message)
            Assert.Equal("Error: Failed to get response from the AI model; retried 5 times (total retry wait time: 5.00 seconds)" +
                " (Request-ID last-503) Last error: " + last + " (Cause: " + last + ")", failed.Message)
        } else {
            Assert.IsType[RunResult.Completed](result)
            Assert.IsType[RunResult.Completed](await driver.RunAsync(work, run).WaitAsync(limit))
            Assert.Equal(attempts + 1, handler.Attempts)
            Assert.Equal(handler.Requests[0].Body, handler.Requests[attempts].Body)
        }
    }

    @Fact
    public async func RetrySharesCallIdButStartsAFreshProviderRequest() Task {
        let handler = CaptureHandler()
        using let fetch = FixtureFetch(handler)
        let key = Key("openai")
        using let registry = Registry(key, ProviderConfig{})
        let attempts = List[ProviderAttemptMetadata]()
        let outcome Func[ProviderAttemptMetadata, AttemptOutcome] = attempt -> {
            attempts.Add(attempt)
            return switch attempts.Count {
                case 1: AttemptOutcome.NonApiRetry(nil, 0.0, "streaming_error", "interrupted response")
                case 2: AttemptOutcome.ContinuationAdded(nil)
                default: AttemptOutcome.ResponseEmitted(nil)
            }
        }
        let client = ProviderModelClient(_ -> Turn(fetch, registry, key, fixtureAgent), _ -> JsonElement.Parse("{}"),
            FixtureStreamReader(outcome))
        let clock = PlacementRetryClock()
        using let cancellation = SessionTurnCancellation()
        using let events = SessionEventCore(RegistryKey.Issue("call-id"), RecursiveReadWriteLock.CreateSessionLock(clock), clock, () -> true)
        let driver = TurnLoopDriver(events, cancellation, clock)
        let work = TurnRunWork(ScriptedModelClient.Config(), client, ContinuationState())
        using let run = cancellation.BeginRun()

        Assert.IsType[RunResult.Completed](await driver.RunAsync(work, run))
        Assert.Equal(3, attempts.Count)
        Assert.Equal(attempts[0].CallId, attempts[1].CallId)
        Assert.NotEqual(attempts[0].CallId, attempts[2].CallId)
        Assert.Equal[string]([]string{"conversation-user", "conversation-user", "conversation-agent"},
            attempts.Select(attempt -> attempt.InteractionType))
        Assert.Equal(3, attempts.Select(a -> a.CorrelationId).Distinct(StringComparer.Ordinal).Count())
        Assert.Equal(3, attempts.Select(a -> a.RequestId).Distinct(StringComparer.Ordinal).Count())
        for i in Enumerable.Range(0, 3) {
            Assert.Equal(attempts[i].RequestId, handler.Requests[i].Headers["x-request-id"])
        }
    }

    @Theory
    @InlineData("malformed")
    @InlineData("oversized")
    @InlineData("too-deep")
    public func InvalidEmbeddedSpendLimitDoesNotVetoRetry(mode string) {
        let limit = "\"error\":{\"details\":{\"error_code\":\"enforced_spend_limit_reached\"}}"
        let embedded = switch mode {
            case "malformed": "429 {" + limit + "} trailing"
            case "oversized": "429 {" + String(' ', 16384) + limit + "}"
            default: "429 {" + limit + ",\"extra\":" + String('[', 17) + "0" + String(']', 17) + "}"
        }
        let wire = WireError(429, nil, "{\"error\":{\"message\":" + JsonSerializer.Serialize(embedded) + "}}")
        let failure = ProviderErrors.Classify(wire, ProviderKind.Anthropic, "https://api.anthropic.com", "fixture", TimeProvider.System)
        let api = AttemptOutcome.ApiError(failure.Class, JsonElement.Parse("{\"status\":429}"), nil, nil, false, false, false,
            nil, failure.Message, wire: wire, providerFailure: failure)
        let plan = ApiRetryPolicy.Plan(ScriptedModelClient.Config(), TurnRetryBudget(), api, TimeProvider.System)
        Assert.Equal("rate_limit", plan?.Reason)
    }

    @Theory
    @InlineData(402, true, "{\"error\":{\"type\":\"billing_error\"}}", "out_of_credits", "billing_error")
    @InlineData(429, true, "{\"error\":{\"details\":{\"error_code\":\"enforced_spend_limit_reached\"}}}", "out_of_credits", "enforced_spend_limit_reached")
    @InlineData(400, true, "{\"error\":{\"message\":\"Your credit balance is too low.\"}}", "out_of_credits", "other")
    @InlineData(400, true, "{\"message\":\"You have reached your specified spend limit.\"}", "out_of_credits", "other")
    @InlineData(429, true, "{\"error\":{\"type\":\"ramp_limit_exceeded\"}}", "rate_limit", "ramp_limit_exceeded")
    @InlineData(529, true, "{\"error\":{\"type\":\"overloaded_error\"}}", "rate_limit", "overloaded_error")
    @InlineData(429, false, "{\"error\":{\"code\":\"credit_balance_exhausted\"}}", "out_of_credits", "credit_balance_exhausted")
    @InlineData(429, false, "{\"error\":{\"code\":\"organization_spend_limit_exceeded\"}}", "out_of_credits", "organization_spend_limit_exceeded")
    @InlineData(429, false, "{\"error\":{\"code\":\"project_spend_limit_exceeded\"}}", "out_of_credits", "project_spend_limit_exceeded")
    @InlineData(429, false, "{\"error\":{\"code\":\"organization_usage_limit_exceeded\"}}", "out_of_credits", "organization_usage_limit_exceeded")
    @InlineData(429, false, "{\"error\":{\"code\":\"insufficient_quota\"}}", "out_of_credits", "insufficient_quota")
    @InlineData(429, false, "{\"error\":{\"code\":\"billing_hard_limit_reached\"}}", "out_of_credits", "billing_hard_limit_reached")
    @InlineData(429, false, "{\"error\":{\"type\":\"insufficient_quota\"}}", "out_of_credits", "insufficient_quota")
    @InlineData(429, false, "{\"error\":{\"code\":\"slow_down\"}}", "rate_limit", "slow_down")
    @InlineData(503, false, "{\"error\":{\"code\":\"server_is_overloaded\"}}", "rate_limit", "server_is_overloaded")
    @InlineData(429, false, "{\"error\":{\"code\":\"quota_exceeded\"}}", "rate_limit", "other")
    @InlineData(429, true, "{\"error\":{\"code\":\"insufficient_quota\"}}", "rate_limit", "other")
    @InlineData(429, false, "{\"error\":{\"details\":{\"error_code\":\"enforced_spend_limit_reached\"}}}", "rate_limit", "other")
    @InlineData(400, false, "{\"error\":{\"message\":\"Your credit balance is too low.\"}}", "bad_request", "other")
    @InlineData(400, false, "{\"error\":{\"code\":\"content_policy_violation\"}}", "content_policy", "content_policy_violation")
    public func ProviderErrorSignalsAreScoped(int32Status int32, anthropic bool, body string, expected string, diagnostic string) {
        let kind = if anthropic { ProviderKind.Anthropic } else { ProviderKind.OpenAi }
        let wire = WireError(int32Status, Dictionary[string, []string](), body)
        let result = ProviderErrors.Classify(wire, kind, "https://provider.invalid/v1", "wire", TimeProvider.System)
        Assert.Equal(expected, result.Class)
        Assert.Equal(diagnostic, result.DiagnosticCode)
        Assert.Equal(expected is ("out_of_credits" or "bad_request" or "content_policy"), result.NeverRetry)
        if expected == "out_of_credits" && diagnostic == "other" { Assert.Null(result.Code) }
    }

    @Theory
    @InlineData("Anthropic", "details", "enforced_spend_limit_reached")
    @InlineData("Anthropic", "code,type", "billing_error")
    @InlineData("Anthropic", "code,type", "ramp_limit_exceeded")
    @InlineData("Anthropic", "code,type", "overloaded_error")
    @InlineData("OpenAi", "code", "credit_balance_exhausted")
    @InlineData("OpenAi", "code", "organization_spend_limit_exceeded")
    @InlineData("OpenAi", "code", "project_spend_limit_exceeded")
    @InlineData("OpenAi", "code", "organization_usage_limit_exceeded")
    @InlineData("OpenAi", "code,type", "insufficient_quota")
    @InlineData("OpenAi", "code", "billing_hard_limit_reached")
    @InlineData("OpenAi", "code", "slow_down")
    @InlineData("OpenAi", "code", "server_is_overloaded")
    @InlineData("all", "code,type", "content_filter")
    @InlineData("all", "code,type", "content_policy_violation")
    @InlineData("all", "code,type", "cyber_policy")
    @InlineData("all", "code,type", "invalid_prompt")
    @InlineData("none", "", "subscription_sharing_usage_limit_exceeded")
    @InlineData("none", "", "subscription_sharing_user_not_eligible")
    @InlineData("none", "", "unrecognized_code")
    @InlineData("none", "", "Billing_error")
    @InlineData("none", "", "INSUFFICIENT_QUOTA")
    @InlineData("none", "", "Content_Filter")
    public func DiagnosticCodeUsesClosedAllowList(providerScope string, allowedFields string, token string) {
        let fields = allowedFields.Split(',')
        let value = JsonSerializer.Serialize(token)
        for field in []string{"code", "type", "details"} {
            let property = if field == "details" { "\"details\":{\"error_code\":" + value + "}" }
                else { JsonSerializer.Serialize(field) + ":" + value }
            let wire = WireError(429, nil, "{\"error\":{" + property + "}}")
            for provider in Enum.GetValues[ProviderKind]() {
                let matchesProvider = providerScope == "all" || providerScope == provider.ToString()
                let expected = if matchesProvider && fields.Contains(field) { token } else { "other" }
                let result = ProviderErrors.Classify(wire, provider, "https://provider.invalid", "wire", TimeProvider.System,
                    sanitize: text -> text)
                Assert.True(result.DiagnosticCode == expected,
                    "$provider $field for $token: expected $expected, got ${result.DiagnosticCode}")
            }
        }
    }

    @Theory
    @InlineData(true, "{\"code\":\"billing_error\",\"type\":\"overloaded_error\",\"details\":{\"error_code\":\"enforced_spend_limit_reached\"}}",
        "enforced_spend_limit_reached", "out_of_credits", "enforced_spend_limit_reached", true)
    @InlineData(true, "{\"code\":\"ramp_limit_exceeded\",\"type\":\"overloaded_error\"}",
        "ramp_limit_exceeded", "rate_limit", "ramp_limit_exceeded", false)
    @InlineData(false, "{\"code\":\"credit_balance_exhausted\",\"type\":\"insufficient_quota\"}",
        "credit_balance_exhausted", "out_of_credits", "credit_balance_exhausted", true)
    @InlineData(false, "{\"code\":\"slow_down\",\"type\":\"insufficient_quota\"}",
        "insufficient_quota", "out_of_credits", "insufficient_quota", true)
    @InlineData(false, "{\"code\":\"slow_down\",\"type\":\"cyber_policy\"}", "slow_down", "rate_limit", "slow_down", false)
    @InlineData(false, "{\"code\":\"content_filter\",\"type\":\"cyber_policy\"}", "content_filter", "content_policy", "content_filter", true)
    @InlineData(true, "{\"code\":\"subscription_sharing_usage_limit_exceeded\",\"type\":\"billing_error\"}",
        "billing_error", "out_of_credits", "subscription_sharing_usage_limit_exceeded", true)
    @InlineData(false, "{\"code\":\"subscription_sharing_user_not_eligible\",\"type\":\"insufficient_quota\"}",
        "insufficient_quota", "authentication", "subscription_sharing_user_not_eligible", true)
    @InlineData(false, "{\"code\":123,\"type\":{},\"details\":{\"error_code\":true}}", "other", "rate_limit", nil, false)
    public func DiagnosticPrecedenceDoesNotChangeClassification(anthropic bool, error string, diagnostic string,
                                                                 classification string, code string?, neverRetry bool) {
        let provider = if anthropic { ProviderKind.Anthropic } else { ProviderKind.OpenAi }
        let wire = WireError(429, nil, "{\"error\":" + error + "}")
        let result = ProviderErrors.Classify(wire, provider, "https://provider.invalid", "wire", TimeProvider.System)
        Assert.Equal(diagnostic, result.DiagnosticCode)
        Assert.Equal(classification, result.Class)
        Assert.Equal(code, result.Code)
        Assert.Equal(neverRetry, result.NeverRetry)
    }

    @Fact
    public func ReconstructsFourEnvelopesAndStatusPrefixedJson() {
        let body = "{\"message\":\"Outer\",\"error\":{\"type\":\"wrapper\",\"error\":{\"error\":{\"error\":" +
            "{\"code\":\"insufficient_quota\",\"param\":\"input\",\"message\":\"See https://example.test/a, then https://example.test/b.\"}}}}}"
        let four = WireError(429, nil, body)
        Assert.Equal("insufficient_quota", four.Code)
        Assert.Equal("input", four.Param)
        Assert.Equal("wrapper", four.Type)
        Assert.Equal("See https://example.test/a, then https://example.test/b.", four.StructuredMessage)
        let result = ProviderErrors.Classify(four, ProviderKind.OpenAi, "https://provider.invalid", "wire", TimeProvider.System)
        Assert.Equal("out_of_credits", result.Class)
        Assert.Equal("https://example.test/a", result.Url)
        Assert.Equal(four.StructuredMessage, result.Message)
        Assert.Null(WireError(429, nil, "{\"error\":" + body + "}").Code)
        let wrapped = WireError(nil, nil, "{\"message\":\"402 {\\\"error\\\":{\\\"code\\\":\\\"billing_error\\\",\\\"message\\\":\\\"Buy credits\\\"}}\"}")
        Assert.Equal(402, wrapped.Status)
        Assert.Equal("billing_error", wrapped.Code)
        Assert.Equal("Buy credits", wrapped.EmbeddedMessage)
        Assert.Equal("402 status code (no body)", wrapped.Message)
        Assert.Equal("billing_error", wrapped.Error?.GetProperty("code").GetString())
        let gateway = WireError(nil, nil, "HTTP/1.1 429 Too Many Requests {\"error\":{\"code\":\"insufficient_quota\"}}")
        Assert.Equal(429, gateway.Status)
        Assert.Equal("insufficient_quota", gateway.Code)
        Assert.Equal("429 status code (no body)", gateway.Message)
        let stream = WireError(200, nil, "402 {\"message\":\"Buy credits\"}", midStream: true)
        Assert.Equal(402, stream.Status)
    }

    @Theory
    @InlineData("HTTP 502: {\"error\":{\"message\":\"Upstream unavailable\",\"metadata\":\"opaque-body-fixture\"}}", "502 status code (no body)")
    @InlineData("{\"error\":{\"message\":\"HTTP 502: {\\\"message\\\":\\\"Upstream unavailable\\\",\\\"body\\\":\\\"opaque-body-fixture\\\"}\"}}", "502 status code (no body)")
    @InlineData("{\"error\":{\"message\":\"Gateway: {\\\"metadata\\\":\\\"opaque-body-fixture\\\"}\"}}", "502 status code (no body)")
    @InlineData("{\"error\":{\"message\":\"Gateway: [\\\"opaque-body-fixture\\\"]\"}}", "502 status code (no body)")
    @InlineData("{\"error\":{\"message\":\"Gateway: {opaque-body-fixture\"}}", "502 status code (no body)")
    @InlineData("{\"message\":\"See https://[2001:db8::1]/status\"}", "502 status code (no body)")
    @InlineData("{\"error\":{\"message\":\"HTTP 502:  \\\"opaque-body-fixture\\\"\"}}", "502 status code (no body)")
    @InlineData("{\"message\":\"Gateway: \\\"opaque-body-fixture\\\"\"}", "502 status code (no body)")
    @InlineData("{\"message\":\"Gateway: HTTP 502: \\\"opaque-body-fixture\\\"\"}", "502 status code (no body)")
    @InlineData("{\"message\":\"502 \\\"opaque-body-fixture\\\"\"}", "502 status code (no body)")
    @InlineData("{\"message\":\"Gateway: 1234\"}", "502 status code (no body)")
    @InlineData("{\"message\":\"HTTP 502: Upstream unavailable\"}", "502 status code (no body)")
    @InlineData("{\"message\":\"HTTP/1.1 502 Bad Gateway \\\"opaque-body-fixture\\\"\"}", "502 status code (no body)")
    @InlineData("{\"message\":\"HTTP/1.1 502 Bad Gateway\"}", "502 status code (no body)")
    @InlineData("{\"message\":\"Upstream unavailable\\r\\nAuthorization: opaque-body-fixture\"}", "502 status code (no body)")
    @InlineData("{\"error\":{\"message\":\"Set-Cookie: opaque-body-fixture\"}}", "502 status code (no body)")
    @InlineData("{\"error\":{\"message\":\"Upstream unavailable\"}}", "502 Upstream unavailable")
    public func ProviderDisplayAcceptsOnlyStructuredPlainText(body string, expected string) {
        Assert.Equal(expected, WireError(502, nil, body).Message)
    }

    @Fact
    public func UndecodableWireFieldsDoNotHideUsableFields() {
        let body = "{\"message\":\"Valid fallback\",\"error\":{\"type\":\"invalid_request_error\"," +
            "\"message\":\"\\uD800\",\"code\":\"\\uDC00\",\"error\":{\"code\":\"insufficient_quota\",\"param\":\"\\uD800\"}}}"
        let wire = WireError(429, nil, body)
        Assert.Equal(429, wire.Status)
        Assert.Equal("429 Valid fallback", wire.Message)
        Assert.Equal("insufficient_quota", wire.Code)
        Assert.Null(wire.Param)
        Assert.False(AnthropicRequest.RejectsInlineSystem(WireError(400, nil, body), []int32{0}))
        let failure = ProviderErrors.Classify(wire, ProviderKind.OpenAi, "https://provider.invalid/v1", "wire", TimeProvider.System)
        Assert.Equal("out_of_credits", failure.Class)
        Assert.Equal("Valid fallback", failure.Message)
    }

    @Theory
    @InlineData(402, false, "{}", "You've run out of credits with your model provider.")
    @InlineData(402, false, "{\"message\":\"Top-level message\"}", "Top-level message")
    @InlineData(429, false, "{\"message\":\"Top-level\",\"error\":{\"code\":\"insufficient_quota\",\"message\":\"Contact billing\"}}", "Contact billing")
    @InlineData(400, true, "{\"error\":{\"message\":\"Your credit balance is too low.\"}}", "Your credit balance is too low.")
    public async func ErrorSummaryOutOfCreditsIsNeverRetried(status int32, anthropic bool, body string, expected string) Task {
        let clock = PlacementRetryClock()
        let handler = CaptureHandler(script: (_ int32) -> {
            let response = HttpResponseMessage(HttpStatusCode(status))
            response.Content = StringContent(body)
            let _ = response.Headers.TryAddWithoutValidation("x-should-retry", "true")
            return response
        })
        using let fetch = FixtureFetch(handler)
        let provider = if anthropic { "anthropic" } else { "openai" }
        let key = Key(provider)
        using let registry = Registry(key, ProviderConfig{Type: ProviderConfigType(provider), ApiKey: "fixture"})
        let client = ProviderModelClient(_ -> Turn(fetch, registry, key, fixtureAgent), _ -> JsonElement.Parse("{}"))
        using let cancellation = SessionTurnCancellation()
        using let events = SessionEventCore(RegistryKey.Issue("credits"), RecursiveReadWriteLock.CreateSessionLock(clock), clock, () -> true)
        using let run = cancellation.BeginRun()
        let pending = TurnLoopDriver(events, cancellation, clock).RunAsync(
            TurnRunWork(ScriptedModelClient.Config(), client, ContinuationState()), run)
        let failed = Assert.IsType[RunResult.Failed](await pending.WaitAsync(TestLiveness.Watchdog))
        let api = Assert.IsType[AttemptOutcome.ApiError](failed.Failure.LastAttempt)
        Assert.Equal("out_of_credits", api.ResultClass)
        Assert.Equal(expected, failed.Message)
        if body == "{}" { Assert.Equal(InterfaceStrings.Format(StringKeys.SX_020), failed.Message) }
        Assert.Equal(1, handler.Attempts)
        Assert.False(clock.Armed.Reader.TryRead(out _))
    }

    @Theory
    @InlineData("Anthropic event order violation")
    @InlineData("SSE line or event limit")
    @InlineData("Anthropic tool input JSON unparseable")
    @InlineData("Tool call truncated by output limit")
    @InlineData("No provider configured or usable")
    @InlineData("Provider model missing")
    @InlineData("Out of credits")
    @InlineData("Output reservation ≥ context window")
    @InlineData("Model lacks vision")
    @InlineData("Provider-signed reasoning from another family")
    public async func ImplementedErrorSummaryRowsMatchSpec(row string) Task {
        switch row {
            case "Anthropic event order violation":
                AnthropicStreamTests().RejectsOutOfOrderBlockStarts()
            case "SSE line or event limit": {
                await ModelAdapterReportsDistinctIncompleteStreamReasons("xxxxxxxx",
                    InterfaceStrings.Format(StringKeys.S06_090), SseLimit.Line)
                await ModelAdapterReportsDistinctIncompleteStreamReasons("data: é\ndata: é\n",
                    InterfaceStrings.Format(StringKeys.S06_091), SseLimit.Event)
            }
            case "Anthropic tool input JSON unparseable": {
                let stream = AnthropicStreamTests()
                stream.OnlyRunnableCallsCanReachTheExecutor("{\"path\":\"test\",", true, "end_turn", false, true)
                stream.OnlyRunnableCallsCanReachTheExecutor("x", true, "end_turn", false, false)
            }
            case "Tool call truncated by output limit":
                AnthropicStreamTests().InterruptionBlocksOnlyAnIncompleteTerminalCall("max_tokens", "{\"path\":\"test\",}", true)
            case "No provider configured or usable": {
                NoModelFailsBeforeAnyHttp(false, nil)
                NoModelFailsBeforeAnyHttp(true, nil)
            }
            case "Provider model missing":
                NoModelFailsBeforeAnyHttp(true, "api-key-fixture")
            case "Out of credits": {
                await ErrorSummaryOutOfCreditsIsNeverRetried(402, false, "{}", InterfaceStrings.Format(StringKeys.SX_020))
                await ErrorSummaryOutOfCreditsIsNeverRetried(429, false,
                    "{\"error\":{\"code\":\"insufficient_quota\",\"message\":\"Contact billing\"}}", "Contact billing")
                await ErrorSummaryOutOfCreditsIsNeverRetried(400, true,
                    "{\"error\":{\"message\":\"Your credit balance is too low.\"}}", "Your credit balance is too low.")
            }
            case "Output reservation ≥ context window":
                TokenBudgetTests().AdvertisedLimitsHaveExactErrorsAndInvalidLimitsFail()
            case "Model lacks vision":
                HistoryPreparationTests().NonVisionReplacesEveryUserImageAndAppendsOneToolNotice(false)
            case "Provider-signed reasoning from another family":
                HistoryPreparationTests().ProjectsCompatibleReasoningAndSanitizesOnlySchemaNodes()
            default:
                throw ArgumentOutOfRangeException(nameof(row), row, "Unknown error summary row.")
        }
    }

    @Theory
    @InlineData("openai", "{\"error\":{\"code\":\"quota_exceeded\",\"message\":\"busy\"}}", "quota_exceeded", "other", "Retry-After", "7", 7.0)
    @InlineData("anthropic", "{\"error\":{\"details\":{\"error_code\":\"enforced_spend_limit_reached\"},\"message\":\"busy\"}}",
        "enforced_spend_limit_reached", "enforced_spend_limit_reached", "Retry-After", "7", 7.0)
    @InlineData("anthropic", "{\"error\":{\"details\":{\"error_code\":\"enforced_spend_limit_reached\"},\"message\":\"busy\"}}",
        "enforced_spend_limit_reached", "enforced_spend_limit_reached", "retry-after-ms", "750", nil)
    public async func GenericRateLimitCarriesRetryAfterAndOnlySafeDiagnosticCode(provider string, body string, code string,
                                                                                 diagnostic string, header string, value string,
                                                                                 seconds float64?) Task {
        let handler = CaptureHandler(script: (_ int32) -> {
            let response = HttpResponseMessage(HttpStatusCode.TooManyRequests)
            response.Content = StringContent(body)
            let _ = response.Headers.TryAddWithoutValidation(header, value)
            let _ = response.Headers.TryAddWithoutValidation("x-should-retry", "false")
            return response
        })
        using let fetch = FixtureFetch(handler)
        let key = Key(provider)
        using let registry = Registry(key, ProviderConfig{Type: ProviderConfigType(provider), ApiKey: "fixture"})
        let client = ProviderModelClient(_ -> Turn(fetch, registry, key, fixtureAgent), _ -> JsonElement.Parse("{}"))
        let clock = ManualTimeProvider()
        using let events = SessionEventCore(RegistryKey.Issue("rate-limit"), RecursiveReadWriteLock.CreateSessionLock(clock), clock, () -> true)
        using let delivery = events.SubscribeBroadcast()
        using let cancellation = SessionTurnCancellation()
        using let run = cancellation.BeginRun()
        let result = Assert.IsType[RunResult.Failed](await TurnLoopDriver(events, cancellation, clock).RunAsync(
            TurnRunWork(ScriptedModelClient.Config(), client, ContinuationState()), run))
        let api = Assert.IsType[AttemptOutcome.ApiError](result.Failure.LastAttempt)
        Assert.Equal("rate_limit", api.ResultClass)
        Assert.Equal(seconds, api.ProviderFailure?.RetryAfterSeconds)
        Assert.Equal(code, api.ProviderFailure?.Code)
        Assert.False(api.ProviderFailure!!.NeverRetry)
        let failures = List[JsonElement]()
        while delivery.TryRead(out let record) {
            if record.Type == "model.call_failure" { failures.Add(record.Snapshot().Data) }
        }
        let data = Assert.Single(failures)
        Assert.Equal(429, data.GetProperty("statusCode").GetInt32())
        Assert.Equal("rate_limit", data.GetProperty("errorType").GetString())
        Assert.Equal(diagnostic, data.GetProperty("errorCode").GetString())
    }

    @Theory
    @InlineData(0, nil, nil)
    @InlineData(403, "cyber_policy", "query")
    @InlineData(401, nil, "authentication")
    @InlineData(403, nil, "authentication")
    @InlineData(402, nil, "quota")
    @InlineData(429, "insufficient_quota", "quota")
    @InlineData(429, "subscription_sharing_usage_limit_exceeded", "quota")
    @InlineData(429, "subscription_sharing_user_not_eligible", "authentication")
    @InlineData(429, nil, "rate_limit")
    @InlineData(429, "content_policy_violation", "rate_limit")
    @InlineData(400, "context_length_exceeded", "context_limit")
    @InlineData(400, nil, "context_limit")
    @InlineData(400, "invalid_parameter", "query")
    public async func TerminalProviderRowsUseFirstMatch(status int32, code string?, expected string?) Task {
        let clock = ManualTimeProvider()
        let detail = if status == 400 && code == nil { "Prompt is too long [private details]" } else { "Provider details" }
        let handler = CaptureHandler(script: (_ int32) -> {
            let response = HttpResponseMessage(HttpStatusCode(status))
            response.Content = StringContent("{\"error\":{\"code\":" + JsonSerializer.Serialize(code) +
                ",\"type\":\"invalid_request_error\",\"param\":\"messages[0].content[1]\",\"message\":" +
                JsonSerializer.Serialize(detail) + "}}")
            let _ = response.Headers.TryAddWithoutValidation("request-id", "req-59")
            let _ = response.Headers.TryAddWithoutValidation("retry-after", "7")
            let _ = response.Headers.TryAddWithoutValidation("x-should-retry", "false")
            return response
        })
        using let fetch = FixtureFetch(handler)
        let key = Key("openai")
        using let registry = Registry(key, ProviderConfig{Type: ProviderConfigType("openai"), ApiKey: "fixture"})
        let client = ProviderModelClient(_ -> Turn(fetch, registry, key, fixtureAgent), _ -> JsonElement.Parse("{}"))
        using let events = SessionEventCore(RegistryKey.Issue("terminal"), RecursiveReadWriteLock.CreateSessionLock(clock), clock, () -> true)
        using let cancellation = SessionTurnCancellation()
        using let run = cancellation.BeginRun()
        if status == 0 { await run.CancelAsync() }
        let config = ScriptedModelClient.Config()
        let result = await TurnLoopDriver(events, cancellation, clock).RunAsync(
            TurnRunWork(config, client, ContinuationState(), OriginatingMessageId: "p03-59-message"), run)
        Assert.Equal("ok", result.Outcome.Kind)
        let errors = events.Read(nil, 100).Where(item -> item.Type == "session.error")
        if expected == nil {
            Assert.Empty(errors)
            Assert.Empty(handler.Requests)
            Assert.Equal("user_abort", result.Outcome.TerminalReason)
            Assert.Null(result.Outcome.LifecycleFailed)
            return
        }
        Assert.Single(handler.Requests)
        Assert.True(result.Outcome.LifecycleFailed)
        Assert.Null(result.Outcome.TerminalReason)
        let data = Assert.Single(errors).Snapshot().Data
        Assert.Equal(expected, data.GetProperty("errorType").GetString())
        let message = data.GetProperty("message").GetString()!!
        if expected == "rate_limit" {
            Assert.Equal("rate_limited", result.Outcome.ErrorCode)
            Assert.Equal(7.0, result.Outcome.RetryAfterSeconds)
            Assert.Equal("rate_limited", data.GetProperty("errorCode").GetString())
        } else {
            Assert.Null(result.Outcome.ErrorCode)
            Assert.Null(result.Outcome.RetryAfterSeconds)
        }
        if status == 400 && code == nil {
            Assert.Equal("Provider error: 400 status code (no body)", message)
        } else if code == "cyber_policy" {
            Assert.Equal("rewind_conversation", data.GetProperty("remediation").GetString())
            Assert.EndsWith("Provider details", message)
        } else if code == "subscription_sharing_usage_limit_exceeded" {
            Assert.Equal(InterfaceStrings.Format(StringKeys.S06_021), message)
        } else if code == "subscription_sharing_user_not_eligible" {
            Assert.Equal(InterfaceStrings.Format(StringKeys.S06_022), message)
        } else if code == "invalid_parameter" {
            let safeError = "Provider error: 400 Provider details"
            Assert.Equal("Execution failed: " + safeError, message)
            Assert.Equal(InterfaceStrings.Format(StringKeys.S05_012, []StringSlot{StringSlot("error", safeError)}), message)
            Assert.Equal("p03-59-message", data.GetProperty("originatingMessageId").GetString())
            Assert.Equal("req-59", data.GetProperty("providerCallId").GetString())
            Assert.Equal(400, data.GetProperty("statusCode").GetInt32())
            Assert.Equal("invalid_parameter", data.GetProperty("providerErrorCode").GetString())
            Assert.Equal("invalid_request_error", data.GetProperty("providerErrorType").GetString())
            Assert.Equal("messages[0].content[1]", data.GetProperty("providerErrorParam").GetString())
        }
    }

    @Theory
    @InlineData("{\"error\":{\"message\":\"Prompt is too long\",\"error\":{\"message\":\"[diagnostic]\"}}}",
        "Provider error: 400 Prompt is too long")
    @InlineData("{\"error\":{\"message\":\"Outer\",\"error\":{\"message\":\"Prompt is too long [diagnostic]\",\"error\":{\"message\":\"[inner]\"}}}}",
        "Provider error: 400 Outer")
    @InlineData("HTTP 400: {\"message\":\"Prompt is too long\",\"error\":{\"message\":\"[diagnostic]\"}}",
        "Provider error: 400 status code (no body)")
    public func TerminalProviderContextLimitReadsAllEnvelopeMessages(body string, expectedMessage string) {
        let wire = WireError(400, Dictionary[string, []string](), body)
        let failure = ProviderErrors.Classify(wire, ProviderKind.OpenAi, "https://provider.invalid", nil, TimeProvider.System)
        let plan = TerminalErrorPlanner.Plan(TerminalErrorInput(failure.Message, Status: failure.Status,
            ContextLimit: failure.ContextLimit))
        Assert.Equal("context_limit", plan.ErrorType)
        Assert.Equal(expectedMessage, plan.Message)
    }

    @Theory
    @InlineData("first\nsecond", 1)
    @InlineData("Authorization:opaque", 1)
    @InlineData("a", 129)
    @InlineData("café", 1)
    public func TerminalProviderMetadataOmitsNonIdentifiers(fragment string, count int32) {
        let value = JsonSerializer.Serialize(string.Concat(Enumerable.Repeat(fragment, count)))
        let wire = WireError(400, nil, "{\"error\":{\"code\":" + value + ",\"type\":" + value + ",\"param\":" + value + "}}")
        let failure = ProviderErrors.Classify(wire, ProviderKind.OpenAi, "https://provider.invalid", nil, TimeProvider.System,
            _ -> throw InvalidOperationException("Invalid metadata reached the redactor."))
        let input = TerminalErrorInput(failure.Message, Status: failure.Status, Fields: failure.Fields)
        let data = TerminalErrorPlanner.Plan(input).Event(input, "fixture-message")!!.BuildRawData()
        Assert.False(data.TryGetProperty("providerErrorCode", out _))
        Assert.False(data.TryGetProperty("providerErrorType", out _))
        Assert.False(data.TryGetProperty("providerErrorParam", out _))
    }

    @Theory
    @InlineData(0, "http://127.0.0.1:11434/v1", "Cannot connect to Ollama at http://127.0.0.1:11434/v1. Is Ollama running?")
    @InlineData(1, "http://localhost:8080/v1", "Cannot connect to the local model server at http://localhost:8080/v1. Is it running?")
    @InlineData(2, "https://provider.invalid/v1", "Connection refused by https://provider.invalid/v1.")
    @InlineData(3, "https://provider.invalid/v1", "Request to https://provider.invalid/v1 timed out.")
    @InlineData(4, "https://provider.invalid/v1", "Model \"wire\" was not found at https://provider.invalid/v1.")
    @InlineData(5, "https://provider.invalid/v1", "Resource not found at https://provider.invalid/v1 (HTTP 404).")
    @InlineData(6, "https://provider.invalid/v1", "Provider error: 418 fixture")
    public async func ProviderErrorRewritesUseExactCatalogText(variant int32, url string, expected string) Task {
        let slots = switch variant {
            case 4: []StringSlot{StringSlot("url", url), StringSlot("model", "wire")}
            case 6: []StringSlot{StringSlot("message value", "418 fixture")}
            default: []StringSlot{StringSlot("url", url)}
        }
        if variant == 5 {
            let unknown = ProviderErrors.Classify(WireError(404, nil, "fixture"), ProviderKind.OpenAi, url, nil, TimeProvider.System)
            Assert.Equal("not_found", unknown.Class)
            Assert.Equal(expected, unknown.Message)
        } else {
            let handler = CaptureHandler(script: (_ int32) -> {
                if variant < 3 {
                    throw HttpRequestException(HttpRequestError.ConnectionError, "fixture",
                        SocketException(int32(SocketError.ConnectionRefused)))
                }
                if variant == 3 { throw TimeoutException() }
                let response = HttpResponseMessage(HttpStatusCode(if variant == 4 { 404 } else { 418 }))
                response.Content = StringContent("{\"message\":\"fixture\"}")
                return response
            })
            using let fetch = FixtureFetch(handler)
            let key = Key("openai")
            using let registry = Registry(key, ProviderConfig{BaseUrl: url})
            let client = ProviderModelClient(_ -> Turn(fetch, registry, key, fixtureAgent, model: "wire"), _ -> JsonElement.Parse("{}"))
            let result = await client.AttemptAsync(ModelContext(), _ -> ValueTask.CompletedTask, CancellationToken.None)
            let message = if variant < 4 {
                Assert.IsType[AttemptOutcome.NonApiRetry](result.Outcome).LastErrorMessage
            } else {
                let api = Assert.IsType[AttemptOutcome.ApiError](result.Outcome)
                if variant == 4 { Assert.Equal("model_not_found", api.ResultClass) }
                api.Message
            }
            Assert.Equal(expected, message)
        }
        Assert.Equal(expected, InterfaceStrings.Format(StringKeys.S06_088, variant, slots))
    }

    @Theory
    @InlineData(401)
    @InlineData(403)
    public func AuthenticationUsesExactCatalogText(status int32) {
        let url = "https://provider.invalid/v1"
        let failure = ProviderErrors.Classify(WireError(status, nil, "credential rejected"), ProviderKind.OpenAi, url, "wire",
            TimeProvider.System)
        Assert.Equal("authentication", failure.Class)
        Assert.Equal("Authentication failed with provider at $url (HTTP $status).\n" +
            "  Check the provider's credential (apiKey, apiKeyCommand, bearerToken or the bearer-token callback).", failure.Message)
        Assert.Equal(InterfaceStrings.Format(StringKeys.SX_014, []StringSlot{StringSlot("baseUrl", url),
            StringSlot("status", status.ToString())}), failure.Message)
    }

    @Theory
    @InlineData(401, "{\"message\":\"rejected\"}", "Authentication failed with provider at https://provider.invalid/v1 (HTTP 401).\n  Check the provider's credential (apiKey, apiKeyCommand, bearerToken or the bearer-token callback).")
    @InlineData(404, "{\"message\":\"missing\"}", "Model \"fixture\" was not found at https://provider.invalid/v1.")
    @InlineData(418, "{\"error\":{\"metadata\":{\"token\":\"opaque-body-fixture\"}}}", "Provider error: 418 status code (no body)")
    @InlineData(418, "opaque-body-fixture", "Provider error: 418 status code (no body)")
    @InlineData(418, "{\"message\":\"418 {\\\"token\\\":\\\"opaque-body-fixture\\\"}\"}", "Provider error: 418 status code (no body)")
    @InlineData(502, "{\"message\":\"HTTP/1.1 502 Bad Gateway \\\"opaque-body-fixture\\\"\"}", "Provider error: 502 status code (no body)")
    @InlineData(502, "{\"message\":\"Error from provider: \\\"opaque-body-fixture\\\"\"}", "Provider error: 502 status code (no body)")
    @InlineData(402, "{\"message\":\"Complete payment at checkout?access_token=opaque-fixture-token\"}", "402 status code (no body)")
    @InlineData(402, "{\"message\":\"Complete payment at checkout%3Faccess_token%3Dopaque-fixture-token\"}", "402 status code (no body)")
    @InlineData(502, "{\"message\":\"The provider is temporarily unavailable.\"}", "Provider error: 502 The provider is temporarily unavailable.")
    @InlineData(418, "{\"error\":{\"message\":\"\\uD800\",\"code\":\"\\uDC00\"}}", "Provider error: 418 status code (no body)")
    @InlineData(418, "{\"error\":{\"message\":\"Rejected header-fixture-secret\",\"code\":\"fixture\",\"type\":\"gateway?token=opaque-body-fixture\",\"param\":\"query-fixture-secret\"}}",
        "Provider error: 418 Rejected ******")
    @InlineData(402, "{\"error\":{\"message\":\"Billing rejected header-fixture-secret\"}}", "Billing rejected ******")
    public async func FailurePublicationOmitsQueryAndOpaqueBodySecrets(status int32, body string, expected string) Task {
        let clock = ManualTimeProvider()
        let filter = RedactionFilter(clock)
        let handler = CaptureHandler(script: (_ int32) -> {
            let response = HttpResponseMessage(HttpStatusCode(status))
            response.Content = StringContent(body)
            let _ = response.Headers.TryAddWithoutValidation("x-should-retry", "false")
            let _ = response.Headers.TryAddWithoutValidation("request-id", "raw response header opaque-body-fixture")
            return response
        })
        using let fetch = EngineFetch(LaunchConfiguration(), clock, _ -> nil, _ -> {}, redaction: filter,
            buildClient: _ -> HttpMessageInvoker(handler))
        let key = Key("openai")
        let config = ProviderConfiguration.Validate(ProviderConfig{
            BaseUrl: "https://provider.invalid/v1?key=query-fixture-secret&delimiter=%22", ApiKey: "header-fixture-secret"
        }, filter, _ -> {})
        using let registry = ProviderRegistry([]ProviderInstance{ProviderInstance(key.Id, config)})
        let client = ProviderModelClient(_ -> Turn(fetch, registry, key, fixtureAgent), _ -> JsonElement.Parse("{}"))
        using let events = SessionEventCore(RegistryKey.Issue("safe-error"), RecursiveReadWriteLock.CreateSessionLock(clock), clock, () -> true)
        using let delivery = events.SubscribeBroadcast()
        using let cancellation = SessionTurnCancellation()
        using let run = cancellation.BeginRun()
        let work = TurnRunWork(ScriptedModelClient.Config(), client, ContinuationState())
        let result = Assert.IsType[RunResult.Failed](await TurnLoopDriver(events, cancellation, clock).RunAsync(work, run))
        let api = Assert.IsType[AttemptOutcome.ApiError](result.Failure.LastAttempt)
        Assert.Equal(expected, api.Message)
        Assert.Null(api.LastRequestId)
        Assert.DoesNotContain("query-fixture-secret", result.Message)
        Assert.DoesNotContain("header-fixture-secret", result.Message)
        Assert.DoesNotContain("opaque-body-fixture", result.Message)
        Assert.Equal("?key=query-fixture-secret&delimiter=%22", Assert.Single(handler.Requests).Url.Query)
        let failures = List[JsonElement]()
        while delivery.TryRead(out let record) {
            if record.Type == "model.call_failure" { failures.Add(record.Snapshot().Data) }
        }
        let diagnostic = Assert.Single(failures).GetRawText()
        Assert.DoesNotContain("query-fixture-secret", diagnostic)
        Assert.DoesNotContain("header-fixture-secret", diagnostic)
        Assert.DoesNotContain("opaque-body-fixture", diagnostic)
        Assert.Equal(api.Message, failures[0].GetProperty("errorMessage").GetString())
        let terminal = Assert.Single(events.Read(nil, 100), item -> item.Type == "session.error").Snapshot().Data.GetRawText()
        Assert.DoesNotContain("query-fixture-secret", terminal)
        Assert.DoesNotContain("header-fixture-secret", terminal)
        Assert.DoesNotContain("opaque-body-fixture", terminal)
    }

    @Fact
    public async func EchoedRequestUrlCannotPublishQueryCredentials() Task {
        let clock = ManualTimeProvider()
        let filter = RedactionFilter(clock)
        let handler = CaptureHandler(echoRequest: (url Uri) -> {
            let response = HttpResponseMessage(HttpStatusCode.PaymentRequired)
            let echo = url.AbsoluteUri.Replace("%20", "+", StringComparison.Ordinal) + "#first-fragment"
            let message = "Billing is at " + echo + " or https://echo%3Fuser:echo-password@other.invalid/pay?other=unregistered#fragment" +
                " or https%3A%2F%2Fencoded.invalid%2Fpay%3Fkey%3Dunregistered%23fragment or /relative?x=unregistered" +
                " with decoded/fixture+token, form fixture secret and shared-on-fixture-key"
            response.Content = StringContent("{\"error\":{\"message\":" + JsonSerializer.Serialize(message) + "}}")
            return response
        })
        using let fetch = EngineFetch(LaunchConfiguration(), clock, _ -> nil, _ -> {}, redaction: filter,
            buildClient: _ -> HttpMessageInvoker(handler))
        let key = Key("anthropic")
        let config = ProviderConfiguration.Validate(ProviderConfig{
            Type: ProviderConfigType("anthropic"),
            BaseUrl: "https://provider.invalid?key=decoded%2Ffixture%2Btoken&secret=form%20fixture%20secret&stream=on",
            ApiKey: "shared-on-fixture-key"
        }, filter, _ -> {})
        using let registry = ProviderRegistry([]ProviderInstance{ProviderInstance(key.Id, config)})
        let client = ProviderModelClient(_ -> Turn(fetch, registry, key, fixtureAgent), _ -> JsonElement.Parse("{}"))
        using let events = SessionEventCore(RegistryKey.Issue("echo-error"), RecursiveReadWriteLock.CreateSessionLock(clock), clock, () -> true)
        using let cancellation = SessionTurnCancellation()
        using let run = cancellation.BeginRun()
        let work = TurnRunWork(ScriptedModelClient.Config(), client, ContinuationState())
        let result = Assert.IsType[RunResult.Failed](await TurnLoopDriver(events, cancellation, clock).RunAsync(work, run))
        let api = Assert.IsType[AttemptOutcome.ApiError](result.Failure.LastAttempt)
        Assert.Equal("402 status code (no body)", result.Message)
        Assert.Null(api.ProviderFailure?.Url)
        Assert.Equal("?key=decoded%2Ffixture%2Btoken&secret=form%20fixture%20secret&stream=on", Assert.Single(handler.Requests).Url.Query)
        let diagnostic = Assert.Single(events.TailEphemeral().Where(item -> item.Type == "model.call_failure")).Snapshot().Data
        Assert.Equal(result.Message, diagnostic.GetProperty("errorMessage").GetString())
        Assert.Equal("decoded/fixture+token", filter.RedactLogText("decoded/fixture+token"))
    }

    @Fact
    public async func RedirectEchoCannotPublishQueryValuesFromAnyFollowedHop() Task {
        let handler = CaptureHandler(echoRequest: (url Uri) -> {
            if url.AbsolutePath != "/final" {
                let redirect = HttpResponseMessage(HttpStatusCode.TemporaryRedirect)
                redirect.Headers.Location = Uri(if url.AbsolutePath == "/middle" { "/final?key=final-fixture-key" }
                    else { "/middle?key=middle-fixture-key" }, UriKind.Relative)
                redirect.Content = StringContent("")
                return redirect
            }
            let response = HttpResponseMessage(HttpStatusCode.PaymentRequired)
            let message = "Billing is at " + url.GetLeftPart(UriPartial.Path) + " with keys initial-fixture-key, middle-fixture-key, final-fixture-key"
            response.Content = StringContent("{\"message\":" + JsonSerializer.Serialize(message) + "}")
            return response
        })
        using let fetch = FixtureFetch(handler)
        let key = Key("openai")
        using let registry = Registry(key, ProviderConfig{BaseUrl: "https://provider.invalid/v1?key=initial-fixture-key"})
        let client = ProviderModelClient(_ -> Turn(fetch, registry, key, fixtureAgent), _ -> JsonElement.Parse("{}"))
        let clock = ManualTimeProvider()
        using let events = SessionEventCore(RegistryKey.Issue("redirect-echo"), RecursiveReadWriteLock.CreateSessionLock(clock), clock, () -> true)
        using let cancellation = SessionTurnCancellation()
        using let run = cancellation.BeginRun()
        let work = TurnRunWork(ScriptedModelClient.Config(), client, ContinuationState())
        let result = Assert.IsType[RunResult.Failed](await TurnLoopDriver(events, cancellation, clock).RunAsync(work, run))
        let api = Assert.IsType[AttemptOutcome.ApiError](result.Failure.LastAttempt)
        let url = "https://provider.invalid/final"
        Assert.Equal("Billing is at " + url + " with keys ******, ******, ******", result.Message)
        Assert.Equal(url, api.ProviderFailure?.Url)
        let diagnostic = Assert.Single(events.TailEphemeral().Where(item -> item.Type == "model.call_failure")).Snapshot().Data
        Assert.Equal(result.Message, diagnostic.GetProperty("errorMessage").GetString())
        Assert.Equal([]string{"?key=initial-fixture-key", "?key=middle-fixture-key", "?key=final-fixture-key"},
            handler.Requests.Select(item -> item.Url.Query).ToArray())
    }

    @Fact
    public async func InFlightEndpointQueryDoesNotRedactAnotherSessionsAssistantMessage() Task {
        let clock = ManualTimeProvider()
        let filter = RedactionFilter(clock)
        let sent = TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously)
        let release = TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously)
        let limit = TimeSpan.FromSeconds(15)
        let handler = CaptureHandler(beforeResponse: () -> { let _ = sent.TrySetResult() },
            waitForResponse: () -> release.Task.WaitAsync(limit), status: HttpStatusCode.PaymentRequired,
            responseContent: () -> StringContent("{\"message\":\"Mode is on\"}"))
        using let fetch = EngineFetch(LaunchConfiguration(), clock, _ -> nil, _ -> {}, redaction: filter,
            buildClient: _ -> HttpMessageInvoker(handler))
        let key = Key("openai")
        let config = ProviderConfiguration.Validate(ProviderConfig{BaseUrl: "https://provider.invalid/v1?stream=on"}, filter, _ -> {})
        using let registry = ProviderRegistry([]ProviderInstance{ProviderInstance(key.Id, config)})
        let client = ProviderModelClient(_ -> Turn(fetch, registry, key, fixtureAgent), _ -> JsonElement.Parse("{}"))
        let sending = RegistryKey.Issue("sending")
        let unrelated = RegistryKey.Issue("unrelated")
        using let events = SessionEventCore(sending, RecursiveReadWriteLock.CreateSessionLock(clock), clock, () -> true, redaction: filter)
        using let other = SessionEventCore(unrelated, RecursiveReadWriteLock.CreateSessionLock(clock), clock, () -> true, redaction: filter)
        using let cancellation = SessionTurnCancellation()
        using let run = cancellation.BeginRun()
        let pending = TurnLoopDriver(events, cancellation, clock).RunAsync(
            TurnRunWork(ScriptedModelClient.Config(), client, ContinuationState()), run)
        try {
            await sent.Task.WaitAsync(limit)
            let reply = JsonElement.Parse("{\"messageId\":\"reply\",\"content\":\"Carry on\"}")
            let recorded = await other.EmitAsync(unrelated.Id, EventEmission("assistant.message", reply), CancellationToken.None)
            Assert.Equal("Carry on", recorded.Snapshot().Data.GetProperty("content").GetString())
        } finally {
            let _ = release.TrySetResult()
        }
        let result = Assert.IsType[RunResult.Failed](await pending.WaitAsync(limit))
        Assert.Equal("Mode is ******", result.Message)
    }

    @Fact
    public func ConnectionRewritesRemoveUrlCredentials() {
        let uri = "http://fixture-user:fixture-password@127.0.0.1:11434/v1?key=query-fixture-secret"
        let refusal = TransportFailure.Classify("refused", socket: SocketError.ConnectionRefused)
        let timeout = TransportFailure.Classify("timed out", timeout: true)
        Assert.Equal("Cannot connect to Ollama at http://127.0.0.1:11434/v1. Is Ollama running?",
            ProviderErrors.RewriteTransport(refusal, uri))
        Assert.Equal("Request to http://127.0.0.1:11434/v1 timed out.", ProviderErrors.RewriteTransport(timeout, uri))
    }

    private sealed class PlacementRetryClock : TimeProvider {
        private let inner ManualTimeProvider = ManualTimeProvider()
        internal let Armed Channel[TimeSpan] = Channel.CreateUnbounded[TimeSpan]()

        internal func Advance(delta TimeSpan) -> inner.Advance(delta)
        public override func GetUtcNow() DateTimeOffset -> inner.GetUtcNow()
        public override func GetTimestamp() int64 -> inner.GetTimestamp()
        public override prop TimestampFrequency int64 -> inner.TimestampFrequency

        public override func CreateTimer(callback TimerCallback, state object?, dueTime TimeSpan, period TimeSpan) ITimer {
            let timer = inner.CreateTimer(callback, state, dueTime, period)
            let _ = Armed.Writer.TryWrite(dueTime)
            return timer
        }
    }

    @Theory
    @InlineData(500, "true", 1)
    @InlineData(500, "true", 0)
    @InlineData(500, "false", 1)
    @InlineData(401, "true", 1)
    public async func ContextLimitDoesNotRetryWithoutPromptReduction(status int32, hint string, maxRetries int32) Task {
        let clock = PlacementRetryClock()
        let handler = CaptureHandler(script: (_ int32) -> {
            let response = HttpResponseMessage(HttpStatusCode(status))
            response.Content = StringContent("{\"error\":{\"code\":\"context_length_exceeded\",\"message\":\"Prompt is too long\"}}")
            let _ = response.Headers.TryAddWithoutValidation("request-id", "req-context")
            let _ = response.Headers.TryAddWithoutValidation("x-should-retry", hint)
            return response
        })
        using let fetch = FixtureFetch(handler)
        let key = Key("anthropic")
        let model = "claude-sonnet-5.5"
        using let registry = Registry(key, ProviderConfig{Type: ProviderConfigType("anthropic"), ApiKey: "fixture",
            ModelId: model, ModelCapabilities: JsonElement.Parse(
                "{\"limits\":{\"max_output_tokens\":4096,\"max_context_window_tokens\":128000}}")})
        let turn = fetch.CreateProviderTurn(registry, key, "fixture/$model", model, model, nil,
            _ -> AnthropicConverter(_ -> throw NotSupportedException()), userAgent: fixtureAgent)
        let client = ProviderModelClient(_ -> turn, _ -> JsonElement.Parse("{\"messages\":[]}"), clock: clock)
        using let events = SessionEventCore(RegistryKey.Issue("context-limit"), RecursiveReadWriteLock.CreateSessionLock(clock), clock, () -> true)
        using let cancellation = SessionTurnCancellation()
        using let run = cancellation.BeginRun()
        let config = ScriptedModelClient.Config() with { MaxRetries = uint32(maxRetries) }
        let pending = TurnLoopDriver(events, cancellation, clock).RunAsync(TurnRunWork(config, client, ContinuationState()), run)
        let first = await Task.WhenAny(pending, clock.Armed.Reader.WaitToReadAsync(run.MainToken).AsTask()).WaitAsync(TestWatchdog.Timeout)
        Assert.Same(pending, first)
        let failed = Assert.IsType[RunResult.Failed](await pending)
        let raw = Assert.IsType[FailedRun.RawApiFailure](failed.Failure)
        let api = Assert.IsType[AttemptOutcome.ApiError](raw.LastAttempt)
        let expected = "Provider error: $status Prompt is too long"
        Assert.Equal(expected, failed.Message)
        let terminal = Assert.Single(events.Read(nil, 100), item -> item.Type == "session.error").Snapshot().Data
        Assert.Equal("context_limit", terminal.GetProperty("errorType").GetString())
        Assert.Equal(expected, terminal.GetProperty("message").GetString())
        Assert.Equal("req-context", api.LastRequestId)
        Assert.False(api.RequestChangedByProcessor)
        Assert.True(failed.Continuation.RetryBudgetRemaining)
        let sent = JsonElement.Parse(Assert.Single(handler.Requests).BodyBytes)
        Assert.Equal(4096, sent.GetProperty("max_tokens").GetInt32())
        let entry = registry.CatalogEntry(registry.Resolve(key), turn.Model, nil)
        Assert.Equal(128000L, entry!!.Capabilities!!.Limits!!.MaxContextWindowTokens)
        let notices = events.TailEphemeral()
        Assert.DoesNotContain(notices, item -> item.Type == "assistant.turn_retry" ||
            item.Type == "session.info" && item.Snapshot().Data.GetProperty("infoType").GetString() == "model_retry")
        Assert.False(clock.Armed.Reader.TryRead(out _))
    }

    private func RenderPlacementError(message string) string ->
        "{\"error\":{\"type\":\"invalid_request_error\",\"message\":" + JsonSerializer.Serialize(message) + "}}"

    @Fact
    public func SizeLimitFollowsProviderAndWireWithoutGuessingForCustomHosts() {
        let direct = Uri("https://api.anthropic.com/v1/messages")
        let proxy = Uri("https://proxy.invalid/v1/messages")
        Assert.Equal(128_000_000, ProviderSizeLimits.PreSendBytes(ProviderKind.Anthropic, ClientKind.Anthropic, direct))
        for endpoint in []string{"https://aws-external-anthropic.us-east-1.api.aws/v1/messages",
            "https://claude.googleapis.com/v1/projects/project/locations/global/workspaces/workspace/invoke",
            "https://fixture.services.ai.azure.com/anthropic/v1/messages"} {
            Assert.Equal(32_000_000, ProviderSizeLimits.PreSendBytes(ProviderKind.Anthropic, ClientKind.Anthropic, Uri(endpoint)))
        }
        Assert.Equal(20_000_000, ProviderSizeLimits.PreSendBytes(ProviderKind.AnthropicBedrock, ClientKind.Anthropic, proxy))
        Assert.Equal(5_242_880, ProviderSizeLimits.PreSendBytes(ProviderKind.GitHubCopilot, ClientKind.Chat, proxy))
        Assert.Null(ProviderSizeLimits.PreSendBytes(ProviderKind.OpenRouter, ClientKind.Anthropic, proxy))
        Assert.Null(ProviderSizeLimits.PreSendBytes(ProviderKind.Anthropic, ClientKind.Anthropic, proxy))
        Assert.Null(ProviderSizeLimits.PreSendBytes(ProviderKind.Anthropic, ClientKind.Anthropic,
            Uri("https://bedrock-mantle.us-east-1.api.aws/anthropic/v1/messages")))
    }

    @Theory
    @InlineData(3, false, "upload", 3, 3, 1)
    @InlineData(2, false, "408", 3, 3, 0)
    @InlineData(2, false, "headers", 3, 2, 0)
    @InlineData(2, false, "read", 3, 2, 0)
    @InlineData(1, false, "upload", 2, 2, 0)
    @InlineData(0, false, "upload", 1, 1, 0)
    @InlineData(3, true, "408", 1, 1, 0)
    public async func UploadRetryUsesWriteEvidenceAndSharesTheTurnBudget(maxRetries int32, veto bool, firstFailure string,
                                                                        sends int32, connections int32, removals int32) Task {
        let clock = PlacementRetryClock()
        let handler = CaptureHandler(script: (attempt int32) -> {
            let status = if attempt == 1 && firstFailure == "408" { HttpStatusCode(408) } else { HttpStatusCode.OK }
            let response = HttpResponseMessage(status)
            let _ = response.Headers.TryAddWithoutValidation("retry-after-ms", "0")
            if veto { let _ = response.Headers.TryAddWithoutValidation("x-should-retry", "false") }
            response.Content = StringContent("{\"error\":{\"code\":\"user_request_timeout\",\"message\":\"fixture\"}}")
            return response
        }, failSend: (attempt int32) -> if attempt == 1 { firstFailure } else if attempt == 2 { "upload" } else { "" })
        var clients = 0
        using let fetch = EngineFetch(LaunchConfiguration(), ManualTimeProvider(), _ -> nil, _ -> {}, buildClient: _ -> {
            clients++
            return HttpMessageInvoker(handler, disposeHandler: false)
        })
        let key = Key("openai")
        using let registry = Registry(key, ProviderConfig{ApiKey: "fixture",
            ModelCapabilities: JsonElement.Parse("{\"supports\":{\"vision\":true}}")})
        let requests = List[ProviderAttemptMetadata]()
        let body = SizeRecoveryInput("SElTVDE=", nil, "Y3VycmVudA==")
        let hooks = ModelRequestHooks(Dispatch: (_ TurnAttemptContext, attempt ProviderAttempt, token CancellationToken) -> {
            requests.Add(attempt.Metadata)
            return attempt.OpenAsync(token)
        })
        let responseReader IProviderStreamReader = if firstFailure == "read" { ReadTimeoutOnce() } else { FixtureStreamReader() }
        var inputBuilds = 0
        let client = ProviderModelClient((_ TurnAttemptContext) -> Turn(fetch, registry, key, fixtureAgent), (_ TurnAttemptContext) -> {
            inputBuilds++
            return if maxRetries == 1 && inputBuilds > 1 { JsonElement.Parse("{}") } else { body }
        },
            responseReader, hooks: hooks, clock: clock)
        using let events = SessionEventCore(RegistryKey.Issue("upload-retry"), RecursiveReadWriteLock.CreateSessionLock(clock), clock, () -> true)
        using let subscription = events.SubscribeBroadcast()
        using let cancellation = SessionTurnCancellation()
        using let run = cancellation.BeginRun()
        let config = ScriptedModelClient.Config() with { MaxRetries = uint32(maxRetries) }
        let pending = TurnLoopDriver(events, cancellation, clock).RunAsync(TurnRunWork(config, client, ContinuationState()), run)
        for i in 1 ... sends {
            let delay = await clock.Armed.Reader.ReadAsync().AsTask().WaitAsync(TestLiveness.Watchdog)
            Assert.Equal(TimeSpan.FromSeconds(1), delay)
            Assert.Equal(i, handler.Attempts)
            clock.Advance(delay)
        }
        let _ = await pending.WaitAsync(TestLiveness.Watchdog)
        Assert.Equal(sends, handler.Attempts)
        Assert.Equal(connections, clients)
        if maxRetries == 1 { Assert.Equal(1, inputBuilds) }
        Assert.Single(requests.Select(item -> item.CallId).Distinct())
        Assert.Equal(sends, requests.Select(item -> item.CorrelationId).Distinct().Count())
        if sends >= 2 { Assert.Equal(handler.Requests[0].Body, handler.Requests[1].Body) }
        if sends >= 3 {
            if removals == 0 { Assert.Equal(handler.Requests[1].Body, handler.Requests[2].Body) }
            else {
                Assert.True(handler.Requests[2].BodyBytes.Length < handler.Requests[1].BodyBytes.Length)
                Assert.DoesNotContain("SElTVDE=", handler.Requests[2].Body)
                Assert.Contains("Y3VycmVudA==", handler.Requests[2].Body)
            }
        }
        Assert.Contains("SElTVDE=", body.GetRawText())
        var notices = 0
        while subscription.TryRead(out let item) {
            if item.Type == "session.binary_removed" { notices++ }
        }
        Assert.Equal(removals, notices)
        Assert.False(clock.Armed.Reader.TryRead(out _))
    }

    @Fact
    public async func TimeoutAfterFirstOutputByteNeverResends() Task {
        let clock = PlacementRetryClock()
        let handler = CaptureHandler(responseContent: () -> StreamContent(InterruptedBody(TimeoutException("fixture"))))
        using let fetch = FixtureFetch(handler)
        let key = Key("openai")
        using let registry = Registry(key, ProviderConfig{ApiKey: "fixture"})
        let client = ProviderModelClient(_ -> Turn(fetch, registry, key, fixtureAgent), _ -> JsonElement.Parse("{}"), BodyReader())
        using let events = SessionEventCore(RegistryKey.Issue("output-started"), RecursiveReadWriteLock.CreateSessionLock(clock), clock, () -> true)
        using let cancellation = SessionTurnCancellation()
        using let run = cancellation.BeginRun()
        let pending = TurnLoopDriver(events, cancellation, clock).RunAsync(
            TurnRunWork(ScriptedModelClient.Config(), client, ContinuationState()), run)
        let failure = Assert.IsType[RunResult.Failed](await pending.WaitAsync(TestLiveness.Watchdog))
        Assert.IsType[AttemptOutcome.NonRetryableError](failure.Failure.LastAttempt)
        Assert.Equal(1, handler.Attempts)
        Assert.False(clock.Armed.Reader.TryRead(out _))
    }

    @Theory
    @InlineData("invalid image data: the image could not be decoded")
    @InlineData("image media type not supported")
    public async func CorruptImagesUseSharedCreditOnlyWhenTheWireChanges(message string) Task {
        let clock = PlacementRetryClock()
        let handler = CaptureHandler(status: HttpStatusCode.BadRequest, responseContent: () ->
            StringContent("{\"error\":{\"message\":\"$message\"}}"))
        using let fetch = FixtureFetch(handler)
        let key = Key("openai")
        using let registry = Registry(key, ProviderConfig{ApiKey: "fixture",
            ModelCapabilities: JsonElement.Parse("{\"supports\":{\"vision\":true}}")})
        let body = SizeRecoveryInput("SElTVDE=", nil, "Y3VycmVudA==")
        let client = ProviderModelClient(_ -> Turn(fetch, registry, key, fixtureAgent), _ -> body, FixtureStreamReader())
        using let events = SessionEventCore(RegistryKey.Issue("corrupt-image"), RecursiveReadWriteLock.CreateSessionLock(clock), clock, () -> true)
        using let cancellation = SessionTurnCancellation()
        using let run = cancellation.BeginRun()
        let config = ScriptedModelClient.Config() with { MaxRetries = 0U }
        let pending = TurnLoopDriver(events, cancellation, clock).RunAsync(TurnRunWork(config, client, ContinuationState()), run)
        let delay = await clock.Armed.Reader.ReadAsync().AsTask().WaitAsync(TestLiveness.Watchdog)
        Assert.Equal(TimeSpan.FromSeconds(1), delay)
        clock.Advance(delay)
        let _ = Assert.IsType[RunResult.Failed](await pending.WaitAsync(TestLiveness.Watchdog))
        Assert.Equal(2, handler.Attempts)
        Assert.Contains("Y3VycmVudA==", handler.Requests[0].Body)
        Assert.Contains("[Image omitted]", handler.Requests[1].Body)
        Assert.DoesNotContain("Y3VycmVudA==", handler.Requests[1].Body)
        Assert.Contains("Y3VycmVudA==", body.GetRawText())
        Assert.False(clock.Armed.Reader.TryRead(out _))
    }

    @Fact
    public async func HeaderPreparationNetworkFailureRetriesWithoutSending() Task {
        let clock = PlacementRetryClock()
        let handler = CaptureHandler()
        using let fetch = FixtureFetch(handler)
        let key = Key("openai")
        using let registry = Registry(key, ProviderConfig{ApiKey: "fixture"})
        var preparations = 0
        let hooks = ModelRequestHooks(Observe: (step ModelRequestStep) -> {
            if step == ModelRequestStep.Headers {
                preparations++
                if preparations <= 2 { throw HttpRequestException("fixture header-acquisition failure") }
            }
        })
        let client = ProviderModelClient(_ -> Turn(fetch, registry, key, fixtureAgent), _ -> JsonElement.Parse("{}"),
            FixtureStreamReader(), hooks: hooks)
        using let events = SessionEventCore(RegistryKey.Issue("header-retry"), RecursiveReadWriteLock.CreateSessionLock(clock), clock, () -> true)
        using let cancellation = SessionTurnCancellation()
        using let run = cancellation.BeginRun()
        let pending = TurnLoopDriver(events, cancellation, clock).RunAsync(
            TurnRunWork(ScriptedModelClient.Config(), client, ContinuationState()), run)
        for i in 0 ... 2 {
            let delay = await clock.Armed.Reader.ReadAsync().AsTask().WaitAsync(TestWatchdog.Timeout)
            Assert.Equal(TimeSpan.FromSeconds(1), delay)
            Assert.Equal(0, handler.Attempts)
            clock.Advance(delay)
        }
        let _ = Assert.IsType[RunResult.Completed](await pending.WaitAsync(TestWatchdog.Timeout))
        Assert.Equal(3, preparations)
        Assert.Equal(1, handler.Attempts)
        Assert.DoesNotContain(events.TailEphemeral(), item -> item.Type == "model.call_failure")
    }

    @Theory
    @InlineData(401, 3)
    @InlineData(403, 1)
    @InlineData(421, 1)
    @InlineData(503, 3)
    public async func ProviderRetryCountsAndTerminalStrings(status int32, sends int32) Task {
        let fixture = CommandFixture(if status == 401 { "unchanged" } else { "success" })
        let clock = PlacementRetryClock()
        let handler = CaptureHandler(script: (_ int32) -> {
            let response = HttpResponseMessage(HttpStatusCode(status))
            let _ = response.Headers.TryAddWithoutValidation("x-request-id", "fixture-id")
            let _ = response.Headers.TryAddWithoutValidation("retry-after-ms", "0")
            response.Content = StringContent("{\"error\":{\"message\":\"fixture\"}}")
            return response
        })
        using let fetch = fixture.Fetch(handler)
        let key = Key("openai")
        using let registry = ProviderRegistry([]ProviderInstance{ProviderInstance(key.Id, fixture.Configuration())})
        let client = ProviderModelClient(_ -> Turn(fetch, registry, key, fixtureAgent), _ -> JsonElement.Parse("{}"), FixtureStreamReader())
        using let events = SessionEventCore(RegistryKey.Issue("provider-retry"), RecursiveReadWriteLock.CreateSessionLock(clock), clock, () -> true)
        using let cancellation = SessionTurnCancellation()
        using let run = cancellation.BeginRun()
        let config = ScriptedModelClient.Config() with { MaxRetries = if status == 503 { 2U } else { 5U } }
        let pending = TurnLoopDriver(events, cancellation, clock).RunAsync(TurnRunWork(config, client, ContinuationState()), run)
        for i in 1 ... sends {
            let delay = await clock.Armed.Reader.ReadAsync().AsTask().WaitAsync(TestLiveness.Watchdog)
            Assert.Equal(TimeSpan.FromSeconds(1), delay)
            Assert.Equal(i, handler.Attempts)
            clock.Advance(delay)
        }
        let failed = Assert.IsType[RunResult.Failed](await pending.WaitAsync(TestLiveness.Watchdog))
        if status is (401 or 403) {
            Assert.Equal("Authentication failed with provider at https://provider.invalid (HTTP $status).\n" +
                "  Check the provider's credential (apiKey, apiKeyCommand, bearerToken or the bearer-token callback).", failed.Message)
        } else if status == 503 {
            let _ = Assert.IsType[FailedRun.RetriesExhausted](failed.Failure)
            Assert.Equal("Error: Failed to get response from the AI model; retried 2 times (total retry wait time: 2.00 seconds)" +
                " (Request-ID fixture-id) Last error: Provider error: 503 fixture (Cause: Provider error: 503 fixture)", failed.Message)
        } else { Assert.IsType[FailedRun.RawApiFailure](failed.Failure) }
        Assert.Equal(sends + (if status == 401 { 1 } else { 0 }), fixture.Target.Requests.Count)
        Assert.Equal(sends, handler.Attempts)
        for i in 1 ... sends + 1 {
            let credentialNumber = if status == 401 { 1 } else { i }
            Assert.Equal("Bearer command-fixture-$credentialNumber-secret", handler.Requests[i - 1].Headers["authorization"])
        }
        Assert.False(clock.Armed.Reader.TryRead(out _))
        await fixture.Router.CloseAsync()
    }

    @Theory
    @InlineData("success", nil, nil, 2, 2)
    @InlineData("unchanged", nil, nil, 1, 2)
    @InlineData("success", "true", "86400", 1, 1)
    @InlineData("success", "true, false", nil, 1, 1)
    public async func CredentialRefreshOnlyResendsWithAChangedCredential(mode string, hint string?, retryAfter string?,
                                                                        sends int32, acquisitions int32) Task {
        let fixture = CommandFixture(mode)
        let clock = PlacementRetryClock()
        let handler = CaptureHandler(script: (_ int32) -> {
            let response = HttpResponseMessage(HttpStatusCode.Unauthorized)
            if hint != nil { let _ = response.Headers.TryAddWithoutValidation("x-should-retry", hint) }
            if retryAfter != nil { let _ = response.Headers.TryAddWithoutValidation("retry-after", retryAfter) }
            response.Content = StringContent("{}")
            return response
        })
        using let fetch = fixture.Fetch(handler)
        let key = Key("openai")
        using let registry = ProviderRegistry([]ProviderInstance{ProviderInstance(key.Id, fixture.Configuration())})
        let client = ProviderModelClient(_ -> Turn(fetch, registry, key, fixtureAgent), _ -> JsonElement.Parse("{}"), FixtureStreamReader())
        using let events = SessionEventCore(RegistryKey.Issue("credential-refresh"), RecursiveReadWriteLock.CreateSessionLock(clock), clock, () -> true)
        using let cancellation = SessionTurnCancellation()
        using let run = cancellation.BeginRun()
        let config = ScriptedModelClient.Config() with { MaxRetries = 0U }
        let pending = TurnLoopDriver(events, cancellation, clock).RunAsync(TurnRunWork(config, client, ContinuationState()), run)
        let failed = Assert.IsType[RunResult.Failed](await pending.WaitAsync(TestLiveness.Watchdog))
        Assert.IsType[FailedRun.RawApiFailure](failed.Failure)
        Assert.Equal(sends, handler.Attempts)
        Assert.Equal(acquisitions, fixture.Target.Requests.Count)
        if sends == 2 { Assert.Equal("Bearer command-fixture-2-secret", handler.Requests[1].Headers["authorization"]) }
        Assert.False(clock.Armed.Reader.TryRead(out _))
        await fixture.Router.CloseAsync()
    }

    @Fact
    public async func CancellingCredentialRefreshReportsCompleted401WithoutResending() Task {
        let fixture = CommandFixture("hang-on-refresh")
        let clock = PlacementRetryClock()
        let handler = CaptureHandler(status: HttpStatusCode.Unauthorized)
        using let fetch = fixture.Fetch(handler)
        let key = Key("openai")
        using let registry = ProviderRegistry([]ProviderInstance{ProviderInstance(key.Id, fixture.Configuration())})
        let client = ProviderModelClient(_ -> Turn(fetch, registry, key, fixtureAgent), _ -> JsonElement.Parse("{}"), FixtureStreamReader())
        using let events = SessionEventCore(RegistryKey.Issue("cancel-refresh"), RecursiveReadWriteLock.CreateSessionLock(clock), clock, () -> true)
        using let cancellation = SessionTurnCancellation()
        using let run = cancellation.BeginRun()
        let config = ScriptedModelClient.Config() with { MaxRetries = 0U }
        let pending = TurnLoopDriver(events, cancellation, clock).RunAsync(TurnRunWork(config, client, ContinuationState()), run)
        await fixture.Target.WaitingForStdout.Task.WaitAsync(TestLiveness.Watchdog)
        run.RequestCancellation()
        let failed = Assert.IsType[RunResult.Failed](await pending.WaitAsync(TestLiveness.Watchdog))
        Assert.IsType[FailedRun.AbortedRun](failed.Failure)
        let failure = Assert.Single(events.TailEphemeral().Where(item -> item.Type == "model.call_failure")).Snapshot().Data
        Assert.Equal("api", failure.GetProperty("failureKind").GetString())
        Assert.Equal("authentication", failure.GetProperty("errorType").GetString())
        Assert.Equal(401, failure.GetProperty("statusCode").GetInt32())
        Assert.Equal(1, handler.Attempts)
        Assert.Equal(2, fixture.Target.Disposals)
        await fixture.Router.CloseAsync()
    }

    @Fact
    public async func Permanent401DoesNotLaunchCredentialRefresh() Task {
        let fixture = CommandFixture()
        let clock = PlacementRetryClock()
        let handler = CaptureHandler(script: (_ int32) -> {
            let response = HttpResponseMessage(HttpStatusCode.Unauthorized)
            let _ = response.Headers.TryAddWithoutValidation("x-should-retry", "true")
            response.Content = StringContent("{\"error\":{\"code\":\"subscription_sharing_user_not_eligible\"}}")
            return response
        })
        using let fetch = fixture.Fetch(handler)
        let key = Key("openai")
        using let registry = ProviderRegistry([]ProviderInstance{ProviderInstance(key.Id, fixture.Configuration())})
        let client = ProviderModelClient(_ -> Turn(fetch, registry, key, fixtureAgent), _ -> JsonElement.Parse("{}"), FixtureStreamReader())
        using let events = SessionEventCore(RegistryKey.Issue("permanent-auth"), RecursiveReadWriteLock.CreateSessionLock(clock), clock, () -> true)
        using let cancellation = SessionTurnCancellation()
        using let run = cancellation.BeginRun()
        let pending = TurnLoopDriver(events, cancellation, clock).RunAsync(
            TurnRunWork(ScriptedModelClient.Config(), client, ContinuationState()), run)
        let failed = Assert.IsType[RunResult.Failed](await pending.WaitAsync(TestLiveness.Watchdog))
        let api = Assert.IsType[AttemptOutcome.ApiError](failed.Failure.LastAttempt)
        Assert.Equal("subscription_sharing_user_not_eligible", api.ProviderFailure?.Code)
        Assert.Single(handler.Requests)
        Assert.Single(fixture.Target.Requests)
        Assert.False(clock.Armed.Reader.TryRead(out _))
        await fixture.Router.CloseAsync()
    }

    @Theory
    @InlineData(true)
    @InlineData(false)
    public async func Permitted421RetriesOnFreshClient(configured bool) Task {
        let clock = PlacementRetryClock()
        let handler = CaptureHandler(script: (attempt int32) -> {
            let response = HttpResponseMessage(if attempt == 1 { HttpStatusCode(421) } else { HttpStatusCode.OK })
            if !configured { let _ = response.Headers.TryAddWithoutValidation("x-should-retry", "true") }
            let _ = response.Headers.TryAddWithoutValidation("retry-after-ms", "0")
            response.Content = StringContent("{}")
            return response
        })
        var clients = 0
        using let fetch = EngineFetch(LaunchConfiguration(), ManualTimeProvider(), _ -> nil, _ -> {}, buildClient: _ -> {
            clients++
            return HttpMessageInvoker(handler, disposeHandler: false)
        })
        let key = Key("openai")
        using let registry = Registry(key, ProviderConfig{ApiKey: "fixture"})
        let client = ProviderModelClient(_ -> Turn(fetch, registry, key, fixtureAgent), _ -> JsonElement.Parse("{}"), FixtureStreamReader())
        using let events = SessionEventCore(RegistryKey.Issue("misdirected-retry"), RecursiveReadWriteLock.CreateSessionLock(clock), clock, () -> true)
        using let cancellation = SessionTurnCancellation()
        using let run = cancellation.BeginRun()
        let config = ScriptedModelClient.Config() with {
            ErrorCodesToRetry = if configured { ImmutableArray.Create(RetryStatusRange(421, 421)) } else { ImmutableArray[RetryStatusRange].Empty }
        }
        let pending = TurnLoopDriver(events, cancellation, clock).RunAsync(TurnRunWork(config, client, ContinuationState()), run)
        let delay = await clock.Armed.Reader.ReadAsync().AsTask().WaitAsync(TestLiveness.Watchdog)
        clock.Advance(delay)
        Assert.IsType[RunResult.Completed](await pending.WaitAsync(TestLiveness.Watchdog))
        Assert.Equal(2, handler.Attempts)
        Assert.Equal(2, clients)
        Assert.Equal(handler.Requests[0].Url, handler.Requests[1].Url)
    }

    @Theory
    @InlineData(401, "user_request_timeout", false)
    @InlineData(408, "user_request_timeout", true)
    @InlineData(408, nil, false)
    public func StructuredUploadTimeoutRequiresCopilotAndTheErrorCode(status int32, code string?, recognized bool) {
        let body = if code == nil { "{\"error\":{\"message\":\"user_request_timeout\"}}" } else {
            "{\"error\":{\"code\":\"$code\"}}"
        }
        let wire = WireError(status, nil, body)
        Assert.Equal(recognized, RequestSizeRecovery.IsStructuredUploadTimeout(ProviderKind.GitHubCopilot, status, wire))
        Assert.False(RequestSizeRecovery.IsStructuredUploadTimeout(ProviderKind.OpenAi, status, wire))
    }

    private sealed class ReadTimeoutOnce : IProviderStreamReader {
        private var reads int32
        public func ReadAsync(attempt ProviderAttemptMetadata, response ProviderHttpResponse, context TurnAttemptContext,
                              onChunk Func[StreamingChunk, ValueTask], httpToken CancellationToken) Task[ModelAttemptResult] {
            reads++
            return if reads == 1 { Task.FromException[ModelAttemptResult](TimeoutException("read deadline")) }
                else { Task.FromResult(ModelAttemptResult(AttemptOutcome.ResponseEmitted(nil), context.Continuation)) }
        }
    }

    @Fact
    public async func SizeGuardRetriesAfterOneSecondWithExactImageNotice() Task {
        let clock = PlacementRetryClock()
        let body = SizeRecoveryInput("QUJDREVGRw==", nil, "Q1VSUg==")
        let fixture = File.ReadAllBytes(Path.Combine(AppContext.BaseDirectory, "AnthropicStreams", "text.sse"))
        let handler = CaptureHandler(responseContent: () -> StreamContent(MemoryStream(fixture)))
        using let fetch = EngineFetch(LaunchConfiguration(), clock, _ -> nil, _ -> {}, buildClient: _ -> HttpMessageInvoker(handler))
        let key = Key("anthropic")
        using let registry = Registry(key, ProviderConfig{Type: ProviderConfigType("anthropic"), ApiKey: "fixture",
            ModelCapabilities: JsonElement.Parse("{\"supports\":{\"vision\":true}}")})
        let hooks = ModelRequestHooks(ResizeImage: (image ImagePart) -> {
            if image.Url.EndsWith("QUJDREVGRw==", StringComparison.Ordinal) { ImagePart("data:image/png;base64,QQ==", nil) }
            else { nil }
        }, MeasureRequestBytes: (attempt ProviderAttempt) -> attempt.CanonicalBody.GetRawText().Contains("QUJDREVGRw==", StringComparison.Ordinal) ?
            129_000_000 : 127_000_000)
        let client = ProviderModelClient((_ TurnAttemptContext) -> Turn(fetch, registry, key, fixtureAgent),
            (_ TurnAttemptContext) -> body, hooks: hooks, clock: clock)
        using let events = SessionEventCore(RegistryKey.Issue("size-presend"), RecursiveReadWriteLock.CreateSessionLock(clock), clock, () -> true)
        using let subscription = events.SubscribeBroadcast()
        using let cancellation = SessionTurnCancellation()
        using let run = cancellation.BeginRun()
        let config = ScriptedModelClient.Config() with { MaxRetries = 0U }
        let pending = TurnLoopDriver(events, cancellation, clock).RunAsync(TurnRunWork(config, client, ContinuationState()), run)
        let delay = await clock.Armed.Reader.ReadAsync().AsTask().WaitAsync(TestLiveness.Watchdog)
        Assert.Equal(TimeSpan.FromSeconds(1), delay)
        clock.Advance(TimeSpan.FromMilliseconds(999))
        Assert.Equal(0, handler.Attempts)
        Assert.False(pending.IsCompleted)
        clock.Advance(TimeSpan.FromMilliseconds(1))
        Assert.IsType[RunResult.Completed](await pending.WaitAsync(TestLiveness.Watchdog))
        let sent = Assert.Single(handler.Requests).Body
        Assert.Contains("base64,QQ==", sent)
        Assert.Contains("base64,Q1VSUg==", sent)
        Assert.DoesNotContain("QUJDREVGRw==", sent)
        Assert.Contains("QUJDREVGRw==", body.GetRawText())
        let retry = List[string]()
        let notices = List[string?]()
        while subscription.TryRead(out let item) {
            let data = item.Snapshot().Data
            if item.Type == "assistant.turn_retry" { retry.Add(data.GetProperty("reason").GetString()!!) }
            if item.Type == "session.info" {
                Assert.Equal("notification", ProjectionField.Text(data, "infoType"))
                notices.Add(ProjectionField.Text(data, "message"))
            }
            Assert.NotEqual("model.call_failure", item.Type)
        }
        Assert.Equal("request_too_large", Assert.Single(retry))
        let notice = Assert.Single(notices)
        Assert.Equal("The request was 129 MB, over the 128 MB limit; an oversized image was scaled down so it fits.",
            notice)
        Assert.Equal(InterfaceStrings.Format(StringKeys.S06_089, []StringSlot{
            StringSlot("size", "129"), StringSlot("limit", "128"),
            StringSlot("action", InterfaceStrings.Format(StringKeys.S06_089, 3))
        }), notice)
    }

    @Theory
    @InlineData(400)
    @InlineData(413)
    public async func PayloadTooLargeRetriesAtThirtyThenTwentyMegabytes(status int32) Task {
        let clock = PlacementRetryClock()
        let fixture = File.ReadAllBytes(Path.Combine(AppContext.BaseDirectory, "AnthropicStreams", "text.sse"))
        let handler = CaptureHandler(script: (attempt int32) -> {
            let response = HttpResponseMessage(if attempt < 3 { HttpStatusCode(status) } else { HttpStatusCode.OK })
            response.Content = if attempt < 3 { StringContent("{\"error\":{\"message\":\"request too large\"}}") }
                else { StreamContent(MemoryStream(fixture)) }
            return response
        })
        using let fetch = EngineFetch(LaunchConfiguration(), ManualTimeProvider(), _ -> nil, _ -> {},
            buildClient: _ -> HttpMessageInvoker(handler))
        let key = Key("anthropic")
        using let registry = Registry(key, ProviderConfig{Type: ProviderConfigType("anthropic"), ApiKey: "fixture",
            ModelCapabilities: JsonElement.Parse("{\"supports\":{\"vision\":true}}")})
        let body = SizeRecoveryInput("SElTVDE=", "SElTVDI=", "Q1VSUg==")
        let hooks = ModelRequestHooks(MeasureRequestBytes: (attempt ProviderAttempt) -> AccountSize(attempt.CanonicalBody.GetRawText()))
        let client = ProviderModelClient((_ TurnAttemptContext) -> Turn(fetch, registry, key, fixtureAgent),
            (_ TurnAttemptContext) -> body, hooks: hooks, clock: clock)
        using let events = SessionEventCore(RegistryKey.Issue("size-reactive"), RecursiveReadWriteLock.CreateSessionLock(clock), clock, () -> true)
        using let subscription = events.SubscribeBroadcast()
        using let cancellation = SessionTurnCancellation()
        using let run = cancellation.BeginRun()
        let config = ScriptedModelClient.Config() with { MaxRetries = 1U }
        let pending = TurnLoopDriver(events, cancellation, clock).RunAsync(TurnRunWork(config, client, ContinuationState()), run)
        for i in 0 ... 2 {
            let delay = await clock.Armed.Reader.ReadAsync().AsTask().WaitAsync(TestWatchdog.Timeout)
            Assert.Equal(TimeSpan.FromSeconds(1), delay)
            Assert.Equal(i + 1, handler.Attempts)
            clock.Advance(delay)
        }
        Assert.IsType[RunResult.Completed](await pending.WaitAsync(TestWatchdog.Timeout))
        Assert.Equal(3, handler.Attempts)
        Assert.True(AccountSize(handler.Requests[0].Body) > 30_000_000)
        Assert.InRange(AccountSize(handler.Requests[1].Body), 20_000_001, 30_000_000)
        Assert.InRange(AccountSize(handler.Requests[2].Body), 1, 20_000_000)
        Assert.All(handler.Requests, (sent Captured) -> Assert.Contains("Q1VSUg==", sent.Body))
        Assert.Contains("SElTVDE=", body.GetRawText())
        Assert.Contains("SElTVDI=", body.GetRawText())
        var removals = 0
        var failures = 0
        while subscription.TryRead(out let item) {
            let data = item.Snapshot().Data
            Assert.NotEqual("session.info", item.Type)
            if item.Type == "session.binary_removed" {
                Assert.Equal(1, data.GetProperty("count").GetInt32())
                removals++
            } else if item.Type == "model.call_failure" {
                Assert.Equal("api", data.GetProperty("failureKind").GetString())
                failures++
            } else if item.Type == "assistant.turn_retry" {
                Assert.Equal("request_too_large", data.GetProperty("reason").GetString())
            }
        }
        Assert.Equal(2, removals)
        Assert.Equal(2, failures)
    }

    @Fact
    public async func SizeRecoveryAfterLengthNudgeKeepsTheCurrentAttachment() Task {
        let clock = PlacementRetryClock()
        let stop = File.ReadAllText(Path.Combine(AppContext.BaseDirectory, "AnthropicStreams", "text.sse"))
        let length = stop.Replace("\"end_turn\"", "\"max_tokens\"", StringComparison.Ordinal)
        Assert.NotEqual(stop, length)
        let handler = CaptureHandler(script: (attempt int32) -> {
            let response = HttpResponseMessage(if attempt == 2 { HttpStatusCode(413) } else { HttpStatusCode.OK })
            response.Content = if attempt == 2 { StringContent("{\"error\":{\"message\":\"fixture\"}}") }
                else { StringContent(if attempt == 1 { length } else { stop }, Encoding.UTF8, "text/event-stream") }
            return response
        })
        using let fetch = EngineFetch(LaunchConfiguration(), ManualTimeProvider(), _ -> nil, _ -> {},
            buildClient: _ -> HttpMessageInvoker(handler))
        let key = Key("anthropic")
        using let registry = Registry(key, ProviderConfig{Type: ProviderConfigType("anthropic"), ApiKey: "fixture",
            ModelCapabilities: JsonElement.Parse("{\"supports\":{\"vision\":true}}")})
        let hooks = ModelRequestHooks(MeasureRequestBytes: (attempt ProviderAttempt) -> {
            let canonical = attempt.CanonicalBody.GetRawText()
            let reasoning = if canonical.Contains("old-reasoning-for-sizing", StringComparison.Ordinal) { 18_000_000 } else { 0 }
            let attachment = if canonical.Contains("Q1VSUg==", StringComparison.Ordinal) { 18_000_000 } else { 0 }
            return reasoning + attachment
        })
        let client = ProviderModelClient(_ -> Turn(fetch, registry, key, fixtureAgent),
            _ -> JsonElement.Parse("{}"), hooks: hooks, clock: clock)
        let session = RegistryKey.Issue("size-after-nudge")
        using let events = SessionEventCore(session, RecursiveReadWriteLock.CreateSessionLock(clock), clock, () -> true)
        let _ = await events.EmitAsync(session.Id, EventEmission("user.message",
            JsonElement.Parse("{\"content\":\"Earlier prompt\"}")), CancellationToken.None)
        let _ = await events.EmitAsync(session.Id, EventEmission("assistant.message",
            JsonElement.Parse("{\"messageId\":\"old\",\"content\":\"Earlier answer\",\"reasoningText\":\"old-reasoning-for-sizing\"}")),
            CancellationToken.None)
        let _ = await events.EmitAsync(session.Id, EventEmission("session.binary_asset", JsonElement.Parse(
            "{\"assetId\":\"current\",\"type\":\"image\",\"mimeType\":\"image/png\",\"byteLength\":4,\"data\":\"Q1VSUg==\"}")),
            CancellationToken.None)
        let _ = await events.EmitAsync(session.Id, EventEmission("user.message", JsonElement.Parse(
            "{\"content\":\"Current prompt\",\"attachments\":[{\"type\":\"blob\",\"mimeType\":\"image/png\",\"assetId\":\"current\"}]}")),
            CancellationToken.None)
        using let cancellation = SessionTurnCancellation()
        using let run = cancellation.BeginRun()
        let config = ScriptedModelClient.Config() with { MaxRetries = 1U }
        let pending = TurnLoopDriver(events, cancellation, clock).RunAsync(TurnRunWork(config, client, ContinuationState()), run)
        let delay = await clock.Armed.Reader.ReadAsync().AsTask().WaitAsync(TestLiveness.Watchdog)
        Assert.Equal(TimeSpan.FromSeconds(1), delay)
        Assert.Equal(2, handler.Attempts)
        clock.Advance(delay)
        Assert.IsType[RunResult.Completed](await pending.WaitAsync(TestLiveness.Watchdog))
        Assert.Equal(3, handler.Attempts)
        let nudge = Assert.Single(events.Read(nil, 100).Where(item -> item.Type == "session.context_message")).Snapshot().Data
        let outgoing = handler.Requests[2].Body
        Assert.Contains(nudge.GetProperty("content").GetString()!!, outgoing)
        Assert.Contains("Q1VSUg==", outgoing)
    }

    @Fact
    public async func OversizedTextOnlyChatIsSentUnchanged() Task {
        let clock = ManualTimeProvider()
        let body = JsonElement.Parse("{\"messages\":[{\"role\":\"user\",\"content\":\"send unchanged\"}]}")
        let handler = CaptureHandler(status: HttpStatusCode(413))
        using let fetch = EngineFetch(LaunchConfiguration(), clock, _ -> nil, _ -> {}, buildClient: _ -> HttpMessageInvoker(handler))
        let key = Key("openai")
        using let registry = Registry(key, ProviderConfig{ApiKey: "fixture"})
        let measured = List[int32]()
        let hooks = ModelRequestHooks(MeasureRequestBytes: (attempt ProviderAttempt) -> {
            measured.Add(attempt.BodyLength)
            return 6_000_000
        }, RequestLimitBytes: ProviderSizeLimits.CopilotChatBytes)
        let client = ProviderModelClient((_ TurnAttemptContext) -> Turn(fetch, registry, key, fixtureAgent),
            (_ TurnAttemptContext) -> body, hooks: hooks, clock: clock)
        let result = await client.AttemptAsync(ModelContext(), (_ StreamingChunk) -> ValueTask.CompletedTask, CancellationToken.None)
        let api = Assert.IsType[AttemptOutcome.ApiError](result.Outcome)
        Assert.Equal(413, api.ResponseStatus)
        Assert.Null(api.ProcessorRetryAfterSeconds)
        let sent = Assert.Single(handler.Requests)
        Assert.Equal(body.GetProperty("messages").GetRawText(), JsonElement.Parse(sent.Body).GetProperty("messages").GetRawText())
        Assert.All(measured, size -> Assert.Equal(sent.BodyBytes.Length, size))
        Assert.NotEmpty(measured)
    }

    private func AccountSize(body string) int32 {
        var size = 0
        for marker in []string{"SElTVDE=", "SElTVDI=", "Q1VSUg=="} {
            if body.Contains(marker, StringComparison.Ordinal) { size += 12_000_000 }
        }
        return size
    }

    private func SizeRecoveryInput(first string, second string?, current string) JsonElement {
        let suffix = if second == nil { "" } else {
            ",{\"type\":\"image_url\",\"image_url\":{\"url\":\"data:image/png;base64,$second\"}}"
        }
        return JsonElement.Parse("{\"messages\":[" +
            "{\"role\":\"user\",\"content\":[{\"type\":\"text\",\"text\":\"old\"}," +
            "{\"type\":\"image_url\",\"image_url\":{\"url\":\"data:image/png;base64,$first\"}}$suffix]}," +
            "{\"role\":\"assistant\",\"content\":\"answer\"}," +
            "{\"role\":\"user\",\"content\":[{\"type\":\"image_url\",\"image_url\":{\"url\":\"data:image/png;base64,$current\"}}]}]}")
    }

    @Theory
    @InlineData(1)
    @InlineData(50)
    public async func ConfiguredApiStatusRetriesAndShrinksOnlyTheLastOutgoingRequest(historicalImageCount int32) Task {
        let clock = PlacementRetryClock()
        let handler = CaptureHandler(script: (_ int32) -> {
            let response = HttpResponseMessage(HttpStatusCode(418))
            response.Content = StringContent("{\"error\":{\"message\":\"fixture\"}}")
            let _ = response.Headers.TryAddWithoutValidation("retry-after-ms", "0")
            return response
        })
        using let fetch = FixtureFetch(handler)
        let key = Key("anthropic")
        using let registry = Registry(key, ProviderConfig{Type: ProviderConfigType("anthropic"), ApiKey: "fixture",
            ModelCapabilities: JsonElement.Parse("{\"supports\":{\"vision\":true}}")})
        let historicalImages = string.Concat(Enumerable.Repeat(
            "{\"type\":\"image_url\",\"image_url\":{\"url\":\"https://example.test/historical.png\"}},", historicalImageCount))
        let body = JsonElement.Parse("{\"messages\":[" +
            "{\"role\":\"user\",\"content\":[{\"type\":\"text\",\"text\":\"historical question\"}," +
            historicalImages +
            "{\"type\":\"file\",\"file\":{\"filename\":\"historical.pdf\",\"file_data\":\"data:application/pdf;base64,JVBERg==\"}}]}," +
            "{\"role\":\"assistant\",\"content\":\"historical answer\"}," +
            "{\"role\":\"user\",\"content\":[{\"type\":\"text\",\"text\":\"current question\"}," +
            "{\"type\":\"image_url\",\"image_url\":{\"url\":\"https://example.test/current.png\"}}]}]}")
        var preparations = 0
        let client = ProviderModelClient(_ -> Turn(fetch, registry, key, fixtureAgent), _ -> {
            preparations++
            return body
        })
        using let cancellation = SessionTurnCancellation()
        using let events = SessionEventCore(RegistryKey.Issue("shrink"), RecursiveReadWriteLock.CreateSessionLock(clock), clock, () -> true)
        using let subscription = events.SubscribeBroadcast()
        using let run = cancellation.BeginRun()
        let config = ScriptedModelClient.Config() with { ErrorCodesToRetry = ImmutableArray.Create(RetryStatusRange(418, 418)) }
        let pending = TurnLoopDriver(events, cancellation, clock).RunAsync(TurnRunWork(config, client, ContinuationState()), run)
        for i in 0 ... 5 {
            let delay = await clock.Armed.Reader.ReadAsync().AsTask().WaitAsync(TestLiveness.Watchdog)
            Assert.Equal(TimeSpan.FromSeconds(1), delay)
            clock.Advance(delay)
        }
        let failed = Assert.IsType[RunResult.Failed](await pending.WaitAsync(TestLiveness.Watchdog))
        Assert.IsType[FailedRun.RetriesExhausted](failed.Failure)
        Assert.Equal(6, preparations)
        Assert.Equal(6, handler.Attempts)
        for i in 0 ... 5 {
            Assert.Contains("historical.png", handler.Requests[i].Body)
            Assert.Contains("JVBERg==", handler.Requests[i].Body)
            if historicalImageCount == 50 { Assert.DoesNotContain("current.png", handler.Requests[i].Body) }
        }
        let last = handler.Requests[5].Body
        Assert.DoesNotContain("historical.png", last)
        Assert.DoesNotContain("JVBERg==", last)
        Assert.Contains("historical question", last)
        Assert.Contains("historical answer", last)
        Assert.Contains("current.png", last)
        Assert.Contains("historical.png", body.GetRawText())
        let removals = List[RecordedSessionEvent]()
        while subscription.TryRead(out let item) {
            if item.Type == "session.binary_removed" { removals.Add(item) }
        }
        let removal = Assert.Single(removals)
        Assert.True(removal.Ephemeral)
        Assert.Equal(historicalImageCount + 1, removal.Snapshot().Data.GetProperty("count").GetInt32())
        Assert.Null(Externalizer().Live(removal.Snapshot()))
        Assert.DoesNotContain(events.Read(nil, 100), record -> record.Type == "session.binary_removed")
    }

    @Theory
    @InlineData(429, false)
    @InlineData(200, true)
    public async func ModelAdapterDisposesOpenedResponsesAndPreservesFailureContinuation(status int32, failRead bool) Task {
        let body = TrackingBody()
        using let fetch = FixtureFetch(CaptureHandler(status: HttpStatusCode(status), responseContent: () -> StreamContent(body)))
        let key = Key("openai")
        using let registry = Registry(key, ProviderConfig{})
        let reader = FailingReader()
        let client = ProviderModelClient(_ -> Turn(fetch, registry, key, fixtureAgent), _ -> JsonElement.Parse("{}"), reader)
        let context = ModelContext()
        let result = await client.AttemptAsync(context, _ -> ValueTask.CompletedTask, CancellationToken.None)
        Assert.Same(context.Continuation, result.Continuation)
        Assert.True(body.Closed)
        if failRead {
            let error = Assert.IsType[AttemptOutcome.NonApiRetry](result.Outcome)
            Assert.Equal("connection", error.ResultClass)
            Assert.True(reader.Entered)
        } else {
            let error = Assert.IsType[AttemptOutcome.ApiError](result.Outcome)
            Assert.Equal(status, error.Payload.GetProperty("status").GetInt32())
            Assert.False(reader.Entered)
        }
    }

    @Theory
    @InlineData("transport")
    @InlineData("timeout")
    @InlineData("unrelated")
    @InlineData("supplied")
    public async func ModelAdapterOnlyPropagatesCancellationOfTheSuppliedToken(kind string) Task {
        using let cancel = CancellationTokenSource()
        using let fetch = FixtureFetch(CaptureHandler(() -> {
            if kind == "transport" { throw HttpRequestException("Fixture request failed.") }
            if kind == "timeout" { throw TimeoutException() }
            if kind == "supplied" { cancel.Cancel() }
            throw OperationCanceledException()
        }))
        let key = Key("openai")
        using let registry = Registry(key, ProviderConfig{})
        let client = ProviderModelClient(_ -> Turn(fetch, registry, key, fixtureAgent), _ -> JsonElement.Parse("{}"), FailingReader())
        let context = ModelContext()
        let pending = () -> client.AttemptAsync(context, _ -> ValueTask.CompletedTask, cancel.Token)
        if kind == "supplied" {
            let _ = await Assert.ThrowsAnyAsync[OperationCanceledException](pending)
        } else {
            let result = await pending()
            if kind == "unrelated" {
                let aborted = Assert.IsType[AttemptOutcome.UserAbort](result.Outcome)
                Assert.Equal("Request was aborted.", aborted.ErrorText)
            } else {
                let failure = Assert.IsType[AttemptOutcome.NonApiRetry](result.Outcome)
                Assert.Equal(if kind == "timeout" { "connection_timeout" } else { "connection" }, failure.ResultClass)
            }
            Assert.Same(context.Continuation, result.Continuation)
        }
    }

    private func ModelContext() TurnAttemptContext ->
        TurnAttemptContext("0", ScriptedModelClient.Config(), ContinuationState(ConsecutiveEmptyResponses: 2U), "turnStart")

    @Theory
    @InlineData(false)
    @InlineData(true)
    public async func InvalidAnthropicForcedToolChoiceNeverReportsProviderFailure(abort bool) Task {
        let handler = CaptureHandler()
        using let fetch = FixtureFetch(handler)
        let key = Key("anthropic")
        using let registry = Registry(key, ProviderConfig{Type: ProviderConfigType("anthropic"), ApiKey: "fixture"})
        using let cancellation = SessionTurnCancellation()
        using let run = cancellation.BeginRun()
        let clock = ManualTimeProvider()
        using let events = SessionEventCore(RegistryKey.Issue("forced-tool-choice"), RecursiveReadWriteLock.CreateSessionLock(clock),
            clock, () -> true)
        using let records = events.SubscribeRecorded()
        let driver = TurnLoopDriver(events, cancellation, clock)
        let client = ProviderModelClient(_ -> Turn(fetch, registry, key, fixtureAgent), _ -> {
            if abort { run.RequestCancellation() }
            return JsonElement.Parse("{\"tool_choice\":\"required\"}")
        }, FailingReader())
        let work = TurnRunWork(ScriptedModelClient.Config(), client, ContinuationState())
        let limit = TestLiveness.Watchdog
        let result = Assert.IsType[RunResult.Failed](await driver.RunAsync(work, run).WaitAsync(limit))
        Assert.Equal(0, handler.Attempts)
        await events.DrainAsync().WaitAsync(limit)
        let failures = List[RecordedSessionEvent]()
        while records.Reader.TryRead(out let record) {
            if record.Type == "model.call_failure" { failures.Add(record) }
        }
        if abort {
            let failed = Assert.IsType[FailedRun.AbortedRun](result.Failure)
            let outcome = Assert.IsType[AttemptOutcome.UserAbort](failed.LastAttempt)
            Assert.Equal(TurnCancellationSource.Main, outcome.Source)
            Assert.Empty(failures)
        } else {
            let failed = Assert.IsType[FailedRun.InternalRunError](result.Failure)
            let outcome = Assert.IsType[AttemptOutcome.NonRetryableError](failed.LastAttempt)
            let expected = InterfaceStrings.Format(StringKeys.S06_093)
            Assert.Equal("configuration_failure", outcome.ResultClass)
            Assert.Equal(expected, outcome.Message)
            Assert.Empty(failures)
        }
    }

    @Fact
    public async func RunAbortDuringCredentialAcquisitionDoesNotReportProviderFailure() Task {
        let fixture = CommandFixture("cancelled")
        let handler = CaptureHandler()
        using let fetch = fixture.Fetch(handler)
        let key = Key("openai")
        using let registry = ProviderRegistry([]ProviderInstance{ProviderInstance(key.Id, fixture.Configuration())})
        try {
            await CheckRunAbortAtDispatchAsync(fetch, registry, key, fixture.Target.Waiting.Task,
                dispatched: false, preparing: true)
            Assert.Equal(0, handler.Attempts)
        } finally { await fixture.Router.CloseAsync() }
    }

    @Theory
    @InlineData("tls")
    @InlineData("pending")
    @InlineData("sent")
    public async func RunAbortOnConnectedTransportReportsFailureOnlyAfterRequestWrite(stage string) Task {
        using let stream = DispatchProbeStream(stallWrite: stage == "pending")
        let scheme = if stage == "tls" { "https" } else { "http" }
        let key = Key("openai")
        using let registry = Registry(key, ProviderConfig{BaseUrl: "$scheme://127.0.0.1:12345"})
        using let fetch = EngineFetch(LaunchConfiguration(), TimeProvider.System, _ -> nil, _ -> {},
            dial: (_, _, _) -> ValueTask[Stream](stream))
        await CheckRunAbortAtDispatchAsync(fetch, registry, key, stream.FirstWrite.Task, dispatched: stage == "sent")
        let bytes = await stream.FirstWrite.Task
        if stage == "tls" { Assert.Equal(uint8(0x16), bytes[0]) }
        else { Assert.StartsWith("POST ", Encoding.ASCII.GetString(bytes)) }
    }

    @Fact
    public async func RunAbortAfterForwardedInterceptorWritesReportsProviderFailure() Task {
        using let stream = DispatchProbeStream(stallWrite: false)
        let key = Key("openai")
        using let registry = Registry(key, ProviderConfig{BaseUrl: "http://127.0.0.1:12345"})
        using let fetch = EngineFetch(LaunchConfiguration(), TimeProvider.System, _ -> nil, _ -> {},
            dial: (_, _, _) -> ValueTask[Stream](stream))
        let hooks = ModelRequestHooks(Dispatch: (_ TurnAttemptContext, attempt ProviderAttempt, token CancellationToken) ->
            attempt.OpenAsync(token))
        await CheckRunAbortAtDispatchAsync(fetch, registry, key, stream.FirstWrite.Task, dispatched: true, hooks: hooks)
        Assert.StartsWith("POST ", Encoding.ASCII.GetString(await stream.FirstWrite.Task))
    }

    @Fact
    public async func RunAbortWhileCustomHandlerPreparesDoesNotReportProviderFailure() Task {
        let handler = PreparingHandler()
        using let fetch = EngineFetch(LaunchConfiguration(), TimeProvider.System, _ -> nil, _ -> {},
            buildClient: _ -> HttpMessageInvoker(handler))
        let key = Key("openai")
        using let registry = Registry(key, ProviderConfig{})
        await CheckRunAbortAtDispatchAsync(fetch, registry, key, handler.Preparing.Task, dispatched: false)
    }

    @Fact
    public async func ConnectionRefusalBeforeRequestWriteStillReportsProviderFailure() Task {
        let clock = ManualTimeProvider()
        using let fetch = EngineFetch(LaunchConfiguration(), clock, _ -> nil, _ -> {},
            dial: (_, _, _) -> { throw SocketException(int32(SocketError.ConnectionRefused)) })
        let key = Key("openai")
        using let registry = Registry(key, ProviderConfig{BaseUrl: "http://127.0.0.1:12345"})
        using let cancellation = SessionTurnCancellation()
        using let run = cancellation.BeginRun()
        using let events = SessionEventCore(RegistryKey.Issue("dispatch"), RecursiveReadWriteLock.CreateSessionLock(clock),
            clock, () -> true)
        using let subscription = events.SubscribeBroadcast()
        let driver = TurnLoopDriver(events, cancellation, clock)
        let client = ProviderModelClient(_ -> Turn(fetch, registry, key, fixtureAgent), _ -> JsonElement.Parse("{}"), FailingReader())
        let work = TurnRunWork(ScriptedModelClient.Config(), client, ContinuationState(RetryBudgetRemaining: false))
        let failed = Assert.IsType[RunResult.Failed](await driver.RunAsync(work, run))
        let error = Assert.IsType[FailedRun.RetriesExhausted](failed.Failure)
        Assert.Equal("connection", error.LastAttempt.ResultClass)
        Assert.True(subscription.TryRead(out let runStart))
        Assert.Equal("session.run_started", runStart.Type)
        Assert.True(subscription.TryRead(out let start))
        Assert.Equal("assistant.turn_start", start.Type)
        Assert.True(subscription.TryRead(out let failure))
        Assert.Equal("model.call_failure", failure.Type)
        Assert.True(subscription.TryRead(out let end))
        Assert.Equal("assistant.turn_end", end.Type)
        Assert.True(subscription.TryRead(out let terminal))
        Assert.Equal("session.error", terminal.Type)
        Assert.True(subscription.TryRead(out let runEnd))
        Assert.Equal("session.run_ended", runEnd.Type)
        Assert.False(subscription.TryRead(out _))
    }

    @Fact
    public async func CustomHandlerCancellingInsideSendDoesNotConfirmDispatch() Task {
        using let cancel = CancellationTokenSource()
        using let response = HttpResponseMessage(HttpStatusCode.OK)
        using let fetch = EngineFetch(LaunchConfiguration(), TimeProvider.System, _ -> nil, _ -> {},
            buildClient: _ -> HttpMessageInvoker(DeferredResponseHandler(Task.FromResult(response),
                (_ CancellationToken) -> cancel.Cancel())))
        let marker = RequestWriteMarker()
        let request = FetchRequest(Uri("http://127.0.0.1/"))
        request.Dispatch = marker
        let _ = await Assert.ThrowsAnyAsync[OperationCanceledException](() -> fetch.OpenAsync(request, cancel.Token))
        Assert.False(marker.IsDispatched)
    }

    @Fact
    public async func CustomHandlerCancellationWinsWhenItsCallbackDelaysTheDispatchObserver() Task {
        let timeout = TestLiveness.Watchdog
        let sending = TaskCompletionSource[HttpResponseMessage](TaskCreationOptions.RunContinuationsAsynchronously)
        using let cancel = CancellationTokenSource()
        using let blocked = ManualResetEventSlim()
        using let release = ManualResetEventSlim()
        using let response = HttpResponseMessage(HttpStatusCode.OK)
        var blocker = default(CancellationTokenRegistration)
        var cancelling = Task.CompletedTask
        let handler = DeferredResponseHandler(sending.Task, (token CancellationToken) -> {
            // The handler registers last, so its callback runs before the dispatch observer.
            blocker = token.UnsafeRegister(_ -> {
                blocked.Set()
                Assert.True(release.Wait(timeout))
            }, nil)
            cancelling = cancel.CancelAsync()
            Assert.True(blocked.Wait(timeout))
            sending.SetResult(response)
        })
        using let fetch = EngineFetch(LaunchConfiguration(), TimeProvider.System, _ -> nil, _ -> {},
            buildClient: _ -> HttpMessageInvoker(handler))
        fetch.BeforeCustomResponseAwaitForTest = () -> release.Set()
        let marker = RequestWriteMarker()
        let request = FetchRequest(Uri("http://127.0.0.1/"))
        request.Dispatch = marker
        try {
            let _ = await Assert.ThrowsAnyAsync[OperationCanceledException](() -> fetch.OpenAsync(request, cancel.Token))
            Assert.False(marker.IsDispatched)
        } finally {
            release.Set()
            try { await cancelling.WaitAsync(timeout) }
            finally { blocker.Dispose() }
        }
    }

    @Theory
    @InlineData(true)
    @InlineData(false)
    public async func CustomDispatchUsesResponseAndCancellationOrderBeforeConsumerResumes(responseFirst bool) Task {
        let timeout = TestLiveness.Watchdog
        let awaiting = TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously)
        let sending = TaskCompletionSource[HttpResponseMessage](TaskCreationOptions.RunContinuationsAsynchronously)
        using let cancel = CancellationTokenSource()
        using let release = ManualResetEventSlim()
        using let response = HttpResponseMessage(HttpStatusCode.OK)
        using let fetch = EngineFetch(LaunchConfiguration(), TimeProvider.System, _ -> nil, _ -> {},
            buildClient: _ -> HttpMessageInvoker(DeferredResponseHandler(sending.Task)))
        fetch.BeforeCustomResponseAwaitForTest = () -> {
            awaiting.SetResult()
            Assert.True(release.Wait(timeout))
        }
        let marker = RequestWriteMarker()
        let request = FetchRequest(Uri("http://127.0.0.1/"))
        request.Dispatch = marker
        let pending = Task.Run[FetchStream](async () -> { return await fetch.OpenAsync(request, cancel.Token) })
        try {
            await awaiting.Task.WaitAsync(timeout)
            if responseFirst { sending.SetResult(response) }
            cancel.Cancel()
            if !responseFirst { sending.SetResult(response) }
        } finally {
            let _ = sending.TrySetResult(response)
            release.Set()
        }
        let _ = await Assert.ThrowsAnyAsync[OperationCanceledException](() -> pending.WaitAsync(timeout))
        Assert.Equal(responseFirst, marker.IsDispatched)
    }

    @Fact
    public async func CompletedSocketWriteConfirmsDispatch() Task {
        using let watchdog = CancellationTokenSource(TestLiveness.Watchdog)
        using let listener = TcpListener(IPAddress.Loopback, 0)
        listener.Start()
        using let socket = Socket(AddressFamily.InterNetwork, SocketType.Stream, ProtocolType.Tcp)
        await socket.ConnectAsync(listener.LocalEndpoint, watchdog.Token)
        using let peer = await listener.AcceptTcpClientAsync(watchdog.Token)
        using let reader = peer.GetStream()
        let marker = RequestWriteMarker()
        let writing = AsyncLocal[RequestWriteMarker?]()
        writing.Value = marker
        using let stream = FetchDialer.RequestSocketStream(socket, writing)
        let buffer = []uint8{0x47}
        await stream.WriteAsync(buffer.AsMemory(), watchdog.Token)
        let received = [1]uint8
        await reader.ReadExactlyAsync(received.AsMemory(), watchdog.Token)
        Assert.Equal(buffer[0], received[0])
        Assert.True(marker.IsDispatched)
    }

    @Theory
    @InlineData(0, false)
    @InlineData(1, true)
    public func CancelledSocketWriteKeepsOnlyReportedProgress(count int32, dispatched bool) {
        let marker = RequestWriteMarker()
        let token = CancellationToken(true)
        let failure = Assert.Throws[OperationCanceledException](() -> {
            FetchDialer.RequestSocketStream.CheckSendResult(count, SocketError.OperationAborted, token, marker)
        })
        Assert.Equal(token, failure.CancellationToken)
        Assert.Equal(dispatched, marker.IsDispatched)
    }

    private async func CheckRunAbortAtDispatchAsync(fetch EngineFetch, registry ProviderRegistry, key ProviderKey,
                                                   reached Task, dispatched bool, preparing bool = false,
                                                   hooks ModelRequestHooks? = nil) Task {
        let clock = ManualTimeProvider()
        using let cancellation = SessionTurnCancellation()
        using let run = cancellation.BeginRun()
        using let events = SessionEventCore(RegistryKey.Issue("dispatch"), RecursiveReadWriteLock.CreateSessionLock(clock),
            clock, () -> true)
        using let subscription = events.SubscribeBroadcast()
        let driver = TurnLoopDriver(events, cancellation, clock)
        var dispatch ModelDispatchState? = nil
        let client = ProviderModelClient(context -> {
            dispatch = context.DispatchState
            return Turn(fetch, registry, key, fixtureAgent)
        }, _ -> JsonElement.Parse("{}"), FailingReader(), hooks)
        var finished AttemptOutcome? = nil
        let work = TurnRunWork(ScriptedModelClient.Config(), client, ContinuationState()) with {
            FinishAttempt = (_, result) -> {
                finished = result.Outcome
                return Task.FromResult(result)
            }
        }
        let timeout = TestLiveness.Watchdog
        let pending = driver.RunAsync(work, run)
        try {
            Assert.Same(reached, await Task.WhenAny(reached, pending).WaitAsync(timeout))
            Assert.Equal(preparing, Assert.IsType[ModelDispatchState](dispatch).PreparingToDispatch)
        }
        finally {
            await cancellation.AbortAsync()
            let _ = await pending.WaitAsync(timeout)
        }
        let result = Assert.IsType[RunResult.Failed](await pending)
        let failure = Assert.IsType[FailedRun.AbortedRun](result.Failure)
        let abort = Assert.IsType[AttemptOutcome.UserAbort](failure.LastAttempt)
        if preparing { Assert.Null(finished) } else { Assert.Same(abort, finished) }
        Assert.Equal(TurnCancellationSource.Main, abort.Source)
        Assert.Null(abort.ResultClass)
        Assert.True(subscription.TryRead(out let runStart))
        Assert.Equal("session.run_started", runStart.Type)
        Assert.True(subscription.TryRead(out let start))
        Assert.Equal("assistant.turn_start", start.Type)
        if dispatched {
            Assert.True(subscription.TryRead(out let error))
            Assert.Equal("model.call_failure", error.Type)
            Assert.Equal("transport", error.Snapshot().Data.GetProperty("failureKind").GetString())
        }
        Assert.True(subscription.TryRead(out let end))
        Assert.Equal("assistant.turn_end", end.Type)
        Assert.True(subscription.TryRead(out let runEnd))
        Assert.Equal("session.run_ended", runEnd.Type)
        Assert.False(subscription.TryRead(out _))
    }

    private sealed class PreparingHandler : HttpMessageHandler {
        internal let Preparing TaskCompletionSource = TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously)

        protected override async func SendAsync(message HttpRequestMessage, token CancellationToken) Task[HttpResponseMessage] {
            Preparing.SetResult()
            await Task.Delay(Timeout.InfiniteTimeSpan, token)
            throw InvalidOperationException("The preparing handler should have been cancelled.")
        }
    }

    private sealed class DeferredResponseHandler(response Task[HttpResponseMessage], beforeReturn Action[CancellationToken]? = nil)
                                                 : HttpMessageHandler {
        protected override func SendAsync(message HttpRequestMessage, token CancellationToken) Task[HttpResponseMessage] {
            beforeReturn?.Invoke(token)
            return response
        }
    }

    private sealed class DispatchProbeStream(stallWrite bool) : MemoryStream {
        internal let FirstWrite TaskCompletionSource[[]uint8] = TaskCompletionSource[[]uint8](TaskCreationOptions.RunContinuationsAsynchronously)
        private let closed TaskCompletionSource[int32] = TaskCompletionSource[int32](TaskCreationOptions.RunContinuationsAsynchronously)

        public override func WriteAsync(buffer ReadOnlyMemory[uint8], token CancellationToken) ValueTask {
            token.ThrowIfCancellationRequested()
            let _ = FirstWrite.TrySetResult(buffer.ToArray())
            return if stallWrite { ValueTask(Task.Delay(Timeout.InfiniteTimeSpan, token)) } else { ValueTask.CompletedTask }
        }

        public override func ReadAsync(buffer Memory[uint8], token CancellationToken) ValueTask[int32] ->
            ValueTask[int32](closed.Task.WaitAsync(token))

        protected override func Dispose(disposing bool) {
            if disposing { let _ = closed.TrySetResult(0) }
            base.Dispose(disposing)
        }
    }

    @Fact
    public async func TlsVersionRejectionStopsTheRunWithATypedSessionError() Task {
        let clock = PlacementRetryClock()
        let handler = CaptureHandler(() -> {
            throw HttpRequestException(HttpRequestError.ConnectionError, "outer CONNECT wrapper",
                HttpRequestException(HttpRequestError.SecureConnectionError, "inner TLS wrapper", TlsVersionUnsupportedException()))
        })
        using let fetch = EngineFetch(LaunchConfiguration(), TimeProvider.System, _ -> nil, _ -> {},
            buildClient: _ -> HttpMessageInvoker(handler),
            resolve: (_, _) -> throw InvalidOperationException("Unexpected resolution during TLS rejection."),
            dial: (_, _, _) -> throw InvalidOperationException("Unexpected additional connection during TLS rejection."))
        let key = Key("openai")
        using let registry = Registry(key, ProviderConfig{})
        let reader = FailingReader()
        let client = ProviderModelClient(_ -> Turn(fetch, registry, key, fixtureAgent), _ -> JsonElement.Parse("{}"), reader)
        using let cancellation = SessionTurnCancellation()
        using let events = SessionEventCore(RegistryKey.Issue("tls-version"), RecursiveReadWriteLock.CreateSessionLock(clock), clock, () -> true)
        using let records = events.SubscribeRecorded()
        let driver = TurnLoopDriver(events, cancellation, clock)
        let config = ScriptedModelClient.Config()
        let work = TurnRunWork(config, client, ContinuationState(RetryBudgetRemaining: true), OriginatingMessageId: "fixture-root")
        using let run = cancellation.BeginRun()

        let limit = TimeSpan.FromSeconds(15)
        let result = Assert.IsType[RunResult.Failed](await driver.RunAsync(work, run).WaitAsync(limit))
        let terminal = Assert.IsType[FailedRun.InternalRunError](result.Failure)
        let outcome = Assert.IsType[AttemptOutcome.NonRetryableError](terminal.LastAttempt)
        let expected = "The endpoint and this macOS TLS client have no supported TLS version in common."
        Assert.Equal(expected, InterfaceStrings.Format(StringKeys.S13_005))
        Assert.Equal(expected, result.Message)
        Assert.Equal("tls_version_unsupported", outcome.ResultClass)
        Assert.Equal(TransportFailureKind.TlsVersionUnsupported, outcome.Transport?.Kind)
        Assert.Equal(1, handler.Attempts)
        Assert.Single(handler.Requests)
        Assert.False(reader.Entered)
        Assert.False(clock.Armed.Reader.TryRead(out _))

        await events.DrainAsync().WaitAsync(limit)
        let seen = List[RecordedSessionEvent]()
        while records.Reader.TryRead(out let record) { seen.Add(record) }
        let error = Assert.Single(seen.Where(item -> item.Type == "session.error"))
        Assert.False(error.Ephemeral)
        let data = error.Snapshot().Data
        Assert.Equal("query", data.GetProperty("errorType").GetString())
        Assert.Equal("tls_version_unsupported", data.GetProperty("errorCode").GetString())
        Assert.Equal(expected, data.GetProperty("message").GetString())
        Assert.Equal("fixture-root", data.GetProperty("originatingMessageId").GetString())
        let call = Assert.Single(seen.Where(item -> item.Type == "model.call_failure")).Snapshot().Data
        Assert.Equal("transport", call.GetProperty("failureKind").GetString())
        Assert.DoesNotContain(seen, item -> item.Type is "assistant.turn_retry" or "session.model_change")
    }

    @Theory
    @InlineData("openai", false, false, 2)
    @InlineData("openai", true, false, 0)
    @InlineData("openai", false, true, 0)
    @InlineData("anthropic", false, false, 2)
    @InlineData("anthropic", true, false, 0)
    public async func CommandPrecedenceAndReplayUseTheHostOnlyWhenNeeded(type string, bearer bool, replay bool, spawns int32) Task {
        let fixture = CommandFixture()
        let handler = CaptureHandler(() -> {
            if !bearer { Assert.Equal("echo ******", fixture.Filter.RedactLogText("echo command-fixture-1-secret")) }
        })
        using let fetch = fixture.Fetch(handler, replay)
        let key = Key(type)
        using let registry = ProviderRegistry([]ProviderInstance{ProviderInstance(key.Id,
            fixture.Configuration(if bearer { "bearer-fixture-secret" } else { nil }, type))})
        using let turn = Turn(fetch, registry, key, fixtureAgent)
        let request = JsonElement.Parse("{}")
        if replay {
            let _ = Assert.Throws[ProviderHttpConfigurationException](() -> { let _ = turn.PrepareAttempt(request) })
            Assert.Empty(handler.Requests)
        } else {
            for i in 1 ... 3 {
                using let response = await turn.PrepareAttempt(request).OpenAsync(CancellationToken.None)
                let expected = if bearer { "bearer-fixture-secret" } else { "command-fixture-$i-secret" }
                let headers = handler.Requests[i - 1].Headers
                if bearer || type == "openai" {
                    Assert.Equal("Bearer " + expected, headers["authorization"])
                    Assert.False(headers.ContainsKey("x-api-key"))
                } else {
                    Assert.Equal(expected, headers["x-api-key"])
                    Assert.False(headers.ContainsKey("authorization"))
                }
            }
        }
        Assert.Equal(spawns, fixture.Target.Requests.Count)
        Assert.All(fixture.Target.Requests, spawn -> {
            Assert.Equal(fixture.Executable, Assert.Single(spawn.Argv))
            Assert.Equal(Path.GetDirectoryName(fixture.Executable), spawn.Cwd)
            Assert.Empty(spawn.Environment)
            Assert.Null(spawn.Terminal)
            Assert.False(spawn.Detached)
        })
        await fixture.Router.CloseAsync()
    }

    @Theory
    @InlineData("nonzero")
    @InlineData("invalid-output")
    @InlineData("too-large")
    @InlineData("relative")
    @InlineData("timeout")
    @InlineData("cancelled")
    public async func BadCommandsAreTerminalAndCancellationStaysCancellation(mode string) Task {
        using let cancel = CancellationTokenSource()
        let fixture = CommandFixture(mode)
        let handler = CaptureHandler()
        using let fetch = fixture.Fetch(handler)
        let key = Key("openai")
        using let registry = ProviderRegistry([]ProviderInstance{ProviderInstance(key.Id, fixture.Configuration())})
        let client = ProviderModelClient(_ -> Turn(fetch, registry, key, fixtureAgent), _ -> JsonElement.Parse("{}"), FailingReader())
        let pending = client.AttemptAsync(ModelContext(), _ -> ValueTask.CompletedTask, cancel.Token)
        if mode is "timeout" or "cancelled" {
            Assert.Same(fixture.Target.Waiting.Task, await Task.WhenAny(fixture.Target.Waiting.Task, pending))
            if mode == "timeout" { fixture.Clock.Advance(TimeSpan.FromSeconds(30)) } else { cancel.Cancel() }
        }
        if mode == "cancelled" {
            let _ = await Assert.ThrowsAnyAsync[OperationCanceledException](() -> pending)
        } else {
            let result = await pending
            let error = Assert.IsType[AttemptOutcome.NonRetryableError](result.Outcome)
            Assert.Equal("configuration_failure", error.ResultClass)
            Assert.Equal("Provider apiKeyCommand failed.", error.Message)
        }
        Assert.Equal(if mode == "relative" { 0 } else { 1 }, fixture.Target.Disposals)
        Assert.Equal(if mode == "relative" { 0 } else { 1 }, fixture.Target.Requests.Count)
        Assert.Empty(handler.Requests)
        await fixture.Router.CloseAsync()
    }

    @Fact
    public async func CommandGenerationAdvancesAndOnlyTheLatestSixteenKeysRemainRedacted() Task {
        let fixture = CommandFixture()
        using let config = fixture.Configuration()
        for i in 1 ... 18 {
            using let acquired = await fixture.Command.AcquireAsync(config, Uri(config.BaseUrl), CancellationToken.None)
            Assert.Equal(int64(i), acquired.Generation)
        }
        Assert.Equal("command-fixture-1-secret", fixture.Filter.RedactLogText("command-fixture-1-secret"))
        for i in 2 ... 18 {
            let key = "command-fixture-$i-secret"
            Assert.Equal("echo ******", fixture.Filter.RedactLogText("echo " + key))
        }
        let process = fixture.Process
        Assert.True(process.Logging.TryRegisterHostSink())
        await using let engine = process.OpenEngine(LaunchConfiguration(), captureHostLogs: true)
        await using let session = engine.OpenSession(CancellationToken.None, suppressStart: true)
        using let events = SessionEventCore(session.Route!!.Key, session.StateLock, engine.Clock, () -> true,
            redaction: fixture.Filter)
        let data = JsonElement.Parse("{\"errorType\":\"model_output\",\"message\":\"echo command-fixture-17-secret\"}")
        let emitted = await events.EmitAsync(session.PublicId, EventEmission("session.error", data), CancellationToken.None)
        Assert.Equal("echo ******", emitted.Snapshot().Data.GetProperty("message").GetString())
        let id = JsonEncodedText.Encode(session.PublicId).ToString()
        process.Logging.Write(RuntimeLogLevel.Warn, "provider", "echo command-fixture-17-secret",
            JsonElement.Parse("{\"session_id\":\"$id\"}"), engine)
        Assert.True(engine.HostEvents.LogRecords!!.TryRead(out let record))
        Assert.Contains("echo ******", record.Payload.GetRawText())
        await fixture.Router.CloseAsync()
    }

    @Fact
    public async func ClosingProviderReleasesItsRotationButKeepsInFlightResponseRedacted() Task {
        let fixture = CommandFixture()
        using let config = fixture.Configuration()
        let target = Uri(config.BaseUrl)
        {
            using let retired = await fixture.Command.AcquireAsync(config, target, CancellationToken.None)
        }
        let handler = CaptureHandler(() -> config.Dispose())
        using let fetch = fixture.Fetch(handler)
        let retiredKey = "command-fixture-1-secret"
        let activeKey = "command-fixture-2-secret"
        {
            using let response = await fetch.CreateProviderClient().OpenAsync(config, target, HttpMethod.Post,
                Array.Empty[FetchHeader](), nil, CancellationToken.None)
            Assert.Equal(retiredKey, fixture.Filter.RedactLogText(retiredKey))
            Assert.Equal("******", fixture.Filter.RedactLogText(activeKey))
        }
        Assert.Equal(activeKey, fixture.Filter.RedactLogText(activeKey))
        await fixture.Router.CloseAsync()
    }

    @Theory
    @InlineData("hang-space")
    @InlineData("hang-bom")
    @InlineData("hang-lf")
    @InlineData("hang-cr")
    @InlineData("hang-overflow")
    public async func InvalidCommandPrefixReapsWithoutWaitingForEofOrDeadline(mode string) Task {
        using let cancel = CancellationTokenSource()
        let fixture = CommandFixture(mode)
        let handler = CaptureHandler()
        using let fetch = fixture.Fetch(handler)
        let key = Key("openai")
        using let registry = ProviderRegistry([]ProviderInstance{ProviderInstance(key.Id, fixture.Configuration())})
        let client = ProviderModelClient(_ -> Turn(fetch, registry, key, fixtureAgent), _ -> JsonElement.Parse("{}"), FailingReader())
        let pending = client.AttemptAsync(ModelContext(), _ -> ValueTask.CompletedTask, cancel.Token)
        try {
            let first = await Task.WhenAny(pending, fixture.Target.WaitingForStdout.Task).WaitAsync(TestLiveness.Watchdog)
            Assert.Same(pending, first)
            let result = await pending
            let error = Assert.IsType[AttemptOutcome.NonRetryableError](result.Outcome)
            Assert.Equal("configuration_failure", error.ResultClass)
            Assert.Equal("Provider apiKeyCommand failed.", error.Message)
            Assert.True(fixture.Target.ExitCancelled)
            Assert.True(fixture.Target.StderrCancelled)
            Assert.Equal(1, fixture.Target.Disposals)
            Assert.Equal(0, handler.Attempts)
        } finally {
            await cancel.CancelAsync()
            await fixture.Router.CloseAsync()
        }
    }

    @Theory
    @InlineData("max-lf")
    @InlineData("max-split-crlf")
    public async func CommandAcceptsMaximumTokenWithTerminatorOutsideLimit(mode string) Task {
        let fixture = CommandFixture(mode)
        let handler = CaptureHandler()
        using let fetch = fixture.Fetch(handler)
        let key = Key("openai")
        using let registry = ProviderRegistry([]ProviderInstance{ProviderInstance(key.Id, fixture.Configuration())})
        using let turn = Turn(fetch, registry, key, fixtureAgent)
        using let response = await turn.PrepareAttempt(JsonElement.Parse("{}")).OpenAsync(CancellationToken.None)
        let request = Assert.Single(handler.Requests)
        Assert.Equal("Bearer " + String('a', 8192), request.Headers["authorization"])
        await fixture.Router.CloseAsync()
    }

    @Fact
    public async func OfflineRefusalPrecedesCredentialCommandSpawn() Task {
        let fixture = CommandFixture()
        let handler = CaptureHandler()
        using let fetch = fixture.Fetch(handler, offline: true)
        let key = Key("openai")
        using let registry = ProviderRegistry([]ProviderInstance{ProviderInstance(key.Id, fixture.Configuration())})
        using let turn = Turn(fetch, registry, key, fixtureAgent)
        let attempt = turn.PrepareAttempt(JsonElement.Parse("{}"))
        let refusal = await Assert.ThrowsAsync[OfflineRequestRefusal](() -> attempt.OpenAsync(CancellationToken.None))
        Assert.Equal("provider.invalid", refusal.Target)
        Assert.Empty(fixture.Target.Requests)
        Assert.Empty(handler.Requests)
        await fixture.Router.CloseAsync()
    }

    @Fact
    public async func OfflineModelCallEndsTheTurnWithAnOfflineSessionError() Task {
        using let directory = TestTempDirectory("provider-offline")
        let data = WrapperArgumentTests.PrivateDataDirectory(directory)
        let (_, diagnostic, launch) = WrapperArguments.ParseWithConfiguration(
            []string{"--offline", "--stdio", "--data-dir", data, "--secret-store", "memory"})
        Assert.Null(diagnostic)
        let clock = PlacementRetryClock()
        let handler = CaptureHandler()
        using let fetch = EngineFetch(launch!!, clock, _ -> nil, _ -> {}, buildClient: _ -> HttpMessageInvoker(handler))
        let process = ProcessScope(FeatureRegistrationCatalog.CreateRegistry())
        using let engine = process.OpenEngine(launch!!, clock: clock)
        let options = JsonElement.Parse("{\"model\":\"local/default\",\"providers\":[" +
            "{\"name\":\"local\",\"type\":\"openai\",\"baseUrl\":\"http://127.0.0.1:11434/v1\"}," +
            "{\"name\":\"remote\",\"type\":\"openai\",\"baseUrl\":\"https://provider.invalid/v1\",\"apiKey\":\"disabled-provider-key\"}]," +
            "\"models\":[{\"provider\":\"local\",\"id\":\"default\",\"name\":\"Local\"}," +
            "{\"provider\":\"remote\",\"id\":\"requested\",\"name\":\"Remote\",\"wireModel\":\"wire\"}]}")
        using let session = engine.OpenSession(CancellationToken.None, sessionOptions: options, suppressStart: true)
        let route = session.Route!!
        Assert.Equal("local/default", session.ModelSelection.Model)
        Assert.Null(session.Providers.ResolveModel("remote/requested"))
        Assert.Equal("offline", Assert.Single(session.Providers.ListModels().Where(
            model -> model.Identity.SelectionId == "remote/requested")).UnavailableReason)
        let config = TurnLoopConfig.ForTurn(session.TurnLoop, "remote/requested", "{}", ClientKind.Chat, []string{})
        let client = ProviderModelClient(fetch, session.Providers, _ -> RecordingConverter(), _ -> JsonElement.Parse("{}"))
        let work = TurnRunWork(config, client, ContinuationState(), OriginatingMessageId: "fixture-message")
        using let delivery = route.Events.SubscribeBroadcast()
        Assert.True(route.TurnDriver.TryEnqueue(work))
        let drained = Assert.IsType[QueueDrainResult.Drained](await route.TurnDriver.DrainQueueAsync())
        let result = Assert.IsType[RunResult.Failed](Assert.Single(drained.Runs))
        Assert.Equal("offline", result.Failure.LastAttempt.ResultClass)
        Assert.True(result.Outcome.LifecycleFailed)
        Assert.Equal("Offline mode does not reach provider.invalid, so remote/requested cannot be called.", result.Message)
        Assert.Equal(InterfaceStrings.Format(StringKeys.S01_073, []StringSlot{
            StringSlot("host", "provider.invalid"), StringSlot("model", "remote/requested")
        }), result.Message)
        Assert.Empty(handler.Requests)
        Assert.False(clock.Armed.Reader.TryRead(out _))
        let errors = List[JsonElement]()
        while delivery.TryRead(out let record) {
            Assert.NotEqual("model.call_failure", record.Type)
            if record.Type == "session.error" { errors.Add(record.Snapshot().Data) }
        }
        let error = Assert.Single(errors)
        Assert.Equal("offline", error.GetProperty("errorType").GetString())
        Assert.Equal(result.Message, error.GetProperty("message").GetString())
        Assert.Equal("fixture-message", error.GetProperty("originatingMessageId").GetString())
    }

    @Fact
    public async func AbortWhileCredentialCommandIsBlockedDoesNotReportProviderFailure() Task {
        let fixture = CommandFixture("hang-key")
        let handler = CaptureHandler()
        using let fetch = fixture.Fetch(handler)
        let key = Key("openai")
        using let registry = ProviderRegistry([]ProviderInstance{ProviderInstance(key.Id, fixture.Configuration())})
        let stages = List[string]()
        let hooks = ModelRequestHooks(ObserveStage: stages.Add)
        let client = ProviderModelClient(_ -> Turn(fetch, registry, key, fixtureAgent), _ -> JsonElement.Parse("{}"),
            FixtureStreamReader(), hooks)
        using let cancellation = SessionTurnCancellation()
        using let run = cancellation.BeginRun()
        let clock = fixture.Clock
        using let events = SessionEventCore(RegistryKey.Issue("credential-abort"), RecursiveReadWriteLock.CreateSessionLock(clock), clock, () -> true)
        using let delivery = events.SubscribeBroadcast()
        let work = TurnRunWork(ScriptedModelClient.Config(), client, ContinuationState())
        let pending = TurnLoopDriver(events, cancellation, clock).RunAsync(work, run)
        try {
            await fixture.Target.WaitingForStdout.Task.WaitAsync(TestLiveness.Watchdog)
            await cancellation.AbortAsync()
            let result = await pending.WaitAsync(TestLiveness.Watchdog)
            Assert.IsType[FailedRun.AbortedRun](Assert.IsType[RunResult.Failed](result).Failure)
            Assert.Equal(0, handler.Attempts)
            Assert.Equal(1, fixture.Target.Disposals)
            Assert.Equal[string]([]string{"0a", "0b"}, stages)
            let reported = List[string]()
            while delivery.TryRead(out let record) { reported.Add(record.Type) }
            Assert.Equal[string]([]string{"session.run_started", "assistant.turn_start", "assistant.turn_end", "session.run_ended"}, reported)
        } finally {
            await cancellation.AbortAsync()
            await fixture.Router.CloseAsync()
        }
    }

    @Fact
    public async func PreRequestFinalizesExactlyOncePerAttemptAcrossCredentialRetry() Task {
        let fixture = CommandFixture()
        let handler = CaptureHandler(script: (number int32) -> {
            let response = HttpResponseMessage(if number == 1 { HttpStatusCode.Unauthorized } else { HttpStatusCode.OK })
            response.Content = StringContent("{}")
            return response
        })
        using let fetch = fixture.Fetch(handler)
        let key = Key("openai")
        using let registry = ProviderRegistry([]ProviderInstance{ProviderInstance(key.Id, fixture.Configuration())})
        let stages = List[string]()
        let stageOrder = []string{"0a", "0b", "0c", "1", "2", "3", "4", "5", "6", "7", "7a", "8"}
        let warning = CanonicalMessage(MessageRole.User, TextContent("warning")) with { Slot = RequestSlot.G2 }
        let hint = CanonicalMessage(MessageRole.User, TextContent("hint")) with { Slot = RequestSlot.G1 }
        let finalized = List[ImmutableList[CanonicalMessage]]()
        let built = List[ImmutableList[CanonicalMessage]]()
        let hooks = ModelRequestHooks(ObserveStage: stages.Add, ObserveFinalizedMessages: finalized.Add, ObserveBuildMessages: built.Add,
            FinalCut: (messages ImmutableList[CanonicalMessage]) -> {
                if messages[0].Slot != RequestSlot.C { return nil }
                return messages.RemoveAt(0).Add(warning).Add(hint)
            })
        let request = JsonElement.Parse("{\"messages\":[{\"role\":\"user\",\"content\":\"cut me\"}]}")
        let converter = RecordingConverter()
        let model = "gpt-5.2"
        let client = ProviderModelClient(_ -> fetch.CreateProviderTurn(registry, key, "fixture/" + model, model, model, 42.0,
            _ -> converter, userAgent: fixtureAgent), _ -> request, FixtureStreamReader(), hooks)
        let clock = PlacementRetryClock()
        using let events = SessionEventCore(RegistryKey.Issue("pre-request-retry"), RecursiveReadWriteLock.CreateSessionLock(clock), clock, () -> true)
        using let cancellation = SessionTurnCancellation()
        using let run = cancellation.BeginRun()
        let work = TurnRunWork(ScriptedModelClient.Config(), client, ContinuationState(RetryBudgetRemaining: true))
        let pending = TurnLoopDriver(events, cancellation, clock).RunAsync(work, run)
        try {
            Assert.IsType[RunResult.Completed](await pending.WaitAsync(TestLiveness.Watchdog))
            Assert.False(clock.Armed.Reader.TryRead(out _))
            Assert.Equal[string](stageOrder.Concat(stageOrder), stages)
            Assert.Equal(2, finalized.Count)
            Assert.Equal(2, built.Count)
            Assert.Equal(2, handler.Requests.Count)
            Assert.Equal(2, fixture.Target.Requests.Count)
            Assert.Equal(2, converter.RequestOptions.Count)
            for i in 0 ... 2 {
                Assert.Same(finalized[i], built[i])
                Assert.Equal(CatalogEffort.Medium, converter.RequestOptions[i].ReasoningEffort)
                let wire = JsonElement.Parse(handler.Requests[i].Body).GetProperty("messages")
                Assert.Equal[string]([]string{"hint", "warning"}, wire.EnumerateArray().Select(part -> part.GetProperty("content").GetString()!!))
                Assert.Equal("Bearer command-fixture-" + (i + 1).ToString() + "-secret", handler.Requests[i].Headers["authorization"])
            }
        } finally {
            await cancellation.AbortAsync()
            await fixture.Router.CloseAsync()
        }
    }

    private sealed class CommandFixture {
        internal let Clock ManualTimeProvider = ManualTimeProvider()
        internal let Executable string = Path.GetFullPath("fixture credential helper")
        internal let Filter RedactionFilter
        internal let Target CommandTarget
        internal let Router ExecutionRouter
        internal let Command ProviderCredentialCommand
        internal let Process ProcessScope
        private let mode string

        internal init(mode string = "success") {
            this.mode = mode
            let registry = SeamRegistry()
            let hooks = ExecutionSessionHooks()
            registry.SessionConstruction.Register(hooks)
            registry.SessionControl.Register(hooks)
            registry.NativeSessionExecution.Register(hooks)
            registry.MethodInvocation.Register(hooks)
            registry.LifecycleProvider.Register(hooks)
            Target = CommandTarget(mode)
            registry.ExecutionTargets.Register(Target)
            registry.Build()
            Process = ProcessScope(registry)
            Filter = Process.Redaction
            Router = ExecutionRouter(registry, ExecutionLaunchers())
            Command = ProviderCredentialCommand(Router, RuntimeSecrets(MemorySecretStore(), Filter), Clock)
        }

        internal func Configuration(bearer string? = nil, type string = "openai") ProviderConfiguration ->
            ProviderConfiguration.Validate(ProviderConfig{Type: ProviderConfigType(type), BaseUrl: "https://provider.invalid",
                BearerToken: bearer, ApiKey: "fallback-fixture-secret",
                ApiKeyCommand: if mode == "relative" { "local-helper" } else { Executable }}, Filter, _ -> {})

        internal func Fetch(handler CaptureHandler, replay bool = false, offline bool = false) EngineFetch ->
            EngineFetch(LaunchConfiguration(replayRecordingPath: if replay { "recording.json" } else { nil }, offline: offline),
                Clock, _ -> nil, _ -> {}, buildClient: _ -> HttpMessageInvoker(handler), credentialCommand: Command)
    }

    private sealed class CommandTarget(mode string) : IExecutionTarget {
        public prop Kind string -> "local"
        public prop FeatureId string -> "credential-test-execution"
        internal let Requests List[ExecutionSpawn] = List[ExecutionSpawn]()
        internal let Waiting TaskCompletionSource = TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously)
        internal let WaitingForStdout TaskCompletionSource = TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously)
        internal var Disposals int32
        internal var ExitCancelled bool
        internal var StderrCancelled bool

        public func Files(descriptor ExecutionTargetDescriptor) IWorkspaceFiles -> throw NotSupportedException()

        public func SpawnAsync(descriptor ExecutionTargetDescriptor, request ExecutionSpawn, launchers ExecutionLaunchers,
                               token CancellationToken) Task[IExecutionProcess] {
            Assert.Same(ExecutionTargetDescriptor.Local, descriptor)
            Requests.Add(request)
            let number = Requests.Count
            let output = switch mode {
                case "invalid-output": Encoding.ASCII.GetBytes("private-output\nsecond-line\n")
                case "too-large": Encoding.ASCII.GetBytes(String('a', 8193) + "\n")
                case "hang-space": Encoding.ASCII.GetBytes("private-output ")
                case "hang-bom": []uint8{0xEF}
                case "hang-lf": Encoding.ASCII.GetBytes("private-output\nsecond-line")
                case "hang-cr": Encoding.ASCII.GetBytes("private-output\ra")
                case "hang-overflow": Encoding.ASCII.GetBytes(String('a', 8193))
                case "max-lf": Encoding.ASCII.GetBytes(String('a', 8192) + "\n")
                case "max-split-crlf": Encoding.ASCII.GetBytes(String('a', 8192) + "\r\n")
                case "unchanged": Encoding.ASCII.GetBytes("command-fixture-1-secret\r\n")
                default: Encoding.ASCII.GetBytes("command-fixture-$number-secret\r\n")
            }
            let processMode = if mode == "hang-on-refresh" && number == 1 { "success" } else { mode }
            return Task.FromResult[IExecutionProcess](CommandProcess(this, output, processMode))
        }
    }

    private sealed class CommandProcess(owner CommandTarget, output []uint8, mode string) : IExecutionProcess {
        private let input Stream = MemoryStream()
        private let stdout Stream = if mode.StartsWith("hang-", StringComparison.Ordinal) {
            EndlessPipe(output, (_ bool) -> {}, () -> { owner.WaitingForStdout.SetResult() })
        } else if mode == "max-split-crlf" { SplitTerminatorPipe(output) }
        else { MemoryStream(output) }
        private let stderr Stream = if mode.StartsWith("hang-", StringComparison.Ordinal) {
            EndlessPipe(Array.Empty[uint8](), (cancelled bool) -> { owner.StderrCancelled = cancelled })
        } else { MemoryStream(Encoding.ASCII.GetBytes("private-stderr")) }
        public prop StandardInput Stream -> input
        public prop StandardOutput Stream -> stdout
        public prop StandardError Stream -> stderr

        public func WaitForExitAsync(token CancellationToken) Task[int32] {
            if (mode is "timeout" or "cancelled") || mode.StartsWith("hang-", StringComparison.Ordinal) {
                owner.Waiting.SetResult()
                return WaitForCancellationAsync(token)
            }

            return Task.FromResult(if mode == "nonzero" { 7 } else { 0 })
        }

        private async func WaitForCancellationAsync(token CancellationToken) Task[int32] {
            try { return await TaskCompletionSource[int32]().Task.WaitAsync(token) }
            finally { owner.ExitCancelled = token.IsCancellationRequested }
        }

        public func KillTreeAsync() Task -> throw NotSupportedException()

        public func DisposeAsync() ValueTask {
            Assert.False(StandardInput.CanWrite)
            StandardInput.Dispose()
            StandardOutput.Dispose()
            StandardError.Dispose()
            owner.Disposals += 1
            return ValueTask.CompletedTask
        }
    }

    private sealed class SplitTerminatorPipe(bytes []uint8) : MemoryStream(bytes, false) {
        public override func ReadAsync(buffer Memory[uint8], cancellationToken CancellationToken) ValueTask[int32] {
            let beforeLf = Length - Position - 1
            return base.ReadAsync(if beforeLf > 0 && beforeLf < buffer.Length { buffer.Slice(0, int32(beforeLf)) }
                else { buffer }, cancellationToken)
        }
    }

    private sealed class EndlessPipe(bytes []uint8, onCancel Action[bool], onWait Action? = nil) : MemoryStream(bytes, false) {
        public override func ReadAsync(buffer Memory[uint8], cancellationToken CancellationToken) ValueTask[int32] ->
            if Position < Length { base.ReadAsync(buffer, cancellationToken) }
            else { ValueTask[int32](WaitAsync(cancellationToken)) }

        public override async func CopyToAsync(destination Stream, bufferSize int32, cancellationToken CancellationToken) Task {
            let _ = await WaitAsync(cancellationToken)
        }

        private async func WaitAsync(token CancellationToken) Task[int32] {
            onWait?.Invoke()
            try { return await TaskCompletionSource[int32]().Task.WaitAsync(token) }
            finally { onCancel.Invoke(token.IsCancellationRequested) }
        }
    }

    @Theory
    @InlineData("xxxxxxxx", "Stream line exceeded the 1 MiB limit without a line ending.", SseLimit.Line)
    @InlineData("data: é\ndata: é\n", "Stream event exceeded the 4 MiB limit.", SseLimit.Event)
    public async func ModelAdapterReportsDistinctIncompleteStreamReasons(body string, message string, limit SseLimit) Task {
        using let fetch = FixtureFetch(CaptureHandler(responseContent: () -> StringContent(body, Encoding.UTF8, "text/event-stream")))
        let key = Key("openai")
        using let registry = Registry(key, ProviderConfig{})
        let client = ProviderModelClient(_ -> Turn(fetch, registry, key, fixtureAgent), _ -> JsonElement.Parse("{}"), LimitReader())
        let context = ModelContext()
        let result = await client.AttemptAsync(context, _ -> ValueTask.CompletedTask, CancellationToken.None)
        let error = Assert.IsType[AttemptOutcome.NonRetryableError](result.Outcome)
        let reason = InterfaceStrings.Format(if limit == SseLimit.Line { StringKeys.S06_090 } else { StringKeys.S06_091 })
        Assert.Equal("incomplete_stream", error.ResultClass)
        Assert.Equal(message, error.Message)
        Assert.Equal(reason, error.Message)
        Assert.Same(context.Continuation, result.Continuation)
    }

    private sealed class LimitReader : IProviderStreamReader {
        public async func ReadAsync(attempt ProviderAttemptMetadata, response ProviderHttpResponse, context TurnAttemptContext,
                                   onChunk Func[StreamingChunk, ValueTask], httpToken CancellationToken) Task[ModelAttemptResult] {
            using let parser = SseParser(8, 5)
            let _ = await response.ReadWireAsync(parser, _ -> ValueTask.CompletedTask, httpToken)
            throw InvalidOperationException("The fixture stream should hit a parser limit.")
        }
    }

    @Theory
    @InlineData("valid")
    @InlineData("invalid")
    @InlineData("mixed")
    public async func LiveAnthropicPipelinePersistsArgumentsBeforeToolDispatch(mode string) Task {
        let invalid = mode == "invalid"
        let mixed = mode == "mixed"
        var response = File.ReadAllText(Path.Combine(AppContext.BaseDirectory, "AnthropicStreams", "thinking-tool.sse"))
        if invalid {
            response = response.Replace("\\\"test\\\"}", "}", StringComparison.Ordinal)
        } else if mixed {
            let marker = "event: content_block_start\ndata: {\"index\":2"
            response = response.Replace(marker,
                "event: content_block_start\ndata: {\"index\":1,\"content_block\":{\"type\":\"tool_use\",\"id\":\"bad\",\"name\":\"read\",\"input\":{}}}\n\n" +
                "event: content_block_delta\ndata: {\"index\":1,\"delta\":{\"type\":\"input_json_delta\",\"partial_json\":\"[]\"}}\n\n" +
                "event: content_block_stop\ndata: {\"index\":1}\n\n" + marker, StringComparison.Ordinal)
        }
        let followUp = File.ReadAllText(Path.Combine(AppContext.BaseDirectory, "AnthropicStreams", "text.sse"))
        let handler = CaptureHandler(script: (index int32) -> {
            let reply = HttpResponseMessage(HttpStatusCode.OK)
            reply.Content = StringContent(if index == 1 { response } else { followUp }, Encoding.UTF8, "text/event-stream")
            return reply
        })
        using let fetch = FixtureFetch(handler)
        let key = Key("anthropic")
        using let registry = Registry(key, ProviderConfig{Type: ProviderConfigType("anthropic"), ApiKey: "fixture"})
        let stages = List[ModelRequestStep]()
        let turns = List[ProviderTurn]()
        let chunks = List[StreamingChunk]()
        let openTurn = (_ TurnAttemptContext) -> {
            let turn = fetch.CreateProviderTurn(registry, key, "fixture/claude-opus-5-5", "claude-opus-5-5",
                "claude-opus-5-5", nil, _ -> AnthropicConverter(_ -> throw NotSupportedException()))
            turns.Add(turn)
            return turn
        }
        let hooks = ModelRequestHooks(Observe: stages.Add, Guard: (body JsonElement, size int32) -> {
            Assert.True(size > 0)
            Assert.Equal("claude-opus-5-5", body.GetProperty("model").GetString())
            Assert.Equal("user", body.GetProperty("messages")[0].GetProperty("role").GetString())
            Assert.Equal(turns.Count - 1, handler.Attempts)
        })
        let client = ProviderModelClient(openTurn, (context TurnAttemptContext) -> if context.Phase == "turnStart" {
            JsonElement.Parse("{\"messages\":[{\"role\":\"user\",\"content\":\"Inspect test\"}]}")
        } else { JsonElement.Parse("{}") }, nil, hooks)
        let clock = ManualTimeProvider()
        using let events = SessionEventCore(RegistryKey.Issue("live-anthropic"), RecursiveReadWriteLock.CreateSessionLock(clock), clock, () -> true)
        let user = UserMessageEventBuilder("Inspect test")
        let _ = await events.EmitAsync("live-anthropic", EventEmission(user.EventType, user.BuildRawData()), CancellationToken.None)
        using let live = events.SubscribeBroadcast()
        using let cancellation = SessionTurnCancellation()
        using let run = cancellation.BeginRun()
        let work = TurnRunWork(ScriptedModelClient.Config(), client, ContinuationState(), OnChunk: (chunk StreamingChunk) -> {
            chunks.Add(chunk)
            return ValueTask.CompletedTask
        }, FinishAttempt: (context TurnAttemptContext, result ModelAttemptResult) -> {
            Assert.NotNull(turns[turns.Count - 1].Client)
            if context.Phase != "turnStart" { return Task.FromResult(result) }
            let final = result.Response!!
            let completion = final.Completion
            let assistant = Assert.Single(completion.Choices).Message
            Assert.Equal("Next", Assert.IsType[TextContent](assistant.Content).Value)
            Assert.Equal("Check it.", assistant.ReasoningText)
            Assert.Equal(6L, result.Usage?.ReasoningTokens ?? -1L)
            let calls = assistant.ToolCalls!!
            Assert.Equal(if mixed { 2 } else { 1 }, calls.Count)
            let call = calls[calls.Count - 1]
            Assert.Equal("call_read", call.Id)
            let published = Assert.Single(events.Read(nil, 100).Where(item -> item.Type == "assistant.message")).Snapshot().Data
            let requests = published.GetProperty("toolRequests")
            Assert.Equal(call.Id, requests[requests.GetArrayLength() - 1].GetProperty("toolCallId").GetString())
            if invalid || mixed {
                let metadata = published.GetProperty("toolRequestMetadata")
                Assert.Equal(calls.Count, metadata.GetArrayLength())
                Assert.Equal(if invalid { "{\"path\":}" } else { "[]" }, metadata[0].GetProperty("rawArguments").GetString())
                Assert.Single(events.Read(nil, 100).Where(item -> item.Type == "tool.execution_complete"))
            }

            if invalid {
                Assert.Empty(Assert.IsType[AttemptOutcome.ToolCallsReady](result.Outcome).CallIds)
                Assert.Empty(final.RunnableTools)
                return Task.FromResult(result)
            }
            Assert.Equal(call.Id, Assert.Single(Assert.IsType[AttemptOutcome.ToolCallsReady](result.Outcome).CallIds))
            return Task.FromResult(result with { Outcome = AttemptOutcome.ResponseEmitted(nil) })
        })
        let outcome = await TurnLoopDriver(events, cancellation, clock).RunAsync(work, run)
        Assert.IsType[RunResult.Completed](outcome)
        let durableTools = events.Read(nil, 100).Where(item -> item.Type == "tool.execution_complete").Select(item -> item.Id).ToArray()
        let liveTools = List[string]()
        while live.TryRead(out let item) {
            if item.Type != "tool.execution_complete" { continue }
            Assert.False(item.Ephemeral)
            liveTools.Add(item.Id)
        }
        Assert.Equal(if invalid || mixed { 1 } else { 0 }, liveTools.Count)
        Assert.Equal(durableTools, liveTools.ToArray())
        Assert.Contains(chunks, chunk -> chunk.ReasoningContent == "Check it.")
        Assert.Contains(chunks, chunk -> chunk.ToolCallDeltas.Count != 0)
        let order = []ModelRequestStep{ModelRequestStep.ResolveModel, ModelRequestStep.PlanRoute,
            ModelRequestStep.PrepareHistory, ModelRequestStep.BuildTools, ModelRequestStep.CompletionOptions,
            ModelRequestStep.Headers, ModelRequestStep.Convert, ModelRequestStep.Dispatch,
            ModelRequestStep.ReduceAndNormalize, ModelRequestStep.PostProcess}
        Assert.Equal[ModelRequestStep](if invalid { order.Concat(order) } else { order }, stages)
        Assert.All(turns, turn -> Assert.Null(turn.Client))
        if invalid {
            Assert.Equal(2, handler.Attempts)
            Assert.Contains("tool_result", handler.Requests[1].Body)
        } else { Assert.Equal(1, handler.Attempts) }
    }

    @Theory
    @InlineData(true)
    @InlineData(false)
    public async func SendResponseSchemaReachesProviderBeforeAndAfterToolCall(structured bool) Task {
        let schema = if structured {
            "{\"type\":\"object\",\"properties\":{\"answer\":{\"type\":\"string\"}},\"required\":[\"answer\"],\"additionalProperties\":false}"
        } else { "{\"name\":\"annotation\",\"strict\":false,\"schema\":false}" }
        let rpcSchema = if structured { "{\"name\":\"response\",\"strict\":true,\"schema\":$schema}" } else { schema }
        let request = SendRequests.ReadBoundSingle(JsonElement.Parse("{\"prompt\":\"Inspect test\"," +
            "\"responseFormat\":{\"type\":\"json_schema\",\"jsonSchema\":$rpcSchema}}"), "schema-turn", false,
            structured: structured)
        let input = Path.Combine(AppContext.BaseDirectory, "AnthropicStreams")
        let tool = File.ReadAllText(Path.Combine(input, "thinking-tool.sse"))
        let answer = File.ReadAllText(Path.Combine(input, "text.sse"))
        let handler = CaptureHandler(script: (index int32) -> {
            let reply = HttpResponseMessage(HttpStatusCode.OK)
            reply.Content = StringContent(if index == 1 { tool } else { answer }, Encoding.UTF8, "text/event-stream")
            return reply
        })
        using let fetch = FixtureFetch(handler)
        let key = Key("anthropic")
        using let registry = Registry(key, ProviderConfig{Type: ProviderConfigType("anthropic"), ApiKey: "fixture"})
        let model = ProviderModelClient(_ -> fetch.CreateProviderTurn(registry, key, "fixture/claude-opus-5-5",
            "claude-opus-5-5", "claude-opus-5-5", nil, _ -> AnthropicConverter(_ -> throw NotSupportedException())),
            _ -> JsonElement.Parse("{}"))
        let clock = ManualTimeProvider()
        using let events = SessionEventCore(RegistryKey.Issue("schema-turn"),
            RecursiveReadWriteLock.CreateSessionLock(clock), clock, () -> true)
        using let cancellation = SessionTurnCancellation()
        let queue = SessionQueue(events, RecursiveReadWriteLock.CreateSessionLock(clock))
        let _ = await queue.EnqueueMessageAsync(request)
        let queued = Assert.Single((await queue.SnapshotAsync()).Items)
        let driver = TurnLoopDriver(events, cancellation, clock, (_, _, _) ->
            PromptCapture(JsonElement.Parse("{\"assembler\":{\"currentWorkingDirectory\":\"/work\",\"osType\":\"linux\"},\"variables\":{}}")),
            prepareDispatch: async (_, attempt, writer, _, token) -> {
                if attempt.Outcome is AttemptOutcome.ToolCallsReady {
                    let call = Assert.Single(attempt.Response!!.RunnableTools)
                    let invocation = Assert.IsType[FunctionInput](call.Input)
                    Assert.Equal("read", invocation.Name)
                    Assert.Equal("test", JsonElement.Parse(invocation.Arguments).GetProperty("path").GetString())
                    let read = ToolExecutionCompleteEventBuilder(call.Id, true)
                        .WithResult(ToolExecutionResultBuilder("fixture read result"))
                    await writer.EmitCompletionAsync(EventEmission(read.EventType, read.BuildRawData()), token)
                }
                return attempt
            })
        Assert.True(driver.TryEnqueue(TurnRunWork(ScriptedModelClient.Config(), model, ContinuationState(), Input: queued)))
        let drained = Assert.IsType[QueueDrainResult.Drained](await driver.DrainQueueAsync())
        Assert.IsType[RunResult.Completed](Assert.Single(drained.Runs))

        Assert.Equal(2, handler.Requests.Count)
        let expected = JsonElement.Parse("{\"type\":\"json_schema\",\"schema\":$schema}")
        let first = JsonElement.Parse(handler.Requests[0].Body)
        let followUp = JsonElement.Parse(handler.Requests[1].Body)
        Assert.DoesNotContain("tool_result", first.GetProperty("messages").GetRawText())
        let results = followUp.GetProperty("messages").EnumerateArray()
            .SelectMany(message -> message.GetProperty("content").EnumerateArray())
            .Where(block -> block.GetProperty("type").ValueEquals("tool_result"))
        let result = Assert.Single(results)
        Assert.Equal("call_read", result.GetProperty("tool_use_id").GetString())
        Assert.Contains("fixture read result", result.GetProperty("content").GetRawText())
        for captured in handler.Requests {
            let actual = JsonElement.Parse(captured.Body).GetProperty("output_config").GetProperty("format")
            Assert.True(JsonElement.DeepEquals(expected, actual), actual.GetRawText())
        }
    }

    @Theory
    @InlineData("reported")
    @InlineData("unreported")
    @InlineData("empty-500")
    @InlineData("body-500")
    @InlineData("cancelled")
    @InlineData("redacted")
    @InlineData("numeric-secret")
    @InlineData("failed-publication")
    @InlineData("undecodable-finish")
    @InlineData("content-filter")
    public async func UsageFollowsDeltasAndRequiresAResponseBody(mode string) Task {
        let failed = mode is ("empty-500" or "body-500" or "cancelled" or "undecodable-finish")
        var body = File.ReadAllText(Path.Combine(AppContext.BaseDirectory, "AnthropicStreams", "text.sse"))
        body = body.Replace("\"input_tokens\":11,\"output_tokens\":1",
            "\"input_tokens\":11,\"cache_read_input_tokens\":2,\"cache_creation_input_tokens\":3", StringComparison.Ordinal)
            .Replace("\"output_tokens\":4,\"input_tokens\":null", "\"output_tokens\":0", StringComparison.Ordinal)
        if mode == "numeric-secret" {
            body = body.Replace("\"input_tokens\":11", "\"input_tokens\":91022", StringComparison.Ordinal)
        }
        if mode == "unreported" {
            body = body.Replace(",\"usage\":{\"input_tokens\":11,\"cache_read_input_tokens\":2,\"cache_creation_input_tokens\":3}",
                "", StringComparison.Ordinal).Replace(",\"usage\":{\"output_tokens\":0}", "", StringComparison.Ordinal)
        }
        if mode == "cancelled" {
            body = body.Substring(0, body.IndexOf("event: message_delta", StringComparison.Ordinal))
                .Replace("\"content\":[],\"usage\":", "\"content\":[],\"stop_reason\":\"\\uD800\",\"usage\":", StringComparison.Ordinal)
        }
        if mode == "undecodable-finish" {
            body = body.Substring(0, body.IndexOf("event: message_stop", StringComparison.Ordinal))
                .Replace("\"stop_reason\":\"end_turn\"", "\"stop_reason\":\"\\uD800\"", StringComparison.Ordinal)
        }
        if mode == "content-filter" {
            body = body.Replace("\"stop_reason\":\"end_turn\"", "\"stop_reason\":\"refusal\"", StringComparison.Ordinal)
        }
        let content = if mode == "empty-500" { "" } else if mode == "body-500" { "{}" } else { body }
        let status = if mode is ("empty-500" or "body-500") { HttpStatusCode.InternalServerError } else { HttpStatusCode.OK }
        let responseContent Func[HttpContent] = () -> {
            if mode == "cancelled" {
                let stream = StreamContent(EndlessPipe(Encoding.UTF8.GetBytes(content), (_ bool) -> {}))
                stream.Headers.ContentType = MediaTypeHeaderValue("text/event-stream")
                return stream
            }
            return StringContent(content, Encoding.UTF8, "text/event-stream")
        }
        let handler = CaptureHandler(status: status, responseRequestId: "provider-request", responseContent: responseContent)
        using let fetch = FixtureFetch(handler)
        let key = Key("anthropic")
        using let registry = Registry(key, ProviderConfig{Type: ProviderConfigType("anthropic"), ApiKey: "fixture"})
        let client = ProviderModelClient(_ -> Turn(fetch, registry, key, fixtureAgent), _ -> JsonElement.Parse("{}"))
        let clock = ManualTimeProvider()
        let redaction = RedactionFilter(clock)
        using let secret = if mode == "redacted" { redaction.Register("messages") }
            else if mode == "numeric-secret" { redaction.Register("91027") } else { nil }
        let diagnostics = List[Exception]()
        using let events = SessionEventCore(RegistryKey.Issue("usage"), RecursiveReadWriteLock.CreateSessionLock(clock), clock,
            () -> true, reportFault: diagnostics.Add, redaction: redaction,
            stamp: emission -> {
                if mode == "failed-publication" && emission.Type == "assistant.usage" {
                    throw InvalidOperationException("Unexpected private diagnostic from the event writer.")
                }
                return emission.Data
            })
        using let cancellation = SessionTurnCancellation()
        using let run = cancellation.BeginRun()
        let order = List[string]()
        let answers = List[RecordedSessionEvent]()
        using let listener = events.Listen(record -> {
            if record.Type == "assistant.message_delta" { order.Add("published_delta") }
            if record.Type is ("assistant.usage" or "assistant.message") ||
               (mode == "cancelled" && record.Type == "model.call_failure") {
                answers.Add(record)
                order.Add(record.Type)
            }
        })
        let work = TurnRunWork(ScriptedModelClient.Config() with { Streaming = mode == "cancelled" }, client,
            ContinuationState(RetryBudgetRemaining: false),
            OnChunk: (chunk StreamingChunk) -> {
                if !string.IsNullOrEmpty(chunk.Content) {
                    order.Add("delta")
                    if mode == "cancelled" { run.RequestCancellation() }
                }
                return ValueTask.CompletedTask
            })
        let result = await TurnLoopDriver(events, cancellation, clock).RunAsync(work, run).WaitAsync(TestLiveness.Watchdog)
        if failed {
            let failure = Assert.IsType[RunResult.Failed](result).Failure
            if mode == "cancelled" { Assert.IsType[FailedRun.AbortedRun](failure) }
            if mode == "undecodable-finish" {
                Assert.Equal("incomplete_stream", Assert.IsType[AttemptOutcome.NonApiRetry](failure.LastAttempt).ResultClass)
            }
        } else { Assert.IsType[RunResult.Completed](result) }
        Assert.Single(handler.Requests)
        Assert.False(handler.Requests[0].Headers.ContainsKey("x-interaction-type"))
        if mode == "empty-500" {
            Assert.Empty(order)
            return
        }
        if mode == "failed-publication" {
            Assert.Equal[string]([]string{"delta", "delta", "assistant.message"}, order)
            Assert.Contains(events.Read(nil, 100), record -> record.Type == "assistant.message")
            let diagnostic = Assert.Single(diagnostics)
            Assert.Equal("UsagePublicationDroppedException", diagnostic.GetType().Name)
            Assert.Equal("Assistant usage event was dropped.", diagnostic.Message)
            Assert.Null(diagnostic.InnerException)
            return
        }
        Assert.Empty(diagnostics)
        if mode == "body-500" { Assert.Equal[string]([]string{"assistant.usage"}, order) }
        else if mode == "cancelled" {
            Assert.Equal("published_delta", order[0])
            Assert.Equal("delta", order[1])
            Assert.Equal("assistant.usage", order[order.Count - 2])
            Assert.Equal("model.call_failure", order[order.Count - 1])
            let failure = Assert.Single(answers.Where(record -> record.Type == "model.call_failure"))
            Assert.Equal("transport", failure.Snapshot().Data.GetProperty("failureKind").GetString())
            Assert.DoesNotContain("assistant.message", order)
        } else if mode == "undecodable-finish" { Assert.Equal[string]([]string{"delta", "delta", "assistant.usage"}, order) }
        else { Assert.Equal[string]([]string{"delta", "delta", "assistant.usage", "assistant.message"}, order) }
        let usage = Assert.Single(answers.Where(record -> record.Type == "assistant.usage"))
        Assert.True(usage.Ephemeral)
        Assert.DoesNotContain(events.Read(nil, 100), record -> record.Type == "assistant.usage")
        let data = usage.Snapshot().Data
        Assert.False(data.TryGetProperty("responseOrigin", out _))
        if failed { Assert.True(data.GetProperty("partial").GetBoolean()) }
        else { Assert.False(data.TryGetProperty("partial", out _)) }
        Assert.Equal("provider-request", data.GetProperty("providerCallId").GetString())
        Assert.Equal("conversation-user", data.GetProperty("interactionType").GetString())
        if mode == "redacted" {
            Assert.False(data.TryGetProperty("apiEndpoint", out _))
            Assert.Contains(events.Read(nil, 100), record -> record.Type == "assistant.message")
        } else { Assert.Equal("/v1/messages", data.GetProperty("apiEndpoint").GetString()) }
        if mode is ("cancelled" or "undecodable-finish") { Assert.False(data.TryGetProperty("finishReason", out _)) }
        if mode == "content-filter" {
            Assert.True(data.GetProperty("content_filter_triggered").GetBoolean())
            let answer = Assert.Single(answers.Where(record -> record.Type == "assistant.message"))
            Assert.Equal("content_filter", answer.Snapshot().Data.GetProperty("finishReason").GetString())
        } else { Assert.False(data.TryGetProperty("content_filter_triggered", out _)) }
        Assert.False(data.TryGetProperty("timings", out _))
        Assert.False(data.TryGetProperty("reasoningTokens", out _))
        if mode is ("reported" or "redacted" or "numeric-secret" or "cancelled" or "undecodable-finish" or "content-filter") {
            if mode == "numeric-secret" {
                Assert.False(data.TryGetProperty("inputTokens", out _))
                Assert.Contains(events.Read(nil, 100), record -> record.Type == "assistant.message")
            } else { Assert.Equal(16L, data.GetProperty("inputTokens").GetInt64()) }
            Assert.Equal(2L, data.GetProperty("cacheReadTokens").GetInt64())
            Assert.Equal(3L, data.GetProperty("cacheWriteTokens").GetInt64())
        } else {
            for name in []string{"inputTokens", "cacheReadTokens", "cacheWriteTokens"} {
                Assert.False(data.TryGetProperty(name, out _))
            }
        }
        if mode is ("reported" or "redacted" or "numeric-secret" or "undecodable-finish" or "content-filter") {
            Assert.Equal(0L, data.GetProperty("outputTokens").GetInt64())
        }
        else { Assert.False(data.TryGetProperty("outputTokens", out _)) }
        if !failed {
            Assert.Equal(data.GetProperty("apiCallId").GetString(), answers[1].Snapshot().Data.GetProperty("apiCallId").GetString())
        }
    }

    @Theory
    @InlineData(true, false)
    @InlineData(false, true)
    public async func AttemptPublishesOrderedAssistantChunksAndResolvesToolsBeforeDispatch(streaming bool,
                                                                                           allowParallel bool) Task {
        let body = "event: message_start\ndata: {\"message\":{\"id\":\"m\",\"model\":\"claude-test\"}}\n\n" +
            "event: content_block_start\ndata: {\"index\":0,\"content_block\":{\"type\":\"text\",\"text\":\"one\"}}\n\n" +
            "event: content_block_stop\ndata: {\"index\":0}\n\n" +
            "event: content_block_start\ndata: {\"index\":1,\"content_block\":{\"type\":\"thinking\",\"thinking\":\"thought\",\"signature\":\"sig\"}}\n\n" +
            "event: content_block_stop\ndata: {\"index\":1}\n\n" +
            "event: content_block_start\ndata: {\"index\":2,\"content_block\":{\"type\":\"text\",\"text\":\"tw\"}}\n\n" +
            "event: content_block_delta\ndata: {\"index\":2,\"delta\":{\"type\":\"text_delta\",\"text\":\"o\"}}\n\n" +
            "event: content_block_stop\ndata: {\"index\":2}\n\n" +
            "event: message_delta\ndata: {\"delta\":{\"stop_reason\":\"end_turn\"},\"usage\":{\"output_tokens\":8}}\n\n" +
            "event: message_stop\ndata: {}\n\n"
        let request = JsonElement.Parse("{\"messages\":[{\"role\":\"user\",\"content\":\"question\"}," +
            "{\"role\":\"assistant\",\"content\":\"earlier\",\"galaxyInterruptedSeparator\":\"private marker\"}]," +
            "\"tools\":[{\"type\":\"function\",\"function\":{\"name\":\"read\",\"parameters\":{\"type\":\"object\"}}}]}")
        let handler = CaptureHandler(responseContent: () -> StringContent(body, Encoding.UTF8, "text/event-stream"))
        using let fetch = FixtureFetch(handler)
        let key = Key("anthropic")
        using let registry = Registry(key, ProviderConfig{Type: ProviderConfigType("anthropic"), ApiKey: "fixture"})
        let order = List[string]()
        let stages = List[string]()
        let hooks = ModelRequestHooks(ObserveStage: stages.Add, Observe: (step ModelRequestStep) -> {
            if step == ModelRequestStep.Dispatch { order.Add("dispatch") }
        })
        let model = ProviderModelClient(_ -> fetch.CreateProviderTurn(registry, key, "fixture/fixture", "fixture", "fixture", 42.0,
            _ -> AnthropicConverter(_response -> throw NotSupportedException()), userAgent: fixtureAgent), _ -> request, hooks: hooks)
        let clock = ManualTimeProvider()
        using let events = SessionEventCore(RegistryKey.Issue("attempt-output"), RecursiveReadWriteLock.CreateSessionLock(clock),
            clock, () -> true)
        let seen = List[RecordedSessionEvent]()
        using let listener = events.Listen(record -> {
            order.Add(record.Type)
            seen.Add(record)
        })
        using let cancellation = SessionTurnCancellation()
        using let run = cancellation.BeginRun()
        let defaults = ScriptedModelClient.Config() with { Streaming = streaming }
        let config = if allowParallel { defaults } else { defaults with { AllowMultipleToolCalls = false } }
        let result = await TurnLoopDriver(events, cancellation, clock).RunAsync(TurnRunWork(config, model, ContinuationState()), run)
        Assert.IsType[RunResult.Completed](result)
        Assert.Equal[string]([]string{"0a", "0b", "0c", "1", "2", "3", "4", "5", "6", "7", "7a", "8"}, stages)
        let updated = order.IndexOf("session.tools_updated")
        Assert.True(updated >= 0 && updated < order.IndexOf("dispatch"))
        let usage = order.IndexOf("assistant.usage")
        Assert.True(usage >= 0 && usage < order.IndexOf("assistant.message"))
        let wire = JsonElement.Parse(Assert.Single(handler.Requests).Body)
        Assert.DoesNotContain("galaxyInterruptedSeparator", wire.GetRawText())
        let hasChoice = wire.TryGetProperty("tool_choice", out let choice)
        if allowParallel {
            Assert.False(hasChoice && choice.TryGetProperty("disable_parallel_tool_use", out _))
        } else {
            Assert.True(hasChoice)
            Assert.True(choice.GetProperty("disable_parallel_tool_use").GetBoolean())
        }
        let final = seen.Where(item -> item.Type == "assistant.message").Select(item -> item.Snapshot().Data).ToArray()
        Assert.Equal(2, final.Length)
        for i in 0 ... final.Length {
            Assert.Equal(i, final[i].GetProperty("chunkIndex").GetInt32())
            Assert.Equal(2, final[i].GetProperty("chunkCount").GetInt32())
            Assert.Equal(final[0].GetProperty("apiCallId").GetString(), final[i].GetProperty("apiCallId").GetString())
            Assert.Equal("0", final[i].GetProperty("turnId").GetString())
        }
        Assert.False(final[0].TryGetProperty("outputTokens", out _))
        Assert.Equal(8L, final[1].GetProperty("outputTokens").GetInt64())
        let thought = Assert.Single(seen.Where(item -> item.Type == "assistant.reasoning"))
        Assert.True(thought.Ephemeral)
        let durable = events.Read(nil, 100).Select(item -> item.Id).ToHashSet()
        for item in seen {
            let ephemeral = Galaxy.Contracts.SessionEventPersistence.IsAlwaysEphemeral(item.Type) ||
                item.Type == "assistant.reasoning"
            Assert.Equal(ephemeral, item.Ephemeral)
            Assert.Equal(!ephemeral, durable.Contains(item.Id))
        }
        if !streaming {
            Assert.DoesNotContain(seen, item -> item.Type is ("assistant.message_start" or "assistant.message_delta" or
                "assistant.reasoning_delta" or "assistant.tool_call_delta" or "assistant.streaming_delta"))
            return
        }
        let starts = seen.Where(item -> item.Type == "assistant.message_start").ToArray()
        Assert.Equal(2, starts.Length)
        for i in 0 ... starts.Length {
            let id = starts[i].Snapshot().Data.GetProperty("messageId").GetString()
            Assert.Equal(id, final[i].GetProperty("messageId").GetString())
            let deltas = seen.Where(item -> item.Type == "assistant.message_delta").Select(item -> item.Snapshot().Data)
                .Where(data -> data.GetProperty("messageId").GetString() == id)
            Assert.Equal(final[i].GetProperty("content").GetString(),
                string.Concat(deltas.Select(data -> data.GetProperty("deltaContent").GetString())))
        }
        let reasoningDelta = Assert.Single(seen.Where(item -> item.Type == "assistant.reasoning_delta")).Snapshot().Data
        Assert.Equal(reasoningDelta.GetProperty("reasoningId").GetString(), thought.Snapshot().Data.GetProperty("reasoningId").GetString())
        Assert.True(order.LastIndexOf("assistant.streaming_delta") < usage)
        Assert.True(order.LastIndexOf("assistant.message_delta") < usage)
    }

    @Theory
    @InlineData("assistant.usage", false)
    @InlineData("assistant.message", false)
    @InlineData("tool.execution_complete", true)
    public async func MainCancellationPreventsUncommittedCompletionEvents(cancelAt string, assistantCommitted bool) Task {
        let body = "event: message_start\ndata: {\"message\":{\"id\":\"m\",\"model\":\"claude-test\",\"usage\":{\"input_tokens\":1}}}\n\n" +
            "event: content_block_start\ndata: {\"index\":0,\"content_block\":{\"type\":\"tool_use\",\"id\":\"invalid\",\"input\":{}}}\n\n" +
            "event: content_block_stop\ndata: {\"index\":0}\n\n" +
            "event: message_delta\ndata: {\"delta\":{\"stop_reason\":\"tool_use\"},\"usage\":{\"output_tokens\":1}}\n\n" +
            "event: message_stop\ndata: {}\n\n"
        let handler = CaptureHandler(responseContent: () -> StringContent(body, Encoding.UTF8, "text/event-stream"))
        using let fetch = FixtureFetch(handler)
        let key = Key("anthropic")
        using let registry = Registry(key, ProviderConfig{Type: ProviderConfigType("anthropic"), ApiKey: "fixture"})
        let model = ProviderModelClient(_ -> Turn(fetch, registry, key, fixtureAgent), _ -> JsonElement.Parse("{}"))
        let clock = ManualTimeProvider()
        using let events = SessionEventCore(RegistryKey.Issue("cancel-on-usage"), RecursiveReadWriteLock.CreateSessionLock(clock),
            clock, () -> true)
        using let cancellation = SessionTurnCancellation()
        using let run = cancellation.BeginRun()
        using let listener = events.Listen(record -> {
            if cancelAt == "assistant.usage" && record.Type == cancelAt { run.RequestCancellation() }
        })
        events.BeforeEventCommitForTest = type -> {
            if cancelAt != "assistant.usage" && type == cancelAt { run.RequestCancellation() }
        }
        let result = await TurnLoopDriver(events, cancellation, clock).RunAsync(
            TurnRunWork(ScriptedModelClient.Config(), model, ContinuationState()), run)
        Assert.IsType[FailedRun.AbortedRun](Assert.IsType[RunResult.Failed](result).Failure)
        let durable = events.Read(nil, 100)
        Assert.Equal(assistantCommitted, durable.Any(record -> record.Type == "assistant.message"))
        if !assistantCommitted {
            Assert.DoesNotContain(durable, record -> record.Type == "tool.execution_start" || record.Type == "tool.execution_complete")
            return
        }
        // A committed start still settles its precomputed failure when abort wins the receipt commit.
        let types = durable.Select(record -> record.Type).ToList()
        let receipt = Assert.Single(durable, record -> record.Type == "tool.execution_complete").Snapshot().Data
        Assert.Equal("invalid", receipt.GetProperty("toolCallId").GetString())
        Assert.False(receipt.GetProperty("success").GetBoolean())
        Assert.True(types.IndexOf("tool.execution_start") < types.IndexOf("tool.execution_complete"))
    }

    @Theory
    @InlineData(false)
    @InlineData(true)
    public async func FailedOrCancelledDispatchFlushesSafeTextBeforePartialUsage(cancel bool) Task {
        let body = "event: message_start\ndata: {\"message\":{\"id\":\"m\",\"model\":\"claude-test\",\"usage\":{\"input_tokens\":7}}}\n\n" +
            "event: content_block_start\ndata: {\"index\":0,\"content_block\":{\"type\":\"text\",\"text\":\"\"}}\n\n" +
            "event: content_block_delta\ndata: {\"index\":0,\"delta\":{\"type\":\"text_delta\",\"text\":\"holdback-\"}}\n\n"
        let handler = CaptureHandler(responseContent: () -> StringContent(body, Encoding.UTF8, "text/event-stream"))
        using let fetch = FixtureFetch(handler)
        let key = Key("anthropic")
        using let registry = Registry(key, ProviderConfig{Type: ProviderConfigType("anthropic"), ApiKey: "fixture"})
        let model = ProviderModelClient(_ -> Turn(fetch, registry, key, fixtureAgent), _ -> JsonElement.Parse("{}"))
        let clock = ManualTimeProvider()
        let filter = RedactionFilter(clock)
        using let secret = filter.Register("holdback-complete")
        using let events = SessionEventCore(RegistryKey.Issue("terminal-stream-flush"), RecursiveReadWriteLock.CreateSessionLock(clock),
            clock, () -> true, redaction: filter)
        using let cancellation = SessionTurnCancellation()
        using let run = cancellation.BeginRun()
        let seen = List[RecordedSessionEvent]()
        using let listener = events.Listen(record -> {
            seen.Add(record)
            if cancel && record.Type == "assistant.streaming_delta" { run.RequestCancellation() }
        })
        let config = ScriptedModelClient.Config() with { Streaming = true, MaxRetries = 0U }
        let result = Assert.IsType[RunResult.Failed](await TurnLoopDriver(events, cancellation, clock).RunAsync(
            TurnRunWork(config, model, ContinuationState()), run))
        if cancel { Assert.IsType[FailedRun.AbortedRun](result.Failure) }
        else { Assert.Equal("incomplete_stream", result.Failure.LastAttempt.ResultClass) }
        let delta = Assert.Single(seen.Where(item -> item.Type == "assistant.message_delta"))
        let usage = Assert.Single(seen.Where(item -> item.Type == "assistant.usage"))
        Assert.Equal("holdback-", delta.Snapshot().Data.GetProperty("deltaContent").GetString())
        Assert.Equal(7L, usage.Snapshot().Data.GetProperty("inputTokens").GetInt64())
        Assert.True(seen.IndexOf(delta) < seen.IndexOf(usage))
        Assert.DoesNotContain(seen, item -> item.Type == "assistant.message")
    }

    @Fact
    public async func EmptyResponseIsTerminalWhenTheRetryBudgetIsSpent() Task {
        let body = "event: message_start\ndata: {\"message\":{\"id\":\"m\",\"model\":\"claude-test\"}}\n\n" +
            "event: message_delta\ndata: {\"delta\":{\"stop_reason\":\"end_turn\"}}\n\n" +
            "event: message_stop\ndata: {}\n\n"
        let handler = CaptureHandler(responseContent: () -> StringContent(body, Encoding.UTF8, "text/event-stream"))
        using let fetch = FixtureFetch(handler)
        let key = Key("anthropic")
        using let registry = Registry(key, ProviderConfig{Type: ProviderConfigType("anthropic"), ApiKey: "fixture"})
        let model = ProviderModelClient(_ -> Turn(fetch, registry, key, fixtureAgent), _ -> JsonElement.Parse("{}"))
        let clock = ManualTimeProvider()
        let flags = SessionFeatureFlags(ImmutableDictionary[string, bool].Empty.Add("STREAM_INTERRUPTION_RECOVERY", true), nil)
        using let events = SessionEventCore(RegistryKey.Issue("empty-terminal"), RecursiveReadWriteLock.CreateSessionLock(clock),
            clock, () -> true)
        using let cancellation = SessionTurnCancellation()
        using let run = cancellation.BeginRun()
        let seen = List[string]()
        using let listener = events.Listen(record -> seen.Add(record.Type))
        let result = await TurnLoopDriver(events, cancellation, clock, flags: flags).RunAsync(
            TurnRunWork(ScriptedModelClient.Config() with { MaxRetries = 0U }, model, ContinuationState()), run)
            .WaitAsync(TestLiveness.Watchdog)
        Assert.IsType[RunResult.Completed](result)
        Assert.Single(handler.Requests)
        Assert.Contains("assistant.message", seen)
        Assert.DoesNotContain("assistant.turn_retry", seen)
        Assert.DoesNotContain("model.call_failure", seen)
    }

    @Fact
    public func InteractionHeaderIsRuntimeOwnedAndCopilotOnly() {
        let headers = Dictionary[string, FetchHeader](StringComparer.OrdinalIgnoreCase)
        headers["x-interaction-type"] = FetchHeader("x-interaction-type", "forged")
        Assert.Equal("X-Interaction-Type", ProviderHeaders.RuntimeOwnedName("x-interaction-type", "Authorization"))
        ProviderHeaders.ApplyInteractionType(headers, ProviderType.GitHubCopilot, "conversation-subagent")
        Assert.Equal("conversation-subagent", headers["X-Interaction-Type"].Value)
        ProviderHeaders.ApplyInteractionType(headers, ProviderType.Anthropic, "conversation-user")
        Assert.Empty(headers)
    }

    @Fact
    public async func AbortDuringAssistantPublicationDoesNotHandOffRunnableTools() Task {
        let body = File.ReadAllText(Path.Combine(AppContext.BaseDirectory, "AnthropicStreams", "thinking-tool.sse"))
        let handler = CaptureHandler(responseContent: () -> StringContent(body, Encoding.UTF8, "text/event-stream"))
        using let fetch = FixtureFetch(handler)
        let key = Key("anthropic")
        using let registry = Registry(key, ProviderConfig{Type: ProviderConfigType("anthropic"), ApiKey: "fixture"})
        let client = ProviderModelClient(_ -> Turn(fetch, registry, key, fixtureAgent), _ -> JsonElement.Parse("{}"))
        using let cancellation = SessionTurnCancellation()
        using let run = cancellation.BeginRun()
        let clock = ManualTimeProvider()
        using let events = SessionEventCore(RegistryKey.Issue("publication-abort"), RecursiveReadWriteLock.CreateSessionLock(clock), clock, () -> true)
        using let listener = events.Listen(record -> {
            if record.Type == "assistant.message" { run.RequestCancellation() }
        })
        var settled = false
        let work = TurnRunWork(ScriptedModelClient.Config(), client, ContinuationState(),
            FinishAttempt: (_ TurnAttemptContext, result ModelAttemptResult) -> {
                Assert.IsType[AttemptOutcome.UserAbort](result.Outcome)
                Assert.Null(result.Response)
                settled = true
                return Task.FromResult(result)
            })
        let outcome = await TurnLoopDriver(events, cancellation, clock).RunAsync(work, run)
        Assert.IsType[FailedRun.AbortedRun](Assert.IsType[RunResult.Failed](outcome).Failure)
        Assert.True(settled)
        Assert.Single(events.Read(nil, 100).Where(item -> item.Type == "assistant.message"))
        Assert.Equal(1, handler.Attempts)
    }

    @Theory
    @InlineData(false)
    @InlineData(true)
    public async func IncompleteAnthropicStreamRetriesOnlyAtAnEventBoundary(insideFrame bool) Task {
        let body = "event: message_start\ndata: {\"message\":{\"id\":\"m\",\"model\":\"claude-test\"}}\n\n" +
            (if insideFrame { "event: content_block_start\ndata: {\"index\":0,\"content_block\":{\"type\":\"text\",\"text\":\"\"}}\n" } else { "" })
        let handler = CaptureHandler(responseContent: () -> StringContent(body, Encoding.UTF8, "text/event-stream"))
        using let fetch = FixtureFetch(handler)
        let key = Key("anthropic")
        using let registry = Registry(key, ProviderConfig{Type: ProviderConfigType("anthropic"), ApiKey: "fixture"})
        let client = ProviderModelClient(_ -> Turn(fetch, registry, key, fixtureAgent), _ -> JsonElement.Parse("{}"))
        using let cancellation = SessionTurnCancellation()
        using let run = cancellation.BeginRun()
        let clock = PlacementRetryClock()
        using let events = SessionEventCore(RegistryKey.Issue("stream-eof"), RecursiveReadWriteLock.CreateSessionLock(clock), clock, () -> true)
        let config = ScriptedModelClient.Config() with { MaxRetries = 1U }
        let pending = TurnLoopDriver(events, cancellation, clock).RunAsync(TurnRunWork(config, client, ContinuationState()), run)
        if insideFrame {
            let first = await Task.WhenAny(pending, clock.Armed.Reader.WaitToReadAsync().AsTask()).WaitAsync(TestWatchdog.Timeout)
            Assert.Same(pending, first)
        } else {
            let delay = await clock.Armed.Reader.ReadAsync().AsTask().WaitAsync(TestWatchdog.Timeout)
            Assert.Equal(TimeSpan.FromSeconds(1), delay)
            clock.Advance(delay)
        }
        let outcome = Assert.IsType[RunResult.Failed](await pending.WaitAsync(TestWatchdog.Timeout))
        Assert.Equal("incomplete_stream", outcome.Failure.LastAttempt.ResultClass)
        Assert.Equal(if insideFrame { 1 } else { 2 }, handler.Attempts)
        Assert.False(clock.Armed.Reader.TryRead(out _))
    }

    @Theory
    @InlineData(false)
    @InlineData(true)
    public async func TwoDoneButUnfinalizableStreamsEndTheTurn(sentinel bool) Task {
        let body = if sentinel { "data: [DONE]\n\n" } else {
            File.ReadAllText(Path.Combine(AppContext.BaseDirectory, "AnthropicStreams", "thinking-tool.sse"))
                .Replace("\"stop_reason\":\"tool_use\"", "\"stop_reason\":42", StringComparison.Ordinal)
        }
        let handler = CaptureHandler(responseContent: () -> StringContent(body, Encoding.UTF8, "text/event-stream"))
        using let fetch = FixtureFetch(handler)
        let key = Key("anthropic")
        using let registry = Registry(key, ProviderConfig{Type: ProviderConfigType("anthropic"), ApiKey: "fixture"})
        let client = ProviderModelClient(_ -> Turn(fetch, registry, key, fixtureAgent), _ -> JsonElement.Parse("{}"))
        using let cancellation = SessionTurnCancellation()
        using let run = cancellation.BeginRun()
        let clock = PlacementRetryClock()
        using let events = SessionEventCore(RegistryKey.Issue("malformed-stream"), RecursiveReadWriteLock.CreateSessionLock(clock), clock, () -> true)
        let work = TurnRunWork(ScriptedModelClient.Config(), client, ContinuationState())
        let pending = TurnLoopDriver(events, cancellation, clock).RunAsync(work, run)
        let delay = await clock.Armed.Reader.ReadAsync().AsTask().WaitAsync(TestWatchdog.Timeout)
        Assert.Equal(TimeSpan.FromSeconds(1), delay)
        Assert.Equal(1, handler.Attempts)
        clock.Advance(delay)
        let outcome = Assert.IsType[RunResult.Failed](await pending.WaitAsync(TestWatchdog.Timeout))
        Assert.Equal("incomplete_stream", Assert.IsType[AttemptOutcome.NonRetryableError](outcome.Failure.LastAttempt).ResultClass)
        Assert.Equal("The response stopped before completing. Try again or choose another model.", outcome.Message)
        Assert.Empty(events.ReadConversation().ChatMessages)
        Assert.Equal(2, handler.Attempts)
        Assert.False(clock.Armed.Reader.TryRead(out _))
        let failures = events.TailEphemeral().Where(item -> item.Type == "model.call_failure").ToArray()
        Assert.Equal(2, failures.Length)
        Assert.All(failures, item -> Assert.Equal("transport", item.Snapshot().Data.GetProperty("failureKind").GetString()))
    }

    @Fact
    public async func TransportCancellationReportsAnAbortWithoutRetrying() Task {
        let clock = PlacementRetryClock()
        let handler = CaptureHandler(responseContent: () -> StreamContent(InterruptedBody(OperationCanceledException())))
        using let fetch = FixtureFetch(handler)
        let key = Key("openai")
        using let registry = Registry(key, ProviderConfig{ApiKey: "fixture"})
        let client = ProviderModelClient(_ -> Turn(fetch, registry, key, fixtureAgent), _ -> JsonElement.Parse("{}"), BodyReader())
        using let events = SessionEventCore(RegistryKey.Issue("cancelled-body"), RecursiveReadWriteLock.CreateSessionLock(clock), clock, () -> true)
        using let cancellation = SessionTurnCancellation()
        using let run = cancellation.BeginRun()
        let work = TurnRunWork(ScriptedModelClient.Config(), client, ContinuationState())
        let result = await TurnLoopDriver(events, cancellation, clock).RunAsync(work, run).WaitAsync(TestWatchdog.Timeout)
        let failed = Assert.IsType[RunResult.Failed](result)
        let abort = Assert.IsType[AttemptOutcome.UserAbort](Assert.IsType[FailedRun.AbortedRun](failed.Failure).LastAttempt)
        let message = InterfaceStrings.Format(StringKeys.S05_006)
        Assert.Equal(message, abort.ErrorText)
        let record = Assert.Single(events.TailEphemeral().Where(item -> item.Type == "model.call_failure")).Snapshot().Data
        Assert.Equal(message, record.GetProperty("errorMessage").GetString())
        Assert.Equal("transport", record.GetProperty("failureKind").GetString())
        Assert.Single(handler.Requests)
        Assert.False(clock.Armed.Reader.TryRead(out _))
    }

    @Fact
    public async func AnthropicCompletesWithoutWaitingForHttpEof() Task {
        let bytes = File.ReadAllBytes(Path.Combine(AppContext.BaseDirectory, "AnthropicStreams", "text.sse"))
        var readPastTerminal = false
        let handler = CaptureHandler(responseContent: () -> {
            let content = StreamContent(EndlessPipe(bytes, (_ bool) -> {}, () -> { readPastTerminal = true }))
            content.Headers.ContentType = MediaTypeHeaderValue("text/event-stream")
            return content
        })
        using let fetch = FixtureFetch(handler)
        let key = Key("anthropic")
        using let registry = Registry(key, ProviderConfig{Type: ProviderConfigType("anthropic"), ApiKey: "fixture"})
        let client = ProviderModelClient(_ -> Turn(fetch, registry, key, fixtureAgent), _ -> JsonElement.Parse("{}"))
        using let deadline = CancellationTokenSource(TestLiveness.Watchdog)
        let result = await client.AttemptAsync(ModelContext(), _ -> ValueTask.CompletedTask, deadline.Token)
        Assert.IsType[AttemptOutcome.ResponseEmitted](result.Outcome)
        let content = Assert.Single(result.Response!!.Completion.Choices).Message.Content
        Assert.Equal("Hello world!", Assert.IsType[TextContent](content).Value)
        Assert.False(readPastTerminal)
        Assert.Equal(1, handler.Attempts)
    }

    @Theory
    @InlineData(false)
    @InlineData(true)
    public async func CancellationBeforeHttpSendSkipsProviderFailure(duringTransportSetup bool) Task {
        let handler = CaptureHandler()
        using let cancellation = SessionTurnCancellation()
        using let run = cancellation.BeginRun()
        using let fetch = EngineFetch(LaunchConfiguration(), TimeProvider.System, _ -> nil, _ -> {},
            buildClient: _ -> {
                if duringTransportSetup { run.RequestCancellation() }
                return HttpMessageInvoker(handler)
            })
        let key = Key("anthropic")
        using let registry = Registry(key, ProviderConfig{Type: ProviderConfigType("anthropic"), ApiKey: "fixture"})
        let hooks = ModelRequestHooks(Guard: (_ JsonElement, _ int32) -> {
            if !duringTransportSetup { run.RequestCancellation() }
        })
        let client = ProviderModelClient((_ TurnAttemptContext) -> Turn(fetch, registry, key, fixtureAgent),
            (_ TurnAttemptContext) -> JsonElement.Parse("{}"), nil, hooks)
        let clock = ManualTimeProvider()
        using let events = SessionEventCore(RegistryKey.Issue("guard-abort"), RecursiveReadWriteLock.CreateSessionLock(clock), clock, () -> true)
        using let delivery = events.SubscribeBroadcast()
        let work = TurnRunWork(ScriptedModelClient.Config(), client, ContinuationState())
        let result = await TurnLoopDriver(events, cancellation, clock).RunAsync(work, run)
        Assert.IsType[FailedRun.AbortedRun](Assert.IsType[RunResult.Failed](result).Failure)
        Assert.Equal(0, handler.Attempts)
        let reported = List[string]()
        while delivery.TryRead(out let record) { reported.Add(record.Type) }
        Assert.Equal[string]([]string{"session.run_started", "assistant.turn_start", "assistant.turn_end", "session.run_ended"}, reported)
    }

    @Fact
    public async func DispatchInterceptorReadsCanonicalAndWireBodiesWithoutOpeningLiveHttp() Task {
        let launch = LaunchConfiguration(replayRecordingPath: "recording.json", replayMode: ReplayMode.Replay)
        using let fetch = EngineFetch(launch, TimeProvider.System, _ -> nil, _ -> {},
            buildClient: _ -> throw InvalidOperationException("Replay opened a live HTTP transport."))
        let key = Key("anthropic")
        using let registry = Registry(key, ProviderConfig{Type: ProviderConfigType("anthropic")})
        let fixture = File.ReadAllBytes(Path.Combine(AppContext.BaseDirectory, "AnthropicStreams", "text.sse"))
        let hooks = ModelRequestHooks(Dispatch: (context TurnAttemptContext, attempt ProviderAttempt, _ CancellationToken) -> {
            Assert.Equal("turnStart", context.Phase)
            Assert.Equal("user", attempt.CanonicalBody.GetProperty("messages")[0].GetProperty("role").GetString())
            let wire = JsonElement.Parse(attempt.WireBody.Span)
            Assert.Equal("text", wire.GetProperty("messages")[0].GetProperty("content")[0].GetProperty("type").GetString())
            return Task.FromResult(ProviderHttpResponse.FromWire(attempt.Url, HttpStatusCode.OK,
                []FetchHeader{FetchHeader("Content-Type", "text/event-stream")}, MemoryStream(fixture)))
        })
        let client = ProviderModelClient((_ TurnAttemptContext) -> fetch.CreateProviderTurn(registry, key, "fixture/claude-sonnet-4-5",
            "claude-sonnet-4-5", "claude-sonnet-4-5", nil, _ -> AnthropicConverter(_ -> throw NotSupportedException())),
            (_ TurnAttemptContext) -> JsonElement.Parse("{\"messages\":[{\"role\":\"user\",\"content\":\"Hello\"}]}"), nil, hooks)
        let dispatch = ModelDispatchState(CancellationToken.None, CancellationToken.None)
        let result = await client.AttemptAsync(ModelContext() with { DispatchState = dispatch },
            _ -> ValueTask.CompletedTask, CancellationToken.None)
        Assert.False(dispatch.Written.IsDispatched)
        Assert.False(dispatch.PreparingToDispatch)
        Assert.True(dispatch.OutputObserved)
        Assert.IsType[AttemptOutcome.ResponseEmitted](result.Outcome)
        let content = Assert.Single(result.Response!!.Completion.Choices).Message.Content
        Assert.Equal("Hello world!", Assert.IsType[TextContent](content).Value)
    }

    @Theory
    @InlineData("success")
    @InlineData("error-with-body")
    @InlineData("bodyless-error")
    @InlineData("cancelled")
    @InlineData("forwarded")
    public async func DispatchHookReportsOnlyObservedResponsesWithTheirOrigin(mode string) Task {
        let clock = ManualTimeProvider()
        let forwarded = mode == "forwarded"
        let cancelled = mode == "cancelled"
        let failed = mode is ("error-with-body" or "bodyless-error")
        let hasBody = mode != "bodyless-error"
        let fixture = File.ReadAllBytes(Path.Combine(AppContext.BaseDirectory, "AnthropicStreams", "text.sse"))
        let handler = CaptureHandler(responseContent: () -> StreamContent(MemoryStream(fixture)))
        var clients = 0
        using let fetch = EngineFetch(LaunchConfiguration(), clock, _ -> nil, _ -> {}, buildClient: _ -> {
            clients++
            return HttpMessageInvoker(handler)
        })
        let key = Key("anthropic")
        using let registry = Registry(key, ProviderConfig{Type: ProviderConfigType("anthropic"), ApiKey: "fixture"})
        using let events = SessionEventCore(RegistryKey.Issue("hook-usage"), RecursiveReadWriteLock.CreateSessionLock(clock),
            clock, () -> true)
        using let cancellation = SessionTurnCancellation()
        using let run = cancellation.BeginRun()
        var observedDispatch ModelDispatchState? = nil
        let hooks = ModelRequestHooks(Dispatch: (context TurnAttemptContext, attempt ProviderAttempt, token CancellationToken) -> {
            observedDispatch = context.DispatchState!!
            if forwarded { return attempt.OpenAsync(token) }
            if cancelled { run.RequestCancellation() }
            let status = if failed { HttpStatusCode.InternalServerError } else { HttpStatusCode.OK }
            let body = if !hasBody { Array.Empty[uint8]() }
                else if failed { Encoding.UTF8.GetBytes("{\"error\":{\"message\":\"Fixture error\"}}") } else { fixture }
            return Task.FromResult(ProviderHttpResponse.FromWire(attempt.Url, status,
                []FetchHeader{FetchHeader("Content-Type", "text/event-stream")}, MemoryStream(body)))
        })
        let client = ProviderModelClient(_ -> Turn(fetch, registry, key, fixtureAgent), _ -> JsonElement.Parse("{}"), nil, hooks)
        let work = TurnRunWork(ScriptedModelClient.Config(), client, ContinuationState(RetryBudgetRemaining: false))
        let result = await TurnLoopDriver(events, cancellation, clock).RunAsync(work, run).WaitAsync(TestLiveness.Watchdog)
        Assert.Equal(if forwarded { 1 } else { 0 }, clients)
        Assert.Equal(forwarded, observedDispatch!!.Written.IsDispatched)
        let records = events.TailEphemeral()
        if failed || cancelled { Assert.IsType[RunResult.Failed](result) }
        else { Assert.IsType[RunResult.Completed](result) }
        if hasBody && !cancelled {
            let usage = Assert.Single(records, item -> item.Type == "assistant.usage").Snapshot().Data
            if forwarded { Assert.False(usage.TryGetProperty("responseOrigin", out _)) }
            else { Assert.Equal("synthetic", usage.GetProperty("responseOrigin").GetString()) }
            if failed { Assert.True(usage.GetProperty("partial").GetBoolean()) }
            else { Assert.False(usage.TryGetProperty("partial", out _)) }
        } else { Assert.DoesNotContain(records, item -> item.Type == "assistant.usage") }
        if failed {
            let failure = Assert.Single(records, item -> item.Type == "model.call_failure").Snapshot().Data
            Assert.Equal("synthetic", failure.GetProperty("responseOrigin").GetString())
            Assert.Equal("top_level", failure.GetProperty("source").GetString())
        } else { Assert.DoesNotContain(records, item -> item.Type == "model.call_failure") }
        await events.EmitShutdownAsync(clock.GetUtcNow(), "routine", "hook-test")
        let shutdown = Assert.Single(events.Read(nil, 100), item -> item.Type == "session.shutdown").Snapshot().Data
        let metrics = shutdown.GetProperty("modelMetrics").EnumerateObject()
        if forwarded { Assert.Single(metrics) }
        else { Assert.Empty(metrics) }
    }

    @Fact
    public func CompletionJoinsChoicesAndPromotesReasoningAliases() {
        let left = CanonicalMessageJson.Read(JsonElement.Parse("{\"role\":\"assistant\",\"content\":\"one\",\"reasoning_content\":\"first \"}"))
        let right = CanonicalMessageJson.Read(JsonElement.Parse("{\"role\":\"assistant\",\"content\":\" two\",\"reasoning\":\"second\"}"))
        let completion = CanonicalCompletion("id", "fixture", 0L,
            []CompletionChoice{CompletionChoice(0, left, "stop"), CompletionChoice(1, right, "length")}, nil, ProviderReportedUsage())
        let choice = Assert.Single(CompletionPostProcessing.MergeChoices(completion).Choices)
        Assert.Equal("one two", Assert.IsType[TextContent](choice.Message.Content).Value)
        Assert.Equal("first second", choice.Message.ReasoningText)
        Assert.Equal("length", choice.FinishReason)
    }

    @Theory
    @InlineData("tool_use", "tool_calls", false)
    @InlineData("max_tokens", "length", true)
    public async func SingleAnthropicRefusalDiscardsValidToolCalls(stopReason string, finishReason string, split bool) Task {
        let start = "event: message_start\ndata: {\"message\":{\"id\":\"m\",\"model\":\"claude-test\"}}\n\n" +
            "event: content_block_start\ndata: {\"index\":0,\"content_block\":{\"type\":\"tool_use\",\"id\":\"call_read\",\"name\":\"read\",\"input\":{}}}\n\n" +
            "event: content_block_stop\ndata: {\"index\":0}\n\n"
        let thinking = "event: content_block_start\ndata: {\"index\":1,\"content_block\":{\"type\":\"thinking\",\"thinking\":\"Checked\",\"signature\":\"sig\"}}\n\n" +
            "event: content_block_stop\ndata: {\"index\":1}\n\n"
        let body = start + (if split { thinking } else { "" }) +
            "event: message_delta\ndata: {\"delta\":{\"stop_reason\":\"$stopReason\",\"refusal\":\"Refused\"}}\n\n" +
            "event: message_stop\ndata: {}\n\n"
        let handler = CaptureHandler(responseContent: () -> StringContent(body, Encoding.UTF8, "text/event-stream"))
        using let fetch = FixtureFetch(handler)
        let key = Key("anthropic")
        using let registry = Registry(key, ProviderConfig{Type: ProviderConfigType("anthropic"), ApiKey: "fixture"})
        let client = ProviderModelClient(_ -> Turn(fetch, registry, key, fixtureAgent),
            _ -> JsonElement.Parse("{\"tools\":[{\"type\":\"function\",\"function\":{\"name\":\"read\",\"parameters\":{\"type\":\"object\"}}}]}"))
        let clock = ManualTimeProvider()
        using let events = SessionEventCore(RegistryKey.Issue("single-refusal"), RecursiveReadWriteLock.CreateSessionLock(clock),
            clock, () -> true)
        using let cancellation = SessionTurnCancellation()
        using let run = cancellation.BeginRun()
        let work = TurnRunWork(ScriptedModelClient.Config(), client, ContinuationState(),
            FinishAttempt: (_ TurnAttemptContext, result ModelAttemptResult) -> {
                Assert.IsType[AttemptOutcome.ResponseEmitted](result.Outcome)
                let response = result.Response!!
                let choice = Assert.Single(response.Completion.Choices)
                Assert.Equal(finishReason, choice.FinishReason)
                Assert.Null(choice.Message.ToolCalls)
                Assert.Empty(response.RunnableTools)
                Assert.Empty(response.ToolFailures)
                return Task.FromResult(result)
            })
        Assert.IsType[RunResult.Completed](await TurnLoopDriver(events, cancellation, clock).RunAsync(work, run))
        Assert.Single(handler.Requests)
        Assert.Null(Assert.Single(events.ReadConversation().ChatMessages).ToolCalls)
        let records = events.Read(nil, 100)
        let published = Assert.Single(records.Where(item -> item.Type == "assistant.message")).Snapshot().Data
        Assert.Equal("Refused", published.GetProperty("content").GetString())
        Assert.False(published.TryGetProperty("toolRequests", out _))
        Assert.False(published.TryGetProperty("toolRequestMetadata", out _))
        Assert.False(published.TryGetProperty("reasoningBlocks", out _))
        Assert.DoesNotContain(records, item -> item.Type is ("tool.execution_complete" or "session.context_message"))
    }

    @Fact
    public async func CallFreeSplitAnthropicRefusalPublishesAndProjectsVisibleText() Task {
        let body = "event: message_start\ndata: {\"message\":{\"id\":\"m\",\"model\":\"claude-test\"}}\n\n" +
            "event: content_block_start\ndata: {\"index\":0,\"content_block\":{\"type\":\"text\",\"text\":\"\"}}\n\n" +
            "event: content_block_stop\ndata: {\"index\":0}\n\n" +
            "event: content_block_start\ndata: {\"index\":1,\"content_block\":{\"type\":\"thinking\",\"thinking\":\"Checked\",\"signature\":\"sig\"}}\n\n" +
            "event: content_block_stop\ndata: {\"index\":1}\n\n" +
            "event: message_delta\ndata: {\"delta\":{\"stop_reason\":\"end_turn\",\"refusal\":\"Refused\"}}\n\n" +
            "event: message_stop\ndata: {}\n\n"
        let handler = CaptureHandler(responseContent: () -> StringContent(body, Encoding.UTF8, "text/event-stream"))
        using let fetch = FixtureFetch(handler)
        let key = Key("anthropic")
        using let registry = Registry(key, ProviderConfig{Type: ProviderConfigType("anthropic"), ApiKey: "fixture"})
        let client = ProviderModelClient(_ -> Turn(fetch, registry, key, fixtureAgent), _ -> JsonElement.Parse("{}"))
        let clock = ManualTimeProvider()
        using let events = SessionEventCore(RegistryKey.Issue("split-refusal"), RecursiveReadWriteLock.CreateSessionLock(clock),
            clock, () -> true)
        using let cancellation = SessionTurnCancellation()
        using let run = cancellation.BeginRun()
        let work = TurnRunWork(ScriptedModelClient.Config(), client, ContinuationState())
        Assert.IsType[RunResult.Completed](await TurnLoopDriver(events, cancellation, clock).RunAsync(work, run))
        Assert.Single(handler.Requests)
        let published = events.Read(nil, 100).Where(item -> item.Type == "assistant.message").ToArray()
        Assert.Equal(2, published.Length)
        let last = published[1].Snapshot().Data
        Assert.Equal("stop", last.GetProperty("finishReason").GetString())
        Assert.Equal("Refused", last.GetProperty("content").GetString())
        let projected = Assert.Single(events.ReadConversation().ChatMessages.Where(message ->
            CompletionPostProcessing.VisibleText(message.Content) != ""))
        Assert.Equal("Refused", CompletionPostProcessing.VisibleText(projected.Content))
    }

    @Theory
    @InlineData(false, "content_filter", "Filtered text", nil)
    @InlineData(true, "content_filter", "", nil)
    @InlineData(false, "stop", "", "Refused")
    @InlineData(true, "length", "Visible refusal", "Refused")
    public async func BufferedRefusalDiscardsSiblingCallsBeforeHandoff(refusalFirst bool, finish string,
                                                                      text string, refusal string?) Task {
        let ready = ToolCall("ready", FunctionInput("read", "{}"))
        let broken = ToolCall("broken", FunctionInput("read", "{\"path\":}"))
        let failure = CanonicalMessage(MessageRole.Tool, TextContent("Invalid arguments"), ToolCallId: broken.Id)
        let envelope = ReasoningEnvelope(ReasoningFamily.AnthropicMessages,
            []JsonElement{JsonElement.Parse("{\"type\":\"thinking\"}")}, []JsonElement{})
        let filtered = CompletionChoice(5, CanonicalMessage(MessageRole.Assistant, TextContent(text),
            ToolCalls: []ToolCall{broken}, ReasoningText: "hidden", ReasoningBlocks: envelope, Refusal: refusal), finish)
        let callable = CompletionChoice(3, CanonicalMessage(MessageRole.Assistant, TextContent("Sibling"),
            ToolCalls: []ToolCall{ready}, ReasoningBlocks: envelope), "length")
        let choices = if refusalFirst { []CompletionChoice{filtered, callable} } else { []CompletionChoice{callable, filtered} }
        let usage = ProviderReportedUsage(InputTokens: 17L, OutputTokens: 9L)
        let buffered = AnthropicStreamResult(JsonElement.Parse("{\"replay\":true}"),
            CanonicalCompletion("id", "fixture", 0L, choices, nil, usage),
            []CheckedToolCall{CheckedToolCall(ToolArgumentStatus.Ready, ready), CheckedToolCall(ToolArgumentStatus.Failed, broken, failure)},
            []ToolCall{ready}, []CanonicalMessage{failure},
            []AnthropicToolMetadata{AnthropicToolMetadata("read", nil, false), AnthropicToolMetadata("read", "{\"path\":}", true)})
        let handler = CaptureHandler()
        using let fetch = FixtureFetch(handler)
        let key = Key("anthropic")
        using let registry = Registry(key, ProviderConfig{Type: ProviderConfigType("anthropic"), ApiKey: "fixture"})
        let client = ProviderModelClient(_ -> Turn(fetch, registry, key, fixtureAgent), _ -> JsonElement.Parse("{}"),
            BufferedReader(buffered))
        let clock = ManualTimeProvider()
        using let events = SessionEventCore(RegistryKey.Issue("buffered-refusal"), RecursiveReadWriteLock.CreateSessionLock(clock),
            clock, () -> true)
        using let cancellation = SessionTurnCancellation()
        using let run = cancellation.BeginRun()
        let expected = if text != "" { text } else { refusal ?? InterfaceStrings.Format(StringKeys.S18_057) }
        let work = TurnRunWork(ScriptedModelClient.Config(), client, ContinuationState(),
            FinishAttempt: (_ TurnAttemptContext, result ModelAttemptResult) -> {
                Assert.IsType[AttemptOutcome.ResponseEmitted](result.Outcome)
                let response = result.Response!!
                let choice = Assert.Single(response.Completion.Choices)
                Assert.Equal("content_filter", choice.FinishReason)
                Assert.Equal(expected, Assert.IsType[TextContent](choice.Message.Content).Value)
                Assert.Null(choice.Message.ToolCalls)
                Assert.Null(choice.Message.ReasoningBlocks)
                Assert.Empty(response.RunnableTools)
                Assert.Empty(response.ToolFailures)
                Assert.Same(usage, result.Usage)
                let published = Assert.Single(events.Read(nil, 100).Where(item -> item.Type == "assistant.message")).Snapshot().Data
                Assert.Equal("content_filter", published.GetProperty("finishReason").GetString())
                Assert.Equal(expected, published.GetProperty("content").GetString())
                if refusal != nil { Assert.Equal(refusal, published.GetProperty("refusal").GetString()) }
                for field in []string{"toolRequests", "toolRequestMetadata", "reasoningText", "reasoningBlocks"} {
                    Assert.False(published.TryGetProperty(field, out _))
                }
                return Task.FromResult(result)
            })
        Assert.IsType[RunResult.Completed](await TurnLoopDriver(events, cancellation, clock).RunAsync(work, run))
        Assert.Equal(1, handler.Attempts)
        Assert.DoesNotContain(events.Read(nil, 100), item -> item.Type is "tool.execution_complete" or
            "assistant.turn_retry" or "model.call_failure" or "session.model_change")
    }

    @Theory
    @InlineData("stop", "tool_calls", false, "tool_calls")
    @InlineData("tool_calls", "stop", false, "tool_calls")
    @InlineData("tool_calls", "length", true, "length")
    @InlineData("length", "tool_calls", true, "length")
    @InlineData("stop", "stop", true, "tool_calls")
    @InlineData("stop", "stop", false, "stop")
    public func BufferedFinishPrecedencePreservesCallsAndCountsUsageOnce(first string, second string, hasCall bool,
                                                                          expected string) {
        let call = ToolCall("call", FunctionInput("read", "{}"))
        let calls = if hasCall { []ToolCall{call} } else { []ToolCall{} }
        let choices = []CompletionChoice{
            CompletionChoice(7, CanonicalMessage(MessageRole.Assistant, TextContent("first")), first),
            CompletionChoice(2, CanonicalMessage(MessageRole.Assistant, TextContent("second"), ToolCalls: calls), second)
        }
        let usage = ProviderReportedUsage(InputTokens: 17L, OutputTokens: 9L)
        let normalized = JsonElement.Parse("{\"prompt_tokens\":17,\"completion_tokens\":9,\"total_tokens\":26}")
        let completion = CanonicalCompletion("id", "fixture", 0L, choices, normalized, usage)
        let buffered = AnthropicStreamResult(default(JsonElement), completion,
            if hasCall { []CheckedToolCall{CheckedToolCall(ToolArgumentStatus.Ready, call)} } else { []CheckedToolCall{} },
            calls, []CanonicalMessage{},
            if hasCall { []AnthropicToolMetadata{AnthropicToolMetadata("read", nil, false)} } else { []AnthropicToolMetadata{} })
        let result = ProviderModelClient.CompleteResponse(buffered, ModelContext(), "call")
        let response = result.Response!!
        let choice = Assert.Single(response.Completion.Choices)
        let assistant = Assert.Single(response.AssistantEvents).Data
        Assert.Equal(expected, choice.FinishReason)
        Assert.Equal(expected, assistant.GetProperty("finishReason").GetString())
        Assert.Equal("firstsecond", assistant.GetProperty("content").GetString())
        if hasCall {
            Assert.IsType[AttemptOutcome.ToolCallsReady](result.Outcome)
            Assert.Same(call, Assert.Single(response.RunnableTools))
        } else { Assert.IsType[AttemptOutcome.ResponseEmitted](result.Outcome) }
        Assert.Equal(26, response.Completion.Usage.Value.GetProperty("total_tokens").GetInt32())
        Assert.Same(usage, response.Completion.ProviderReportedUsage)
        Assert.Same(usage, result.Usage)
    }

    @Fact
    public async func BufferedSignedChoicesPersistOriginalChunksForReplay() Task {
        let first = SignedChoice(7, "first", "signed-first", "call-first", "tool_calls")
        let second = SignedChoice(2, "second", "signed-second", "call-second", "length")
        let choices = []CompletionChoice{first, second}
        let calls = []ToolCall{first.Message.ToolCalls!![0], second.Message.ToolCalls!![0]}
        let buffered = AnthropicStreamResult(default(JsonElement),
            CanonicalCompletion("id", "fixture", 0L, choices, nil, ProviderReportedUsage()),
            []CheckedToolCall{CheckedToolCall(ToolArgumentStatus.Ready, calls[0]), CheckedToolCall(ToolArgumentStatus.Ready, calls[1])},
            calls, []CanonicalMessage{},
            []AnthropicToolMetadata{AnthropicToolMetadata("read", "{ }", false), AnthropicToolMetadata("read", "{  }", false)})
        let handler = CaptureHandler()
        using let fetch = FixtureFetch(handler)
        let key = Key("anthropic")
        using let registry = Registry(key, ProviderConfig{Type: ProviderConfigType("anthropic"), ApiKey: "fixture"})
        let client = ProviderModelClient(_ -> Turn(fetch, registry, key, fixtureAgent), _ -> JsonElement.Parse("{}"),
            BufferedReader(buffered))
        let clock = ManualTimeProvider()
        using let events = SessionEventCore(RegistryKey.Issue("buffered-signatures"), RecursiveReadWriteLock.CreateSessionLock(clock),
            clock, () -> true)
        using let cancellation = SessionTurnCancellation()
        using let run = cancellation.BeginRun()
        let work = TurnRunWork(ScriptedModelClient.Config(), client, ContinuationState(),
            FinishAttempt: (_ TurnAttemptContext, result ModelAttemptResult) -> {
                Assert.IsType[AttemptOutcome.ToolCallsReady](result.Outcome)
                let final = result.Response!!
                let merged = Assert.Single(final.Completion.Choices)
                Assert.Equal("firstsecond", Assert.IsType[TextContent](merged.Message.Content).Value)
                Assert.Null(merged.Message.ReasoningBlocks)
                Assert.Equal("length", merged.FinishReason)
                Assert.Equal[ToolCall](calls, final.RunnableTools)
                let published = events.Read(nil, 100).Where(item -> item.Type == "assistant.message").ToArray()
                let history = events.ReadConversation().ChatMessages
                Assert.Equal(2, published.Length)
                Assert.Equal(2, history.Count)
                for i in 0 ... published.Length {
                    let data = published[i].Snapshot().Data
                    let original = choices[i].Message
                    Assert.Equal(i, data.GetProperty("chunkIndex").GetInt32())
                    Assert.Equal(2, data.GetProperty("chunkCount").GetInt32())
                    Assert.Equal(published[0].Snapshot().Data.GetProperty("apiCallId").GetString(),
                        data.GetProperty("apiCallId").GetString())
                    Assert.Equal(Assert.IsType[TextContent](original.Content).Value, data.GetProperty("content").GetString())
                    Assert.Equal(original.ReasoningText, data.GetProperty("reasoningText").GetString())
                    Assert.Equal(calls[i].Id, data.GetProperty("toolRequests")[0].GetProperty("toolCallId").GetString())
                    Assert.Equal(buffered.ToolMetadata[i].RawArguments,
                        data.GetProperty("toolRequestMetadata")[0].GetProperty("rawArguments").GetString())
                    using let bytes = MemoryStream()
                    using let writer = Utf8JsonWriter(bytes)
                    writer.WriteStartObject()
                    Assert.True(AnthropicResponse.TryWriteReplayContent(writer, history[i]))
                    writer.WriteEndObject()
                    writer.Flush()
                    let replay = JsonElement.Parse(bytes.ToArray()).GetProperty("content")
                    let expected = original.ReasoningBlocks!!.OrderedBlocks!!
                    Assert.Equal(expected.Count, replay.GetArrayLength())
                    for j in 0 ... expected.Count {
                        Assert.Equal(expected[j].GetRawText(), replay[j].GetRawText())
                    }
                }
                Assert.False(published[0].Snapshot().Data.TryGetProperty("finishReason", out _))
                Assert.Equal("length", published[1].Snapshot().Data.GetProperty("finishReason").GetString())
                return Task.FromResult(result with { Outcome = AttemptOutcome.ResponseEmitted(nil) })
            })
        Assert.IsType[RunResult.Completed](await TurnLoopDriver(events, cancellation, clock).RunAsync(work, run))
        Assert.Equal(1, handler.Attempts)
    }

    private func SignedChoice(index int32, text string, signature string, id string, finish string) CompletionChoice {
        let thinking = JsonElement.Parse("{\"type\":\"thinking\",\"thinking\":\"$text thought\",\"signature\":\"$signature\"}")
        let visible = JsonElement.Parse("{\"type\":\"text\",\"text\":\"$text\"}")
        let tool = JsonElement.Parse("{\"type\":\"tool_use\",\"id\":\"$id\",\"name\":\"read\",\"input\":{}}")
        let envelope = ReasoningEnvelope(ReasoningFamily.AnthropicMessages, []JsonElement{thinking},
            []JsonElement{thinking, visible, tool})
        return CompletionChoice(index, CanonicalMessage(MessageRole.Assistant, TextContent(text),
            ToolCalls: []ToolCall{ToolCall(id, FunctionInput("read", "{}"))}, ReasoningText: "$text thought",
            ReasoningBlocks: envelope), finish)
    }

    @Fact
    public func BufferedMultipartChoicePublishesVisibleTextInOrder() {
        let multipart = PartsContent([]ContentPart{TextPart("two"), ImagePart("https://example.com/image.png", nil), TextPart("three")})
        let choices = []CompletionChoice{
            CompletionChoice(5, CanonicalMessage(MessageRole.Assistant, TextContent("one")), "stop"),
            CompletionChoice(3, CanonicalMessage(MessageRole.Assistant, multipart), "stop"),
            CompletionChoice(1, CanonicalMessage(MessageRole.Assistant, TextContent("four")), "stop")
        }
        let buffered = AnthropicStreamResult(default(JsonElement),
            CanonicalCompletion("id", "fixture", 0L, choices, nil, ProviderReportedUsage()),
            []CheckedToolCall{}, []ToolCall{}, []CanonicalMessage{}, []AnthropicToolMetadata{})
        let result = ProviderModelClient.CompleteResponse(buffered, ModelContext(), "call")
        Assert.Equal("onetwothreefour",
            Assert.Single(result.Response!!.AssistantEvents).Data.GetProperty("content").GetString())
    }

    @Fact
    public async func BufferedSignedChunksRedactSplitSecretsBeforePublication() Task {
        let secretLeft = "example-split-head-"
        let secretRight = "example-split-tail"
        let first = SignedChoice(7, "before $secretLeft", "sig-one", "call-first", "tool_calls")
        let second = SignedChoice(2, "$secretRight after", "sig-two", "call-second", "tool_calls")
        let choices = []CompletionChoice{
            first with { Message = first.Message with { ReasoningText = secretLeft } },
            second with { Message = second.Message with { ReasoningText = secretRight } }
        }
        let calls = []ToolCall{first.Message.ToolCalls!![0], second.Message.ToolCalls!![0]}
        let buffered = AnthropicStreamResult(default(JsonElement),
            CanonicalCompletion("id", "fixture", 0L, choices, nil, ProviderReportedUsage()),
            []CheckedToolCall{CheckedToolCall(ToolArgumentStatus.Ready, calls[0]), CheckedToolCall(ToolArgumentStatus.Ready, calls[1])},
            calls, []CanonicalMessage{}, []AnthropicToolMetadata{AnthropicToolMetadata("read", nil, false),
                AnthropicToolMetadata("read", nil, false)})
        using let fetch = FixtureFetch(CaptureHandler())
        let key = Key("anthropic")
        using let registry = Registry(key, ProviderConfig{Type: ProviderConfigType("anthropic"), ApiKey: "fixture"})
        let client = ProviderModelClient(_ -> Turn(fetch, registry, key, fixtureAgent), _ -> JsonElement.Parse("{}"),
            BufferedReader(buffered))
        let clock = ManualTimeProvider()
        let filter = RedactionFilter(clock)
        using let registration = filter.Register(secretLeft + secretRight)
        using let events = SessionEventCore(RegistryKey.Issue("buffered-redaction"), RecursiveReadWriteLock.CreateSessionLock(clock),
            clock, () -> true, redaction: filter)
        using let cancellation = SessionTurnCancellation()
        using let run = cancellation.BeginRun()
        let work = TurnRunWork(ScriptedModelClient.Config(), client, ContinuationState(),
            FinishAttempt: (_ TurnAttemptContext, result ModelAttemptResult) ->
                Task.FromResult(result with { Outcome = AttemptOutcome.ResponseEmitted(nil) }))
        Assert.IsType[RunResult.Completed](await TurnLoopDriver(events, cancellation, clock).RunAsync(work, run))
        let published = events.Read(nil, 100).Where(item -> item.Type == "assistant.message").Select(item -> item.Snapshot().Data).ToArray()
        Assert.Equal(2, published.Length)
        Assert.Equal("before ****** after", string.Concat(published.Select(data -> data.GetProperty("content").GetString())))
        Assert.Equal("******", string.Concat(published.Select(data -> ProjectionField.Text(data, "reasoningText"))))
        for data in published {
            Assert.DoesNotContain(secretLeft, data.GetRawText())
            Assert.DoesNotContain(secretRight, data.GetRawText())
            Assert.False(data.TryGetProperty("reasoningBlocks", out _))
            Assert.Single(data.GetProperty("toolRequests").EnumerateArray())
        }
        Assert.All(events.ReadConversation().ChatMessages, message -> Assert.Null(message.ReasoningBlocks))
    }

    private sealed class BufferedReader(buffered AnthropicStreamResult) : IProviderStreamReader {
        public func ReadAsync(attempt ProviderAttemptMetadata, response ProviderHttpResponse, context TurnAttemptContext,
                              onChunk Func[StreamingChunk, ValueTask], httpToken CancellationToken) Task[ModelAttemptResult] ->
            Task.FromResult(ProviderModelClient.CompleteResponse(buffered, context, attempt.CallId))
    }

    @Theory
    @InlineData("\"id\":\"\",", true)
    @InlineData("", false)
    public async func FinalizedMissingToolIdFailsBeforeAppendOrDispatch(idField string, closeBlock bool) Task {
        let body = "event: message_start\ndata: {\"message\":{\"id\":\"m\",\"model\":\"claude-test\"}}\n\n" +
            "event: content_block_start\ndata: {\"index\":0,\"content_block\":{\"type\":\"tool_use\",\"id\":\"valid\",\"name\":\"read\",\"input\":{}}}\n\n" +
            "event: content_block_stop\ndata: {\"index\":0}\n\n" +
            "event: content_block_start\ndata: {\"index\":1,\"content_block\":{\"type\":\"tool_use\"," +
                idField + "\"name\":\"write\",\"input\":{}}}\n\n" +
            (if closeBlock { "event: content_block_stop\ndata: {\"index\":1}\n\n" } else { "" }) +
            "event: message_delta\ndata: {\"delta\":{\"stop_reason\":\"tool_use\"}}\n\n" +
            "event: message_stop\ndata: {}\n\n"
        let handler = CaptureHandler(responseContent: () -> StringContent(body, Encoding.UTF8, "text/event-stream"))
        using let fetch = FixtureFetch(handler)
        let key = Key("anthropic")
        using let registry = Registry(key, ProviderConfig{Type: ProviderConfigType("anthropic"), ApiKey: "fixture"})
        let model = ProviderModelClient(_ -> Turn(fetch, registry, key, fixtureAgent), _ -> JsonElement.Parse("{}"))
        let clock = ManualTimeProvider()
        using let events = SessionEventCore(RegistryKey.Issue("tool-ids"), RecursiveReadWriteLock.CreateSessionLock(clock), clock, () -> true)
        using let delivery = events.SubscribeBroadcast()
        using let cancellation = SessionTurnCancellation()
        using let run = cancellation.BeginRun()
        let work = TurnRunWork(ScriptedModelClient.Config(), model, ContinuationState())
        let result = Assert.IsType[RunResult.Failed](await TurnLoopDriver(events, cancellation, clock).RunAsync(work, run))
        let failure = Assert.IsType[AttemptOutcome.NonRetryableError](result.Failure.LastAttempt)
        Assert.Equal("missing_tool_call_id", failure.ResultClass)
        Assert.Equal("The model returned a tool call without an id.", result.Message)
        Assert.Equal(InterfaceStrings.Format(StringKeys.S05_034), result.Message)
        Assert.Equal(1, handler.Attempts)
        Assert.Empty(events.ReadConversation().ChatMessages)
        let reported = List[string]()
        while delivery.TryRead(out let record) { reported.Add(record.Type) }
        Assert.Equal[string]([]string{"session.run_started", "assistant.turn_start", "assistant.usage",
            "model.call_failure", "assistant.turn_end", "session.error", "session.run_ended"}, reported)
    }

    @Theory
    @InlineData(429, SocketError.ConnectionReset, false, "rate_limit")
    @InlineData(429, SocketError.TimedOut, false, "rate_limit")
    @InlineData(429, SocketError.ConnectionReset, true, "user_abort")
    @InlineData(200, SocketError.ConnectionReset, false, "connection")
    @InlineData(200, SocketError.TimedOut, false, "connection_timeout")
    public async func BodyReadFailurePreservesStatusOrSocketKind(status int32, socket SocketError,
                                                               cancelled bool, category string) Task {
        let failure Exception = if cancelled { OperationCanceledException() }
            else { IOException("private fixture text", SocketException(int32(socket))) }
        using let fetch = FixtureFetch(CaptureHandler(status: HttpStatusCode(status),
            responseContent: () -> StreamContent(InterruptedBody(failure)), responseRequestId: "provider-id"))
        let key = Key("openai")
        using let registry = Registry(key, ProviderConfig{})
        let client = ProviderModelClient(_ -> Turn(fetch, registry, key, fixtureAgent), _ -> JsonElement.Parse("{}"), BodyReader())
        let result = await client.AttemptAsync(ModelContext(), _ -> ValueTask.CompletedTask, CancellationToken.None)
        Assert.Equal(category, result.Outcome.ResultClass)
        if cancelled {
            Assert.Equal(InterfaceStrings.Format(StringKeys.S05_006), Assert.IsType[AttemptOutcome.UserAbort](result.Outcome).ErrorText)
        } else if status == 429 {
            let error = Assert.IsType[AttemptOutcome.ApiError](result.Outcome)
            Assert.Equal("Provider error: 429 status code (no body)", error.Message)
            Assert.Equal("provider-id", error.LastRequestId)
        } else {
            let error = Assert.IsType[AttemptOutcome.NonApiRetry](result.Outcome)
            let expected = if socket == SocketError.TimedOut { "Request to https://api.openai.com/v1 timed out." }
                else { "Provider error: Provider HTTP body read failed. [ECONNRESET]" }
            Assert.Equal(expected, error.LastErrorMessage)
        }
    }

    private sealed class BodyReader : IProviderStreamReader {
        public async func ReadAsync(attempt ProviderAttemptMetadata, response ProviderHttpResponse, context TurnAttemptContext,
                                   onChunk Func[StreamingChunk, ValueTask], httpToken CancellationToken) Task[ModelAttemptResult] {
            let _ = await response.ReadErrorBodyAsync(httpToken)
            throw InvalidOperationException("The fixture body should fail.")
        }
    }

    private sealed class InterruptedBody(failure Exception) : MemoryStream([]uint8{123}, false) {
        public override func ReadAsync(buffer Memory[uint8], cancellationToken CancellationToken) ValueTask[int32] ->
            if Position == 0 { base.ReadAsync(buffer, cancellationToken) }
            else { ValueTask[int32](Task.FromException[int32](failure)) }
    }

    private sealed class FailingReader : IProviderStreamReader {
        internal var Entered bool
        public func ReadAsync(attempt ProviderAttemptMetadata, response ProviderHttpResponse, context TurnAttemptContext,
                              onChunk Func[StreamingChunk, ValueTask], httpToken CancellationToken) Task[ModelAttemptResult] {
            Entered = true
            return Task.FromException[ModelAttemptResult](IOException("Fixture body failure."))
        }
    }

    private sealed class FixtureStreamReader(outcome Func[ProviderAttemptMetadata, AttemptOutcome]? = nil) : IProviderStreamReader {
        public func ReadAsync(attempt ProviderAttemptMetadata, response ProviderHttpResponse, context TurnAttemptContext,
                              onChunk Func[StreamingChunk, ValueTask], httpToken CancellationToken) Task[ModelAttemptResult] ->
            Task.FromResult(ModelAttemptResult(outcome?.Invoke(attempt) ?? AttemptOutcome.ResponseEmitted(nil), context.Continuation))
    }

    private sealed class TrackingBody : MemoryStream {
        internal var Closed bool
        protected override func Dispose(disposing bool) {
            Closed = true
            base.Dispose(disposing)
        }
    }

    private func Key(type string) ProviderKey ->
        ProviderKey("fixture", if type == "openai" { ProviderKind.OpenAi } else { ProviderKind.Anthropic })

    private func Registry(key ProviderKey, config ProviderConfig, warn Action[string]? = nil,
                          flags SessionFeatureFlags? = nil) ProviderRegistry {
        config.BaseUrl ??= if key.Kind == ProviderKind.OpenAi { "https://api.openai.com/v1" } else { "https://api.anthropic.com" }
        return ProviderRegistry([]ProviderInstance{ProviderInstance(key.Id,
            ProviderConfiguration.Validate(config, RedactionFilter(TimeProvider.System), warn ?? ((_ string) -> {}), flags: flags))})
    }

    private func Turn(fetch EngineFetch, registry ProviderRegistry, key ProviderKey, agent ProviderUserAgent,
                      model string = "fixture") ProviderTurn ->
        fetch.CreateProviderTurn(registry, key, "fixture/" + model, model, model, 42.0, _ -> RecordingConverter(), userAgent: agent)

    // Exercise preparation for the gated Responses routes without enabling their dispatchers.
    private func ResponsesTurn(fetch EngineFetch, registry ProviderRegistry, key ProviderKey,
                               converter RecordingConverter, client string) ProviderTurn {
        let provider = registry.Resolve(key)
        let config = provider.Configuration
        let model = config.PlanModel(key.Id, "fixture/gpt-6.1-sol", "gpt-6.1-sol", "gpt-6.1-sol")
        let policy = config.ResolvePolicy(model.BehaviorId, nil)
        let transport = if client == ClientKind.WebSocketResponses { "websockets" } else { "http" }
        let route = ProviderPlanning.Route(ProviderBinding("openai", key.Kind, "responses", transport), policy.Capabilities)
        Assert.Equal(client, route.ClientKind)
        return ProviderTurn(route, model, 42.0, converter, fetch.CreateProviderClient(), provider,
            DispatchEndpoint(HttpMethod.Post, ProviderEndpoint.Responses), fixtureAgent, policy,
            ModelTokenEstimator(registry.TokenCounts, key, model.WireModel, ModelTokenPolicy.Resolve(model.BehaviorId, config.Type)),
            replay: false, historyOptions: config.HistoryOptions(client, model, policy, registry.FindProviderType),
            anthropicBudget: nil, rejectedThinkingBindings: registry.RejectedThinkingBindings)
    }

    private func FixtureFetch(handler CaptureHandler) EngineFetch ->
        EngineFetch(LaunchConfiguration(), TimeProvider.System, _ -> nil, _ -> {},
            buildClient: _ -> HttpMessageInvoker(handler))

    private sealed class RecordingConverter(convert Func[JsonElement, JsonElement]? = nil) : IProviderConverter {
        public prop SystemMessages SystemMessageKind -> SystemMessageKind.Unspecified
        internal let RequestOptions List[ProviderWireOptions] = List[ProviderWireOptions]()
        internal var LastRequest JsonElement

        public func ToWireRequest(canonicalRequest JsonElement, options ProviderWireOptions) JsonElement {
            RequestOptions.Add(options)
            LastRequest = canonicalRequest
            return convert?.Invoke(canonicalRequest) ?? canonicalRequest
        }

        public func FromWireResponse(wireResponse JsonElement) CanonicalCompletion -> throw NotSupportedException()
    }

    private data class Captured(Method HttpMethod, Url Uri, Headers Dictionary[string, string], BodyBytes []uint8) {
        internal prop Body string -> Encoding.UTF8.GetString(BodyBytes)
    }

    private sealed class CaptureHandler(beforeResponse Action? = nil, status HttpStatusCode = HttpStatusCode.OK,
                                        responseContent Func[HttpContent]? = nil, responseRequestId string? = nil,
                                        script Func[int32, HttpResponseMessage]? = nil,
                                        echoRequest Func[Uri, HttpResponseMessage]? = nil,
                                        waitForResponse Func[Task]? = nil, failSend Func[int32, string]? = nil) : HttpMessageHandler {
        internal let Requests List[Captured] = List[Captured]()
        private var attempts int32
        internal prop Attempts int32 -> Volatile.Read(in attempts)

        protected override async func SendAsync(message HttpRequestMessage, token CancellationToken) Task[HttpResponseMessage] {
            let attempt = Interlocked.Increment(ref attempts)
            let headers = Dictionary[string, string](StringComparer.Ordinal)
            for field in message.Headers.NonValidated { headers.Add(field.Key.ToLowerInvariant(), field.Value.ToString()) }
            let content = message.Content!!
            for field in content.Headers.NonValidated { headers.Add(field.Key.ToLowerInvariant(), field.Value.ToString()) }
            let failure = failSend?.Invoke(attempt)
            if failure == "upload" {
                using let destination = UploadTimeoutStream()
                try { await content.CopyToAsync(destination, token) }
                finally { Requests.Add(Captured(message.Method, message.RequestUri!!, headers, destination.ToArray())) }
            }
            let body = await content.ReadAsByteArrayAsync(token)
            Requests.Add(Captured(message.Method, message.RequestUri!!, headers, body))
            if failure == "headers" { throw TimeoutException("header deadline") }
            beforeResponse?.Invoke()
            if let wait = waitForResponse { await wait() }
            if let echo = echoRequest { return echo(message.RequestUri!!) }
            if let send = script { return send(attempt) }
            let response = HttpResponseMessage(status)
            if responseRequestId != nil { response.Headers.Add("x-request-id", responseRequestId) }
            response.Content = responseContent?.Invoke() ?? StringContent("{}")
            return response
        }

        private sealed class UploadTimeoutStream : MemoryStream {
            public override func WriteAsync(buffer ReadOnlyMemory[uint8], token CancellationToken) ValueTask {
                base.Write(buffer.Span)
                return ValueTask(Task.FromException(TimeoutException("outbound write")))
            }
        }
    }
}
