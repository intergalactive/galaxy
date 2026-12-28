package Galaxy.Base.Tests.Protocol

import Galaxy.Base.Configuration
import Galaxy.Base.Protocol
import Galaxy.Base.Redaction
import Galaxy.Base.Strings
import Galaxy.Conformance.Patterns
import Galaxy.Runtime
import Galaxy.Runtime.Core
import Galaxy.Runtime.Core.Events
import Galaxy.Runtime.Replay
import Galaxy.Testing.Common
import System
import System.Collections.Generic
import System.Collections.Concurrent
import System.IO
import System.IO.Pipelines
import System.Linq
import System.Text
import System.Text.Json
import System.Threading
import System.Threading.Channels
import System.Threading.Tasks
import Xunit
import Xunit.Sdk

public class SendRpcTests {
    private let directory string = Path.Combine(RepoPaths.FindRepoRoot(), "test", "Galaxy.Base.Tests", "Goldens")

    @Fact
    public async func StreamedSendMatchesCanonicalAndRequestGoldens() Task {
        await using let fixture = Fixture(Path.Combine(AppContext.BaseDirectory, "one-turn-anthropic.galaxy-replay.yaml"))
        let session = await fixture.ConnectAsync()
        let core = session.Route!!.Events
        let (snapshot, feed) = core.SubscribeForGoldenTest()
        using let subscription = feed
        var id string? = nil
        let actual = await EventOrderGolden.CaptureAsync[RecordedSessionEvent](snapshot, feed.Reader, () ->
            fixture.Capture.Requests.RunAsync(Path.Combine(directory, "streamed-send.requests.golden.json"), async () -> {
                let reply = await fixture.SendAsync("session.send",
                    "{\"sessionId\":\"fixture\",\"prompt\":\"Where should I run the example?\",\"wait\":true}")
                Assert.True(reply.TryGetProperty("result", out let result), reply.GetRawText())
                id = result.GetProperty("messageId").GetString()
            }), record -> JsonElement.Parse("{\"type\":\"" + record.Type + "\"}"))
        let user = Assert.Single(core.Read(nil, 100), record -> record.Type == "user.message")
        Assert.Equal(id, user.Snapshot().Data.GetProperty("messageId").GetString())
        let streamed = HashSet[string](StringComparer.Ordinal)
        let timeline = actual.Where(item -> {
            let type = item.GetProperty("type").GetString()!!
            // Expanded paths can change the number of replay chunks across platforms.
            return InCanonicalSequence(type) &&
                (!(type is "assistant.message_delta" or "assistant.streaming_delta") || streamed.Add(type))
        }).ToArray()
        let path = Path.Combine(directory, "streamed-send.events.golden.json")
        if EventOrderGolden.UpdateRequested() { EventOrderGolden.UpdateFile(path, timeline) }
        EventOrderGolden.MatchesFile(path, timeline)
        Assert.Equal(0, fixture.Outbound)
    }

    @Fact
    public async func SendAndWaitReturnsTheRootReplyAndCorrelatedTerminal() Task {
        await using let fixture = Fixture(Path.Combine(AppContext.BaseDirectory, "one-turn-anthropic.galaxy-replay.yaml"))
        let session = await fixture.ConnectAsync()
        let core = session.Route!!.Events
        let (_, feed) = core.SubscribeForGoldenTest()
        using let subscription = feed
        let reply = await fixture.SendAsync("session.sendAndWait",
            "{\"sessionId\":\"fixture\",\"prompt\":\"Where should I run the example?\",\"wait\":true}")
        let result = reply.GetProperty("result")
        Assert.False(result.GetProperty("aborted").GetBoolean())
        let response = result.GetProperty("response")
        Assert.Equal("assistant.message", response.GetProperty("type").GetString())
        Assert.False(response.TryGetProperty("agentId", out _))
        let assistant = Assert.Single(core.Read(nil, 100), event -> event.Type == "assistant.message").Snapshot()
        Assert.Equal(assistant.Id, response.GetProperty("id").GetString())
        Assert.Equal(result.GetProperty("messageId").GetString(), assistant.Data.GetProperty("originatingMessageId").GetString())
        let idle = await ReadEventAsync(feed.Reader, "session.idle")
        Assert.Equal(idle.Id, result.GetProperty("completionEventId").GetString())
    }

    @Fact
    public async func SendAndWaitFailureCarriesItsErrorEventIdAndInvalidSendPublishesNothing() Task {
        await using let fixture = Fixture(Path.Combine(AppContext.BaseDirectory, "one-turn-anthropic.galaxy-replay.yaml"))
        let session = await fixture.ConnectAsync()
        let core = session.Route!!.Events
        let (_, feed) = core.SubscribeForGoldenTest()
        using let subscription = feed
        let rejected = await fixture.SendAsync("session.send", "{\"sessionId\":\"fixture\",\"prompt\":\"invalid\"," +
            "\"mode\":\"immediate\",\"responseFormat\":{\"type\":\"json_schema\",\"jsonSchema\":{}}}")
        Assert.Equal(-32602, rejected.GetProperty("error").GetProperty("code").GetInt32())
        Assert.False(feed.Reader.TryRead(out _))
        Assert.Empty(fixture.Capture.Calls)
        let failed = await fixture.SendAsync("session.sendAndWait", "{\"sessionId\":\"fixture\",\"prompt\":\"unrecorded\"}")
        let rpcError = failed.GetProperty("error")
        Assert.Equal(InterfaceStrings.Format(StringKeys.S16_001), rpcError.GetProperty("message").GetString())
        let error = await ReadEventAsync(feed.Reader, "session.error")
        let user = Assert.Single(core.Read(nil, 100), event -> event.Type == "user.message")
        Assert.Equal(user.Snapshot().Data.GetProperty("messageId").GetString(),
            error.Snapshot().Data.GetProperty("originatingMessageId").GetString())
        Assert.Equal(error.Id, rpcError.GetProperty("data").GetProperty("completionEventId").GetString())
        Assert.Equal(0, fixture.Outbound)
    }

    @Fact
    public async func QueuedEmptyBatchRunsOnceWithItsOwnEffortAndNoUserEvent() Task {
        let entered = TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously)
        let release = TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously)
        await using let fixture = Fixture(Path.Combine(RepoPaths.FindRepoRoot(), "recordings", "p03",
            "send-batch-anthropic.galaxy-replay.yaml"), call -> {
            if call != 1 { return }
            entered.SetResult()
            release.Task.WaitAsync(TestWatchdog.Timeout).GetAwaiter().GetResult()
        })
        let session = await fixture.ConnectAsync(experimental: true)
        let core = session.Route!!.Events
        let (_, feed) = core.SubscribeForGoldenTest()
        using let subscription = feed
        try {
            let admitted = await fixture.SendAsync("session.sendMessages", "{\"sessionId\":\"fixture\",\"messages\":[" +
                "{\"prompt\":\"first\"},{\"prompt\":\"second\"},{\"prompt\":\"third\"}]}")
            let ids = admitted.GetProperty("result").GetProperty("messageIds").EnumerateArray().Select(id -> id.GetString()).ToArray()
            await entered.Task.WaitAsync(TestWatchdog.Timeout)
            let empty = await fixture.SendAsync("session.sendMessages",
                "{\"sessionId\":\"fixture\",\"messages\":[],\"reasoningEffort\":\"low\",\"mode\":null}")
            Assert.Empty(empty.GetProperty("result").GetProperty("messageIds").EnumerateArray())
            Assert.Single(fixture.Capture.Calls)
            release.SetResult()
            let _ = await ReadEventAsync(feed.Reader, "session.idle")
            let records = core.Read(nil, 100)
            Assert.Equal[string?](ids, records.Where(item -> item.Type == "user.message")
                .Select(item -> item.Snapshot().Data.GetProperty("messageId").GetString()))
            let starts = records.Where(item -> item.Type == "session.run_started").ToArray()
            Assert.Equal(2, starts.Length)
            Assert.Equal(ids[2], starts[0].Snapshot().Data.GetProperty("originatingMessageId").GetString())
            Assert.Equal("continuation", starts[1].Snapshot().Data.GetProperty("kind").GetString())
            let later = await fixture.SendAsync("session.send",
                "{\"sessionId\":\"fixture\",\"prompt\":\"later\",\"wait\":true}")
            Assert.True(later.TryGetProperty("result", out _), later.GetRawText())
            let calls = fixture.Capture.Calls.ToArray()
            Assert.Equal(3, calls.Length)
            let path = Path.Combine(directory, "send-batch.requests.golden.json")
            let expected = JsonElement.Parse(File.ReadAllBytes(path))
            Assert.NotEqual("low", WireEffort(calls[0]))
            Assert.Equal(expected[1].GetProperty("reasoning_effort").GetString(), WireEffort(calls[1]))
            Assert.NotEqual("low", WireEffort(calls[2]))
            fixture.Capture.Requests.Matches(path, expected)
            Assert.Equal(0, fixture.Outbound)
        } finally { let _ = release.TrySetResult() }
    }

    @Fact
    public func HarnessReportsAPlantedUserTextDiff() {
        let harness = RequestGoldenHarness()
        harness.Record(JsonElement.Parse("{\"messages\":[{\"role\":\"user\",\"content\":\"planted\"}]}"))
        let error = Assert.Throws[XunitException](() -> harness.Matches("planted",
            JsonElement.Parse("[{\"messages\":[{\"role\":\"user\",\"content\":\"expected\"}]}]")))
        Assert.Contains(".messages[0].content", error.Message)
        Assert.Contains("expected", error.Message)
        Assert.Contains("planted", error.Message)
    }

    private func InCanonicalSequence(type string) bool ->
        type is "pending_messages.modified" or "user.message" or "system.message" or "assistant.turn_start" or
            "assistant.message_start" or "assistant.streaming_delta" or "assistant.message_delta" or "assistant.usage" or
            "assistant.message" or "assistant.turn_end" or "assistant.idle" or "session.idle"

    private func WireEffort(call ModelReplayRequest) string? {
        let body = JsonElement.Parse(call.WireRequest.Body.Span)
        return if body.TryGetProperty("output_config", out let output) && output.TryGetProperty("effort", out let value) {
            value.GetString()
        } else { nil }
    }

    private async func ReadEventAsync(feed ChannelReader[RecordedSessionEvent], type string) Task[RecordedSessionEvent] {
        using let watchdog = CancellationTokenSource(TestWatchdog.Timeout)
        while true {
            let item = await feed.ReadAsync(watchdog.Token)
            if item.Type == type { return item }
        }
    }

    private sealed class ReplayCapture(beforeReply Action[int32]?) : IModelReplayFactory {
        public prop FeatureId string -> "replay"
        internal let Requests RequestGoldenHarness = RequestGoldenHarness()
        internal let Calls ConcurrentQueue[ModelReplayRequest] = ConcurrentQueue[ModelReplayRequest]()
        private var callCount int32

        public func Create(launch LaunchConfiguration, redaction RedactionFilter) Func[ModelReplayRequest, ModelReplayReply?]? {
            let replay = ReplayTransportFactory().Create(launch, redaction)!!
            return request -> {
                Requests.Record(request.CanonicalBody, ReplayNormalizationOptions(request.WorkingDirectory,
                    request.SessionDirectory, windowsPathFlavor: request.WindowsPathFlavor))
                Calls.Enqueue(request)
                let index = Interlocked.Increment(ref callCount)
                beforeReply?.Invoke(index)
                return replay(request)
            }
        }
    }

    private sealed class Fixture : IAsyncDisposable {
        private let data TestTempDirectory = TestTempDirectory()
        private let engine EngineScope
        private let connection ConnectionScope
        private let frames Channel[JsonElement] = Channel.CreateUnbounded[JsonElement]()
        private let output OutboundFrameWriter
        private var requestId int32
        private var outbound int32
        internal let Capture ReplayCapture
        internal prop Outbound int32 -> Volatile.Read(in outbound)

        internal init(recording string, beforeReply Action[int32]? = nil) {
            let (launch, error, _) = LaunchArguments.Parse([]string{"--data-dir", WrapperArgumentTests.PrivateDataDirectory(data),
                "--replay", recording, "--offline"})
            Assert.Null(error)
            Capture = ReplayCapture(beforeReply)
            let process = ProcessScope(FeatureRegistrationCatalog.CreateRegistry())
            engine = process.OpenEngineForReplayTest(launch!!, Capture, (_ FetchClientKey) -> {
                let _ = Interlocked.Increment(ref outbound)
                throw InvalidOperationException("Unexpected outbound HTTP client.")
            })
            connection = engine.OpenConnection()
            output = connection.StartWriter(NdjsonCodec(Pipe().Reader), InProcessFrameSink(frame -> {
                let message = JsonElement.Parse(frame.Span)
                if message.TryGetProperty("id", out _) { let _ = frames.Writer.TryWrite(message) }
            }), error -> frames.Writer.TryComplete(error))
        }

        internal async func ConnectAsync(experimental bool = false) Task[SessionScope] {
            let connected = await SendAsync("connect", if experimental { "{\"experimental\":true}" } else { "{}" })
            Assert.Contains(connected.GetProperty("result").GetProperty("features").EnumerateArray(),
                item -> item.ValueEquals("sendAndWait"))
            let created = await SendAsync("session.create", "{\"sessionId\":\"fixture\",\"availableTools\":[],\"streaming\":true," +
                "\"model\":\"claude-sonnet-4.6\",\"provider\":{\"type\":\"anthropic\",\"baseUrl\":\"https://provider.invalid\"," +
                "\"apiKey\":\"test-only\"}}")
            Assert.True(created.TryGetProperty("result", out _), created.GetRawText())
            return engine.FindSession("fixture")!!
        }

        internal async func SendAsync(method string, args string) Task[JsonElement] {
            requestId++
            let request = Assert.IsType[Request](JsonRpcClassifier.Classify(Encoding.UTF8.GetBytes(
                "{\"jsonrpc\":\"2.0\",\"id\":" + requestId.ToString() + ",\"method\":\"" + method + "\",\"params\":" + args + "}")))
            let dispatch = engine.Requests.Start(connection, request, output)
            await dispatch.Completion.WaitAsync(TestWatchdog.Timeout)
            return await frames.Reader.ReadAsync().AsTask().WaitAsync(TestWatchdog.Timeout)
        }

        public async func DisposeAsync() ValueTask {
            connection.Dispose()
            await engine.DisposeAsync()
            data.Dispose()
        }
    }
}
