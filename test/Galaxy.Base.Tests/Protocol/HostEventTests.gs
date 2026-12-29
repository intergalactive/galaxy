package Galaxy.Base.Tests.Protocol

import Galaxy.Base.Concurrency
import Galaxy.Base.Configuration
import Galaxy.Base.Protocol
import Galaxy.Base.Time
import Galaxy.Base.Tests.Concurrency
import Galaxy.Contracts
import Galaxy.Runtime
import Galaxy.Runtime.Core
import System
import System.Buffers
import System.Diagnostics
import System.Diagnostics.CodeAnalysis
import System.IO
import System.IO.Pipelines
import System.Runtime.CompilerServices
import System.Text
import System.Text.Json
import System.Threading
import System.Threading.Channels
import System.Threading.Tasks
import Xunit

public class HostEventTests {
    private let watchdog TimeSpan = TimeSpan.FromSeconds(15)

    @Fact
    public async func EngineRegistersHostEventsOnlyWhenTheEffectiveContractDeclaresThem() Task {
        let process = NewProcess()
        await using let engine = process.OpenEngine(Launch())
        let route = Assert.IsType[NativeContractRoute](engine.Router.FindOutbound("host.event"))
        Assert.True(route.EngineHandled)
        Assert.Contains("host", engine.Features)

        let other = NativeContractRoute("session.event", "clientSession", "session.event", true, nil,
            ContractAccess(false, false, false), "stable", "core", "public", true)
        await using let alternate = process.OpenEngine(Launch(), contract: []NativeContractRoute{other}, captureHostLogs: true)
        Assert.Null(alternate.Router.FindOutbound("host.event"))
        Assert.NotNull(alternate.Router.FindOutbound(other.WireName))
        Assert.DoesNotContain("host", alternate.Features)

        using let origin = alternate.HostEvents.EnterOrigin()
        using let connection = alternate.OpenConnection()
        let frames = Channel.CreateUnbounded[ReadOnlyMemory[uint8]]()
        let writer = connection.StartWriter(IdentityEncoder(), InProcessFrameSink(frame -> {
            let _ = frames.Writer.TryWrite(frame)
        }), UnexpectedFatal)
        using let session = alternate.OpenSession(CancellationToken.None, suppressStart: true)
        using let attachment = connection.AttachSession(session)
        using let host = session.HostEvents.Register(false)
        let payload = JsonElement.Parse("1")
        Assert.False(process.HostEvents.TryPublish(HostEvent("file_watch", payload)))
        Assert.False(process.HostEvents.TryPublish(HostEvent("file_watch", payload, nil, connection)))
        Assert.False(session.TryPublishHostEvent("task_transition", payload))
        Assert.False(session.HostEvents.TryEnqueue(HostEvent("task_transition", payload, session)))
        Assert.False(process.HostEvents.TryPublish(HostEvent("log", payload, nil, connection)))
        Assert.False(session.TryPublishHostEvent("log", payload))
        Assert.True(process.Logging.TryRegisterHostSink())
        Assert.Equal("session", WriteAndReadLog(session).Scope.Type)
        await PumpBarrier(alternate)
        Assert.True(writer.Complete())
        await writer.Completion.WaitAsync(watchdog)
        Assert.False(frames.Reader.TryRead(out _))
        Assert.True(session.HostEvents.CanReportIdle)
    }

    @Fact
    public async func OnlyTheOwningSessionQueueAcceptsSessionEvents() Task {
        let process = NewProcess()
        await using let engine = process.OpenEngine(Launch())
        using let first = engine.OpenSession(CancellationToken.None)
        using let second = engine.OpenSession(CancellationToken.None)
        using let _ = first.HostEvents.Register(false, true)
        using let host = second.HostEvents.Register(false, true)
        let payload = JsonElement.Parse("1")
        let event = HostEvent("task_transition", payload, second)
        Assert.False(first.HostEvents.TryEnqueue(event))
        Assert.False(first.HostEvents.TryEnqueue(HostEvent("log", payload, second)))
        Assert.False(first.HostEvents.TryEnqueue(HostEvent("task_transition", payload)))
        Assert.False(engine.HostEvents.TryPublish(event))
        Assert.True(first.HostEvents.CanReportIdle)
        Assert.True(second.HostEvents.TryEnqueue(event))
        Assert.Same(event, (await NextOffer(host)).Event)
    }

    @Fact
    public async func OriginsAndPublicSessionIdsRespectEngineBoundaries() Task {
        let a = NewProcess()
        let b = NewProcess()
        await using let aDefault = a.OpenEngine(Launch())
        await using let bDefault = b.OpenEngine(Launch())
        await using let aIsolated = a.OpenEngine(Launch())
        await using let bIsolated = b.OpenEngine(Launch())
        using let first = aIsolated.OpenSession(CancellationToken.None, publicId: "same")
        using let other = bIsolated.OpenSession(CancellationToken.None, publicId: "same")
        let _ = Assert.Throws[InvalidOperationException](() -> aIsolated.OpenSession(CancellationToken.None, publicId: "same"))
        using let host = other.HostEvents.Register(false)
        {
            using let origin = aIsolated.HostEvents.EnterOrigin()
            await Task.Yield()
            let payload = JsonElement.Parse("1")
            let globalEvent = HostEvent("file_watch", payload)
            Assert.False(b.HostEvents.TryPublish(globalEvent))
            Assert.False(bIsolated.HostEvents.TryPublish(globalEvent))
            Assert.False(other.TryPublishHostEvent("task_transition", payload))
            Assert.False(other.HostEvents.TryEnqueue(HostEvent("task_transition", payload, other)))
        }
        await first.DisposeAsync()
        using let replacement = aIsolated.OpenSession(CancellationToken.None, publicId: "same")
    }

    @Fact
    public async func PublicSessionIdsMustRoundTripAsDistinctWireStrings() Task {
        let process = NewProcess()
        await using let engine = process.OpenEngine(Launch())
        using let connection = engine.OpenConnection()
        let frames = Capture(connection)
        using let existing = engine.OpenSession(CancellationToken.None, publicId: "alpha_1")
        using let session = engine.OpenSession(CancellationToken.None, publicId: "Alpha_1")
        using let attachment = connection.AttachSession(session)
        using let host = session.HostEvents.Register(false)
        Assert.True(session.TryPublishHostEvent("task_transition", JsonElement.Parse("1")))
        Assert.Equal("Alpha_1", (await Next(frames)).GetProperty("scope").GetProperty("sessionId").GetString())
    }

    @Fact
    public async func IsolationFlowsAcrossAwaitAndUnisolatedFanoutRequiresASoleIsolatedHost() Task {
        let process = NewProcess()
        await using let first = process.OpenEngine(Launch())
        await using let isolated = process.OpenEngine(Launch())
        using let a = first.OpenConnection()
        using let b = isolated.OpenConnection()
        using let spectator = first.OpenConnection()
        let aFrames = Capture(a)
        let bFrames = Capture(b)
        let spectatorFrames = Capture(spectator)
        using let aSession = first.OpenSession(CancellationToken.None, publicId: "same")
        using let bSession = isolated.OpenSession(CancellationToken.None, publicId: "same")
        using let aAttachment = a.AttachSession(aSession)
        using let bAttachment = b.AttachSession(bSession)
        using let aHost = aSession.HostEvents.Register(false)
        using let bHost = bSession.HostEvents.Register(false)

        Assert.True(aSession.TryPublishHostEvent("task_transition", JsonElement.Parse("1")))
        {
            using let origin = isolated.HostEvents.EnterOrigin()
            await Task.Yield()
            let wrong = JsonElement.Parse("99")
            Assert.False(aSession.TryPublishHostEvent("task_transition", wrong))
            Assert.False(aSession.HostEvents.TryEnqueue(HostEvent("task_transition", wrong, aSession)))
            Assert.False(first.HostEvents.TryPublish(HostEvent("feature_flag_changed", wrong)))
            Assert.False(first.HostEvents.TryPost(() -> {}))
            Assert.True(bSession.HostEvents.TryEnqueue(HostEvent("task_transition", JsonElement.Parse("2"), bSession)))
        }
        Assert.Null(RuntimeContext.HostEventIsolationId.Current)
        {
            using let origin = first.HostEvents.EnterOrigin()
            let scoped = HostEvent("feature_flag_changed", JsonElement.Parse("7"))
            Assert.True(process.HostEvents.TryPublish(scoped))
            Assert.False(isolated.HostEvents.TryPublish(scoped))
        }
        Assert.True(process.HostEvents.TryPublish(HostEvent("feature_flag_changed", JsonElement.Parse("3"))))
        Assert.Equal(1, (await Next(aFrames)).GetProperty("payload").GetInt32())
        Assert.Equal(2, (await Next(bFrames)).GetProperty("payload").GetInt32())
        Assert.Equal(7, (await Next(aFrames)).GetProperty("payload").GetInt32())
        Assert.Equal(7, (await Next(spectatorFrames)).GetProperty("payload").GetInt32())
        Assert.Equal("global", (await Next(aFrames)).GetProperty("scope").GetProperty("type").GetString())
        Assert.Equal(3, (await Next(bFrames)).GetProperty("payload").GetInt32())
        Assert.Equal(3, (await Next(spectatorFrames)).GetProperty("payload").GetInt32())

        await using let third = process.OpenEngine(Launch())
        Assert.False(isolated.HostEvents.TryPublish(HostEvent("feature_flag_changed", JsonElement.Parse("99"))))
        Assert.True(process.HostEvents.TryPublish(HostEvent("feature_flag_changed", JsonElement.Parse("4"))))
        {
            using let origin = isolated.HostEvents.EnterOrigin()
            Assert.True(isolated.HostEvents.TryPublish(HostEvent("feature_flag_changed", JsonElement.Parse("5"))))
        }
        Assert.Equal(4, (await Next(aFrames)).GetProperty("payload").GetInt32())
        Assert.Equal(5, (await Next(bFrames)).GetProperty("payload").GetInt32())
        third.Dispose()
        Assert.True(process.HostEvents.TryPublish(HostEvent("feature_flag_changed", JsonElement.Parse("6"))))
        Assert.Equal(6, (await Next(bFrames)).GetProperty("payload").GetInt32())
    }

    @Fact
    public async func ConnectionScopeTargetsOnlyItsWriterAndLogsOnlyReachInProcessRecords() Task {
        let process = NewProcess()
        await using let standalone = process.OpenEngine(Launch())
        await using let embedder = process.OpenEngine(Launch(), captureHostLogs: true)
        using let a = standalone.OpenConnection()
        using let b = standalone.OpenConnection()
        using let c = embedder.OpenConnection()
        let aFrames = Capture(a)
        let bFrames = Capture(b)
        let cFrames = Capture(c)
        Assert.True(process.HostEvents.TryPublish(HostEvent("file_watch", JsonElement.Parse("42"), nil, a)))
        using let session = embedder.OpenSession(CancellationToken.None, suppressStart: true)
        Assert.True(process.Logging.TryRegisterHostSink())
        let record = WriteAndReadLog(session)
        Assert.True(process.HostEvents.TryPublish(HostEvent("rpc_closed", JsonElement.Parse("null"))))

        let targeted = await Next(aFrames)
        Assert.Equal("file_watch", targeted.GetProperty("kind").GetString())
        Assert.Equal(42, targeted.GetProperty("payload").GetInt32())
        let address = targeted.GetProperty("scope")
        Assert.Equal("connection", address.GetProperty("type").GetString())
        Assert.Equal(a.ConnectionId, address.GetProperty("connectionId").GetUInt32())
        Assert.False(address.TryGetProperty("sessionId", out _))
        Assert.Equal("rpc_closed", (await Next(aFrames)).GetProperty("kind").GetString())
        Assert.Equal("rpc_closed", (await Next(bFrames)).GetProperty("kind").GetString())
        Assert.Equal("rpc_closed", (await Next(cFrames)).GetProperty("kind").GetString())
        Assert.Null(standalone.HostEvents.LogRecords)
        Assert.Equal("log", record.Kind)
        Assert.Equal("record", record.Payload.GetProperty("message").GetString())
        Assert.Equal("session", record.Scope.Type)
        Assert.Equal(session.PublicId, record.Scope.SessionId)
    }

    @Fact
    public async func WireHostEventsRequireTheTransportTokenButLogsDoNot() Task {
        let process = NewProcess()
        await using let engine = process.OpenEngine(Launch(), captureHostLogs: true, connectionToken: ConnectionToken.From("t"))
        using let blocked = engine.OpenConnection()
        using let tokenless = engine.OpenConnection(transport: ConnectionTransport.Stdio)
        using let authorized = engine.OpenConnection()
        authorized.MarkAuthenticated()
        let event = HostEvent("file_watch", JsonElement.Parse("1"), nil, blocked)
        Assert.False(process.HostEvents.TryPublish(event))
        Assert.True(process.HostEvents.TryPublish(HostEvent("file_watch", JsonElement.Parse("2"))))
        await PumpBarrier(engine)

        using let session = engine.OpenSession(CancellationToken.None, suppressStart: true)
        using let deniedAttachment = blocked.AttachSession(session)
        using let tokenlessAttachment = tokenless.AttachSession(session)
        using let authorizedAttachment = authorized.AttachSession(session)
        Assert.True(process.Logging.TryRegisterHostSink())
        let record = WriteAndReadLog(session)
        Assert.Equal(session.PublicId, record.Scope.SessionId)

        let blockedFrames = Capture(blocked)
        let tokenlessFrames = Capture(tokenless)
        let authorizedFrames = Capture(authorized)
        Assert.False(process.HostEvents.TryPublish(event))
        Assert.True(process.HostEvents.TryPublish(HostEvent("file_watch", JsonElement.Parse("3"))))
        using let host = session.HostEvents.Register(false, true)
        Assert.True(session.TryPublishHostEvent("task_transition", JsonElement.Parse("4")))
        let offer = await NextOffer(host)
        Assert.Equal(SessionHostHandoff.Acknowledged, offer.Handoff())
        let _ = blocked.RequestOutput.Complete()
        await blocked.RequestOutput.Completion.WaitAsync(watchdog)
        Assert.False(blockedFrames.TryRead(out _))
        for frames in []ChannelReader[ReadOnlyMemory[uint8]]{tokenlessFrames, authorizedFrames} {
            for value in []int32{2, 3, 4} {
                Assert.Equal(value, (await Next(frames)).GetProperty("payload").GetInt32())
            }
        }
    }

    @Fact
    public async func TokenGatedPublicationDoesNotWaitForSessionGate() Task {
        let process = NewProcess()
        await using let engine = process.OpenEngine(Launch())
        using let connection = engine.OpenConnection(transport: ConnectionTransport.WebSocket)
        connection.MarkAuthenticated()
        let frames = Capture(connection)
        let event = HostEvent("file_watch", JsonElement.Parse("1"), nil, connection)

        lock engine.SessionGate {
            let posted = TestLiveness.RunDedicated[bool](() -> process.HostEvents.TryPublish(event))
            Assert.True(posted.WaitAsync(watchdog).GetAwaiter().GetResult())
            Assert.False(frames.TryRead(out _))
        }
        Assert.Equal(1, (await Next(frames)).GetProperty("payload").GetInt32())
    }

    @Fact
    public async func HostLogRequiresALiveSessionButDoesNotRequireAWriter() Task {
        let process = NewProcess()
        await using let engine = process.OpenEngine(Launch(), captureHostLogs: true)
        using let session = engine.OpenSession(CancellationToken.None, suppressStart: true)
        let logs = engine.HostEvents.LogRecords!!
        Assert.True(process.Logging.TryRegisterHostSink())
        Assert.Equal(session.PublicId, WriteAndReadLog(session).Scope.SessionId)
        await session.DisposeAsync()
        WriteLog(session)
        Assert.Equal(1, process.Logging.DroppedCount)
        Assert.False(logs.TryRead(out _))
    }

    @Theory
    @InlineData(RuntimeLogLevel.Warn, "session.warning", false)
    @InlineData(RuntimeLogLevel.Warn, "session.warning", true)
    @InlineData(RuntimeLogLevel.Error, "session.error", false)
    @InlineData(RuntimeLogLevel.Info, "session.info", true)
    public async func SessionLogBridgeRedactsWithoutAHostSinkAndPersistsOnlyOnRequest(level RuntimeLogLevel,
                                                                                   type string, persist bool) Task {
        let process = NewProcess()
        await using let engine = process.OpenEngine(Launch(), clock: ManualTimeProvider())
        await using let session = engine.OpenSession(CancellationToken.None, suppressStart: true, publicId: "log-session")
        let core = session.Route!!.Events
        using let records = core.SubscribeRecorded()
        using let secret = process.Redaction.Register("registered-log-fixture")
        let durability = if persist { ",\"session_persist\":true" } else { "" }
        let fields = JsonElement.Parse("{\"session_id\":\"log-session\",\"session_event\":true," +
            "\"session_message\":\"curated registered-log-fixture\"$durability}")
        process.Logging.Write(level, "test", "raw log", fields, engine)
        let record = await records.Reader.ReadAsync().AsTask().WaitAsync(watchdog)
        Assert.Equal(type, record.Type)
        Assert.Equal("curated ******", record.Snapshot().Data.GetProperty("message").GetString())
        Assert.Equal(!persist, record.Ephemeral)
        Assert.Equal(persist, Array.Exists(core.Read(nil, 10), item -> item.Id == record.Id))
        Assert.Null(engine.HostEvents.LogRecords)
    }

    private func WriteAndReadLog(session SessionScope) HostLogRecord {
        // The fixtures suppress startup so neither its publisher nor its delivery worker can take SessionGate.
        WriteLog(session)
        Assert.True(session.Engine.HostEvents.LogRecords!!.TryRead(out let record), "Expected a synchronous host log offer.")
        return record
    }

    private func WriteLog(session SessionScope) {
        let id = JsonEncodedText.Encode(session.PublicId).ToString()
        let engine = session.Engine
        engine.Process.Logging.Write(RuntimeLogLevel.Info, "test", "record",
            JsonElement.Parse("{\"session_id\":\"$id\"}"), engine)
    }

    @Theory
    @InlineData(64)
    @InlineData(1000)
    public func RawJsonConverterRejectsMalformedUtf8ButPreservesSurrogateEscapes(maxDepth int32) {
        let converter = ContractRawJsonConverter()
        let options = JsonSerializerOptions{MaxDepth: maxDepth}
        let buffer = ArrayBufferWriter[uint8]()
        using let writer = Utf8JsonWriter(buffer)
        let invalid = MalformedUtf8Payload()
        let _ = Assert.Throws[JsonException](() -> converter.Write(writer, invalid, options))
        let escaped = "\"é\\ud800\""
        converter.Write(writer, JsonElement.Parse(escaped), options)
        writer.Flush()
        Assert.Equal(escaped, Encoding.UTF8.GetString(buffer.WrittenSpan))
    }

    @Theory
    @InlineData(0, 0, 64)
    @InlineData(64, 0, 64)
    @InlineData(1000, 64, 64)
    @InlineData(1000, 0, 1000)
    public func RawJsonDepthIncludesAlreadyOpenContainers(serializerDepth int32, writerDepth int32, effective int32) {
        let converter = ContractRawJsonConverter()
        let options = JsonSerializerOptions{MaxDepth: serializerDepth}
        let parseOptions = JsonDocumentOptions{MaxDepth: effective}
        let buffer = ArrayBufferWriter[uint8]()
        using let writer = Utf8JsonWriter(buffer, JsonWriterOptions{MaxDepth: writerDepth})
        writer.WriteStartArray()
        let over = JsonElement.Parse(String('[', effective) + String(']', effective), parseOptions)
        let _ = Assert.ThrowsAny[JsonException](() -> converter.Write(writer, over, options))
        let boundary = String('[', effective - 1) + String(']', effective - 1)
        converter.Write(writer, JsonElement.Parse(boundary, parseOptions), options)
        writer.WriteEndArray()
        writer.Flush()
        using let roundTrip = JsonDocument.Parse(buffer.WrittenMemory, parseOptions)
        Assert.Equal(boundary, Assert.Single(roundTrip.RootElement.EnumerateArray()).GetRawText())
    }

    @Fact
    public async func DeepOpaquePayloadAndNextEventKeepOrderDespiteDeliveryFailures() Task {
        let process = NewProcess()
        await using let engine = process.OpenEngine(Launch())
        using let connection = engine.OpenConnection()
        let frames = Capture(connection)
        using let session = engine.OpenSession(CancellationToken.None, publicId: "deep")
        using let attachment = connection.AttachSession(session)
        using let host = session.HostEvents.Register(false)
        let options = JsonDocumentOptions{MaxDepth: Limits.MaxJsonNestingDepth}
        let raw = String('[', 200) + "\"\\u0061\"" + String(']', 200)
        let oversized = JsonElement.Parse(
            String('[', Limits.MaxJsonNestingDepth) + "0" + String(']', Limits.MaxJsonNestingDepth), options)

        Assert.True(session.TryPublishHostEvent("task_transition", JsonElement.Parse(raw, options)))
        Assert.True(process.HostEvents.TryPublish(HostEvent("file_watch", oversized)))
        Assert.True(session.TryPublishHostEvent("task_transition", oversized))
        Assert.True(session.TryPublishHostEvent("task_transition", MalformedUtf8Payload()))
        Assert.True(session.TryPublishHostEvent("task_transition", JsonElement.Parse("42")))

        let first = await Next(frames)
        let decoded = JsonSerializer.Deserialize(first.GetRawText(), RpcJsonContext.Default.HostEventParams)!!
        Assert.Equal(raw, decoded.Payload.GetRawText())
        Assert.Equal(42, (await Next(frames)).GetProperty("payload").GetInt32())
        await PumpBarrier(engine)
        Assert.False(host.HasFailed)
        Assert.True(session.HostEvents.CanReportIdle)
    }

    @Fact
    public async func ABlockedProcessLogCannotDelaySessionDelivery() Task {
        let process = NewProcess()
        await using let engine = process.OpenEngine(Launch())
        using let connection = engine.OpenConnection()
        let frames = Capture(connection)
        using let session = engine.OpenSession(CancellationToken.None)
        using let attachment = connection.AttachSession(session)
        using let host = session.HostEvents.Register(false)
        using let listener = BlockingDeliveryWriter(watchdog + watchdog)
        Assert.True(process.Logging.TryRegisterStderr(listener))
        try {
            let depth = Limits.MaxJsonNestingDepth
            let oversized = JsonElement.Parse(String('[', depth) + "0" + String(']', depth), JsonDocumentOptions{MaxDepth: depth})
            Assert.True(session.TryPublishHostEvent("task_transition", oversized))
            await listener.Started.Task.WaitAsync(watchdog)
            await PumpBarrier(engine)
            Assert.True(session.HostEvents.CanReportIdle)

            Assert.True(session.TryPublishHostEvent("task_transition", JsonElement.Parse("42")))
            Assert.Equal(42, (await Next(frames)).GetProperty("payload").GetInt32())
        } finally {
            listener.Release.SetResult()
            await process.Logging.StopStderrAsync().WaitAsync(watchdog)
        }
    }

    @Fact
    public async func ThrowingDiagnosticListenerDoesNotSuppressHealthyListeners() Task {
        let source = "listener failure isolation probe"
        let observed = TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously)
        var threw bool = false
        let throwing = DeliveryProbeListener(source, () -> {
            Volatile.Write(ref threw, true)
            throw InvalidOperationException("Listener failed.")
        })
        let healthy = DeliveryProbeListener(source, () -> { let _ = observed.TrySetResult() })
        let _ = Trace.Listeners.Add(throwing)
        let _ = Trace.Listeners.Add(healthy)
        try {
            using let budget = CancellationTokenSource(watchdog)
            let error = InvalidOperationException()
            while !observed.Task.IsCompleted {
                budget.Token.ThrowIfCancellationRequested()
                DeliveryDiagnostics.Report(source, error)
                let _ = await Task.WhenAny(observed.Task, Task.Delay(TimeSpan.FromMilliseconds(10), budget.Token))
            }
            Assert.True(Volatile.Read(in threw))
        } finally {
            Trace.Listeners.Remove(healthy)
            Trace.Listeners.Remove(throwing)
        }
    }

    @Fact
    @Experimental("GALAXY0001")
    public async func GeneratedHostHandlerReceivesOriginalPayloadAtTheEnvelopeDepthLimit() Task {
        let process = NewProcess()
        await using let engine = process.OpenEngine(Launch())
        using let connection = engine.OpenConnection()
        let frames = Capture(connection)
        let transport = ClassifyingTransport()
        let handler = RecordingHostHandler()
        ClientRpcHandlers.RegisterHost(transport, handler)
        let depth = Limits.MaxJsonNestingDepth - 2
        let raw = String('[', depth) + "\"\\ud800\"" + String(']', depth)
        let payload = JsonElement.Parse(raw, JsonDocumentOptions{MaxDepth: Limits.MaxJsonNestingDepth})
        Assert.True(process.HostEvents.TryPublish(HostEvent("file_watch", payload, nil, connection)))

        let frame = await frames.ReadAsync().AsTask().WaitAsync(watchdog)
        let text = Encoding.UTF8.GetString(frame.Span)
        let integralExponent = text.Replace("\"connectionId\":1", "\"connectionId\":1e0", StringComparison.Ordinal)
        Assert.NotEqual(text, integralExponent)
        let notification = Assert.IsType[Notification](JsonRpcClassifier.Classify(
            ReadOnlyMemory[uint8](Encoding.UTF8.GetBytes(integralExponent))))
        using let message = notification.Message
        Assert.Contains("\\uFFFD", message.Parameters.Value.GetProperty("payload").GetRawText())
        await transport.DispatchAsync(message)
        Assert.Equal(raw, handler.Payload.GetRawText())
        Assert.Equal(int64(connection.ConnectionId), handler.ConnectionId)
        Assert.Equal("file_watch", handler.Kind)
    }

    @Fact
    public async func PairingNotificationsRequireTheirOwningConnectionAndPreserveClientInfoRules() Task {
        let process = NewProcess()
        await using let engine = process.OpenEngine(Launch())
        using let connection = engine.OpenConnection()
        let request = JsonElement.Parse("{\"pairingId\":\"p\",\"requestId\":\"r\",\"clientName\":\"client\",\"remoteAddress\":\"localhost\"}")
        let _ = Assert.Throws[ArgumentException](() -> { let _ = HostEvent("ahp_pairing_request", request) })
        let _ = Assert.Throws[ArgumentException](() -> { let _ = HostEvent("remote_pairing_request", request, nil, connection) })
        Assert.True(process.HostEvents.TryPublish(HostEvent("ahp_pairing_request", request, nil, connection)))
        Assert.True(process.HostEvents.TryPublish(HostEvent("file_watch", JsonElement.Parse("1"))))
        Assert.True(process.HostEvents.TryPublish(HostEvent("pairing_offer_closed",
            JsonElement.Parse("{\"pairingId\":\"p\",\"state\":\"cancelled\"}"), nil, connection)))
        await PumpBarrier(engine)
        let frames = Capture(connection)
        let sent = await Next(frames)
        Assert.Equal("ahp_pairing_request", sent.GetProperty("kind").GetString())
        Assert.Equal(connection.ConnectionId, sent.GetProperty("scope").GetProperty("connectionId").GetUInt32())
        Assert.False(sent.GetProperty("payload").TryGetProperty("clientInfo", out _))
        Assert.Equal("file_watch", (await Next(frames)).GetProperty("kind").GetString())
        Assert.Equal("pairing_offer_closed", (await Next(frames)).GetProperty("kind").GetString())
    }

    @Fact
    public async func FramedWriterDrainsBufferedHostEventsAndWakesAttachedSessions() Task {
        let process = NewProcess()
        await using let engine = process.OpenEngine(Launch())
        using let connection = engine.OpenConnection()
        using let session = engine.OpenSession(CancellationToken.None)
        using let attachment = connection.AttachSession(session)
        using let host = session.HostEvents.Register(false)
        Assert.True(process.HostEvents.TryPublish(HostEvent("file_watch", JsonElement.Parse("1"), nil, connection)))
        Assert.True(session.TryPublishHostEvent("task_transition", JsonElement.Parse("2")))
        await PumpBarrier(engine)

        let pipe = Pipe()
        let frames = Channel.CreateUnbounded[ReadOnlyMemory[uint8]]()
        let sink = InProcessFrameSink(frame -> { let _ = frames.Writer.TryWrite(frame) })
        let run = connection.RunFramedAsync(pipe.Reader, FramingKind.Ndjson, sink, TimeProvider.System, () -> {}, CancellationToken.None)
        try {
            Assert.Throws[InvalidOperationException](() -> { let _ = connection.StartWriter(IdentityEncoder(), sink, UnexpectedFatal) })
            Assert.Equal(1, (await Next(frames.Reader)).GetProperty("payload").GetInt32())
            Assert.Equal(2, (await Next(frames.Reader)).GetProperty("payload").GetInt32())
        } finally {
            pipe.Writer.Complete()
            await run.WaitAsync(watchdog)
        }
        Assert.False(frames.Reader.TryRead(out _))
    }

    @Fact
    public async func CallbackRefusalDoesNotCancelTheReliableEncodeFailureFlush() Task {
        let timeout = TimeSpan.FromSeconds(5)
        let process = NewProcess()
        using let engine = process.OpenEngine(Launch())
        using let connection = engine.OpenConnection()
        let pipe = Pipe()
        let rejected = RejectFrameMemory()
        // Put the bad frame in the same writer batch without another worker handoff.
        let sink = GatedFailureFlushSink(() -> {
            Assert.True(connection.RequestOutput.TryEnqueue(rejected.Body))
        }, timeout)
        let run = connection.RunFramedAsync(pipe.Reader, FramingKind.Ndjson, sink, TimeProvider.System, () -> {}, CancellationToken.None)
        let writer = connection.RequestOutput
        let args = JsonElement.Parse("{}")
        var verified = false
        try {
            let pending = connection.IssueCallback("fixture.callback", args, nil, CancellationToken.None)
            let first = await Task.WhenAny(sink.FlushStarted.Task, writer.Completion).WaitAsync(timeout)
            Assert.Same(sink.FlushStarted.Task, first)
            let writerToken = await sink.FlushStarted.Task.WaitAsync(timeout)
            let refused = connection.IssueCallback("fixture.callback", args, nil, CancellationToken.None)
            let _ = Assert.IsType[CallbackClosed](await refused.WaitAsync(timeout))
            let _ = Assert.IsType[CallbackClosed](await pending.WaitAsync(timeout))
            Assert.Equal(0, connection.PendingCallbacks)
            Assert.True(connection.IsOpen())
            Assert.False(writerToken.IsCancellationRequested)
            sink.ReleaseFlush.SetResult()
            let failure = await Assert.ThrowsAsync[IOException](() -> writer.Completion).WaitAsync(timeout)
            Assert.Same(rejected.Failure, failure.InnerException)
            Assert.True(sink.Flushed)
            let _ = await Assert.ThrowsAnyAsync[OperationCanceledException](() -> run).WaitAsync(timeout)
            Assert.False(connection.IsOpen())
            verified = true
        } finally {
            let _ = sink.ReleaseFlush.TrySetResult()
            pipe.Writer.Complete()
            try { await engine.DisposeAsync().AsTask().WaitAsync(timeout) }
            catch (TimeoutException) when (!verified) { }
        }
    }

    @Fact
    public async func HostOnlyWriterRejectsCallbacksAndStillDeliversHostEvents() Task {
        let process = NewProcess()
        await using let engine = process.OpenEngine(Launch())
        using let connection = engine.OpenConnection()
        let frames = Capture(connection)
        let args = JsonElement.Parse("{}")
        let _ = Assert.Throws[StructuredRequestException](() -> {
            let _ = connection.IssueCallback("fixture.callback", args, nil, CancellationToken.None)
        })
        Assert.Equal(0, connection.PendingCallbacks)
        Assert.True(process.HostEvents.TryPublish(HostEvent("file_watch", JsonElement.Parse("1"), nil, connection)))
        Assert.Equal(1, (await Next(frames)).GetProperty("payload").GetInt32())
    }

    @Fact
    public async func FramedCloseSettlesItsDrainDespiteASessionWakeupFailure() Task {
        let clock = DeferredTimerClock()
        let engine = NewProcess().OpenEngine(Launch(), clock: clock)
        try {
            using let connection = engine.OpenConnection()
            using let session = engine.OpenSession(CancellationToken.None)
            using let attachment = connection.AttachSession(session)
            using let host = session.HostEvents.Register(true, true)
            Assert.True(session.TryPublishHostEvent("task_transition", JsonElement.Parse("1")))
            let _ = await NextOffer(host)

            let pipe = Pipe()
            let run = connection.RunFramedAsync(pipe.Reader, FramingKind.Ndjson, InProcessFrameSink(_ -> {}),
                TimeProvider.System, () -> {}, CancellationToken.None)
            var rejected = false
            clock.BeforeNextTimestampRead(() -> {
                rejected = true
                throw InvalidOperationException("Session routing wakeup failed.")
            })
            pipe.Writer.Complete()
            await run.WaitAsync(watchdog)
            Assert.True(rejected)
            Assert.False(connection.IsOpen())
            Assert.False(attachment.IsAttached)
        } finally {
            await engine.DisposeAsync().AsTask().WaitAsync(watchdog)
        }
    }

    @Fact
    public async func ACompletedWriterRejectsAddressedEventsAndDoesNotHoldUpFanout() Task {
        let process = NewProcess()
        await using let engine = process.OpenEngine(Launch())
        using let stopped = engine.OpenConnection()
        using let ready = engine.OpenConnection()
        let frames = Capture(ready)
        let writer = stopped.StartWriter(IdentityEncoder(), InProcessFrameSink(_ -> {}), UnexpectedFatal)
        Assert.True(writer.Complete())
        await writer.Completion.WaitAsync(watchdog)

        for i in 0 ... 4 {
            Assert.False(process.HostEvents.TryPublish(HostEvent("file_watch", JsonElement.Parse("1"), nil, stopped)))
        }
        let direct = engine.OpenDirectConnection()
        Assert.False(process.HostEvents.TryPublish(HostEvent("file_watch", JsonElement.Parse("1"), nil, direct)))
        Assert.Same(engine, process.FindConnectionEngine(stopped.ConnectionId))
        Assert.True(process.HostEvents.TryPublish(HostEvent("file_watch", JsonElement.Parse("2"))))
        Assert.Equal(2, (await Next(frames)).GetProperty("payload").GetInt32())
    }

    @Fact
    public async func AttachingAReadyWriterFromAnotherOriginRetriesAdmittedFanout() Task {
        let process = NewProcess()
        await using let engine = process.OpenEngine(Launch())
        await using let isolated = process.OpenEngine(Launch())
        using let waiting = engine.OpenConnection()
        using let ready = engine.OpenConnection()
        let frames = Capture(ready)
        using let session = engine.OpenSession(CancellationToken.None)
        using let first = waiting.AttachSession(session)
        using let host = session.HostEvents.Register(false)
        Assert.True(session.TryPublishHostEvent("task_transition", JsonElement.Parse("1")))
        await PumpBarrier(engine)
        using let origin = isolated.HostEvents.EnterOrigin()
        using let added = ready.AttachSession(session)
        Assert.Equal(1, (await Next(frames)).GetProperty("payload").GetInt32())
        Assert.False(session.HostEvents.CanReportIdle)
    }

    @Fact
    public func EveryAcknowledgementTransitionIsChecked() {
        for start in Enum.GetValues[HostEventAcknowledgement]() {
            for finish in Enum.GetValues[HostEventAcknowledgement]() {
                let state = HostEventAcknowledgementState()
                Assert.Equal(HostEventAcknowledgement.Pending, state.Current)
                if start != HostEventAcknowledgement.Pending { Assert.True(state.TryTransition(start)) }
                let expected = (start == HostEventAcknowledgement.Pending && finish != HostEventAcknowledgement.Pending) ||
                    (start == HostEventAcknowledgement.Accepted && finish == HostEventAcknowledgement.Acknowledged)
                Assert.Equal(expected, state.TryTransition(finish))
                Assert.Equal(if expected { finish } else { start }, state.Current)
            }
        }
    }

    @Fact
    public async func ProducersEnqueueWhileTheEngineSubscriberIsBlocked() Task {
        let process = NewProcess()
        await using let engine = process.OpenEngine(Launch())
        using let connection = engine.OpenConnection()
        let frames = Capture(connection)
        let blocked = TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously)
        let release = TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously)
        Assert.True(engine.HostEvents.TryPost(() -> {
            blocked.SetResult()
            release.Task.WaitAsync(watchdog).GetAwaiter().GetResult()
        }))
        try {
            await blocked.Task.WaitAsync(watchdog)
            let posted = Task.Run(() -> process.HostEvents.TryPublish(
                HostEvent("file_watch", JsonElement.Parse("1"))))
            Assert.True(await posted.WaitAsync(watchdog))
            Assert.False(frames.TryRead(out _))
        } finally {
            release.SetResult()
        }
        Assert.Equal(1, (await Next(frames)).GetProperty("payload").GetInt32())
    }

    @Fact
    public async func EngineShutdownPreflightIncludesTheHostEventPump() Task {
        let process = NewProcess()
        await using let engine = process.OpenEngine(Launch())
        let preflight = TaskCompletionSource[Task](TaskCreationOptions.RunContinuationsAsynchronously)
        Assert.True(engine.HostEvents.TryPost(() -> preflight.SetResult(engine.DisposeAsync().AsTask())))
        let attempt = await preflight.Task.WaitAsync(watchdog)
        let _ = await Assert.ThrowsAsync[InvalidOperationException](() -> attempt.WaitAsync(watchdog))
        Assert.Same(engine, process.FindServer(engine.ServerId))
        await PumpBarrier(engine)
        await engine.DisposeAsync()
        Assert.True(engine.HostEvents.Completion.IsCompleted)
    }

    @Fact
    public async func PumpAndWriterCallbacksUseTheOwningOriginWithoutRequestContext() Task {
        let process = NewProcess()
        await using let fallback = process.OpenEngine(Launch())
        await using let foreign = process.OpenEngine(Launch())
        using let origin = foreign.HostEvents.EnterOrigin()
        let request = RequestContext()
        using let _ = RuntimeContext.PermissionPreApproval.Push(request)
        using let _ = RuntimeContext.CurrentClientRequest.Push(request)
        using let _ = RuntimeContext.ProgramCallContext.Push(request)
        await using let owner = process.OpenEngine(Launch())
        using let connection = owner.OpenConnection()
        let pump = TaskCompletionSource[bool](TaskCreationOptions.RunContinuationsAsynchronously)
        let sink = TaskCompletionSource[bool](TaskCreationOptions.RunContinuationsAsynchronously)
        let fatal = TaskCompletionSource[bool](TaskCreationOptions.RunContinuationsAsynchronously)
        let frameSink = InProcessFrameSink(_ -> {
            sink.SetResult(HasOnlyOwnerContext(owner))
            throw IOException("Test sink failure.")
        })
        let onFatal Action[Exception] = (_ Exception) -> { fatal.SetResult(HasOnlyOwnerContext(owner)) }
        let writer = connection.StartWriter(IdentityEncoder(), frameSink, onFatal)
        {
            using let _ = owner.HostEvents.EnterOrigin()
            Assert.True(owner.HostEvents.TryPost(() -> pump.SetResult(HasOnlyOwnerContext(owner))))
        }
        Assert.True(writer.TryEnqueue(ReadOnlyMemory[uint8]([]uint8{1})))
        Assert.True(await pump.Task.WaitAsync(watchdog))
        Assert.True(await sink.Task.WaitAsync(watchdog))
        Assert.True(await fatal.Task.WaitAsync(watchdog))
        let _ = await Assert.ThrowsAsync[IOException](() -> writer.Completion.WaitAsync(watchdog))
        Assert.Equal(foreign.HostEvents.Origin, RuntimeContext.HostEventIsolationId.Current!!)
        Assert.Same(request, RuntimeContext.PermissionPreApproval.Current)
    }

    private func HasOnlyOwnerContext(owner EngineScope) bool ->
        RuntimeContext.HostEventIsolationId.Current == owner.HostEvents.Origin &&
        RuntimeContext.PermissionPreApproval.Current == nil && RuntimeContext.CurrentClientRequest.Current == nil &&
        RuntimeContext.ProgramCallContext.Current == nil

    private class RequestContext : IPermissionPreApproval, IClientRequestContext, IProgramCallContext {}

    @Fact
    public async func BlockedPumpShutdownUsesTheSuppliedClock() Task {
        let process = NewProcess()
        await using let engine = process.OpenEngine(Launch())
        let clock = ManualTimeProvider()
        let blocked = TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously)
        let release = TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously)
        Assert.True(engine.HostEvents.TryPost(() -> {
            blocked.SetResult()
            release.Task.WaitAsync(watchdog).GetAwaiter().GetResult()
        }))
        try {
            await blocked.Task.WaitAsync(watchdog)
            let close = engine.DisposeAsync(clock).AsTask()
            clock.Advance(TimeSpan.FromSeconds(29))
            Assert.False(close.IsCompleted)
            clock.Advance(TimeSpan.FromSeconds(1))
            let _ = await Assert.ThrowsAsync[TimeoutException](() -> close.WaitAsync(watchdog))
            Assert.True(close.IsFaulted)
            Assert.False(engine.HostEvents.Completion.IsCompleted)
        } finally {
            release.SetResult()
        }
        await engine.DisposeAsync(clock)
        Assert.True(engine.HostEvents.Completion.IsCompleted)
    }

    @Fact
    public async func BlockedSubscriberDoesNotBlockProducersAndTimeoutReplaysInOrder() Task {
        let clock = ManualTimeProvider()
        let process = NewProcess()
        await using let engine = process.OpenEngine(Launch(), clock: clock)
        using let connection = engine.OpenConnection()
        let frames = Capture(connection)
        using let session = engine.OpenSession(CancellationToken.None, publicId: "session")
        using let subscription = connection.AttachSession(session)
        using let unrelated = engine.OpenSession(CancellationToken.None, publicId: "unrelated")
        using let unrelatedAttachment = connection.AttachSession(unrelated)
        using let unrelatedHost = unrelated.HostEvents.Register(false)
        await using let hostTasks = OwnedTaskScope(clock)
        let release = TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously)
        let waiting = TaskCompletionSource[SessionHostDelivery](TaskCreationOptions.RunContinuationsAsynchronously)
        using let firstHost = session.HostEvents.Register(true, true)
        let oldConsumer = hostTasks.Spawn[SessionHostHandoff](async (token) -> {
            let delivery = await firstHost.Offers!!.ReadAsync(token)
            waiting.SetResult(delivery)
            await release.Task.WaitAsync(token)
            return delivery.Handoff()
        })
        try {
            Assert.True(session.TryPublishHostEvent("task_transition", JsonElement.Parse("1")))
            let first = await waiting.Task.WaitAsync(watchdog)
            Assert.True(session.TryPublishHostEvent("task_transition", JsonElement.Parse("2")))
            Assert.True(unrelated.TryPublishHostEvent("task_transition", JsonElement.Parse("7")))
            Assert.True(process.HostEvents.TryPublish(HostEvent("file_watch", JsonElement.Parse("3"))))
            Assert.Equal(7, (await Next(frames)).GetProperty("payload").GetInt32())
            Assert.Equal(3, (await Next(frames)).GetProperty("payload").GetInt32())
            clock.Advance(TimeSpan.FromSeconds(119.999))
            Assert.False(firstHost.HasFailed)
            Assert.Equal(HostEventAcknowledgement.Pending, first.State)
            clock.Advance(TimeSpan.FromMilliseconds(1))
            Assert.Equal(HostEventAcknowledgement.Disconnected, first.State)
            Assert.True(firstHost.HasFailed)
            Assert.False(first.TryAccept())
            Assert.Equal(SessionHostHandoff.Inactive, first.Handoff())
            Assert.False(session.HostEvents.CanReportIdle)
            Assert.True(session.TryPublishHostEvent("task_transition", JsonElement.Parse("4")))

            using let replacement = session.HostEvents.Register(true)
            Assert.Equal(SessionHostHandoff.Inactive, first.Handoff())
            for expected in []int32{1, 2, 4} {
                let replay = await Next(frames)
                Assert.Equal(expected, replay.GetProperty("payload").GetInt32())
                Assert.Equal("session", replay.GetProperty("scope").GetProperty("type").GetString())
                Assert.Equal("session", replay.GetProperty("scope").GetProperty("sessionId").GetString())
            }
            await PumpBarrier(engine)
            Assert.False(replacement.HasFailed)
            Assert.True(session.HostEvents.CanReportIdle)
            Assert.False(oldConsumer.Completion.IsCompleted)
        } finally {
            release.SetResult()
        }
        Assert.Equal(SessionHostHandoff.Inactive, await oldConsumer.Completion.WaitAsync(watchdog))
    }

    @Fact
    public async func DeadlineEndsAtWriterHandoffNotClientDrain() Task {
        let clock = ManualTimeProvider()
        let process = NewProcess()
        await using let engine = process.OpenEngine(Launch(), clock: clock)
        using let connection = engine.OpenConnection()
        let sink = NeverDrains()
        let writer = connection.StartWriter(IdentityEncoder(), sink, UnexpectedFatal)
        using let session = engine.OpenSession(CancellationToken.None, publicId: "deadline")
        using let subscription = connection.AttachSession(session)
        using let host = session.HostEvents.Register(true, true)
        Assert.True(session.TryPublishHostEvent("callback_progress", JsonElement.Parse("1")))
        let offered = await NextOffer(host)
        Assert.True(offered.TryAccept())
        clock.Advance(TimeSpan.FromSeconds(119))
        Assert.False(host.HasFailed)
        Assert.Equal(SessionHostHandoff.Acknowledged, offered.Handoff())
        Assert.Equal(HostEventAcknowledgement.Acknowledged, offered.State)
        await sink.Started.Task.WaitAsync(watchdog)
        clock.Advance(TimeSpan.FromSeconds(120))
        Assert.False(writer.Completion.IsCompleted)
        Assert.False(host.HasFailed)
        Assert.True(session.HostEvents.CanReportIdle)
    }

    @Fact
    public async func AcceptedIsNotHandoffAndUnboundedHostsDoNotTimeOut() Task {
        let clock = ManualTimeProvider()
        let process = NewProcess()
        await using let engine = process.OpenEngine(Launch(), clock: clock)
        using let session = engine.OpenSession(CancellationToken.None, publicId: "bounded")
        using let bounded = session.HostEvents.Register(true, true)
        Assert.True(session.TryPublishHostEvent("callback_progress", JsonElement.Parse("1")))
        let accepted = await NextOffer(bounded)
        Assert.True(accepted.TryAccept())
        clock.Advance(TimeSpan.FromSeconds(120))
        Assert.True(bounded.HasFailed)
        Assert.Equal(SessionHostHandoff.Inactive, accepted.Handoff())
        Assert.Equal(HostEventAcknowledgement.Accepted, accepted.State)
        Assert.False(session.HostEvents.CanReportIdle)

        using let unbounded = session.HostEvents.Register(false, true)
        let replay = await NextOffer(unbounded)
        clock.Advance(TimeSpan.FromHours(1))
        Assert.False(unbounded.HasFailed)
        Assert.Equal(SessionHostHandoff.Acknowledged, replay.Handoff())
        Assert.True(session.HostEvents.CanReportIdle)
    }

    @Fact
    public async func PartialFanoutRetainsTheHeadUntilLiveWritersAreReadyOrDisconnected() Task {
        let clock = ManualTimeProvider()
        let process = NewProcess()
        await using let engine = process.OpenEngine(Launch(), clock: clock)
        using let ready = engine.OpenConnection()
        let readyFrames = Capture(ready)
        using let delayed = engine.OpenConnection()
        using let closing = engine.OpenConnection()
        let sealedWriter = closing.StartWriter(IdentityEncoder(), InProcessFrameSink(_ -> {}), UnexpectedFatal)
        Assert.True(sealedWriter.Complete())
        await sealedWriter.Completion.WaitAsync(watchdog)

        using let session = engine.OpenSession(CancellationToken.None, publicId: "partial")
        using let readyAttachment = ready.AttachSession(session)
        using let delayedAttachment = delayed.AttachSession(session)
        using let closingAttachment = closing.AttachSession(session)
        using let first = session.HostEvents.Register(true, true)
        Assert.True(session.TryPublishHostEvent("task_transition", JsonElement.Parse("1")))
        Assert.True(session.TryPublishHostEvent("task_transition", JsonElement.Parse("2")))
        let offer = await NextOffer(first)
        Assert.Equal(SessionHostHandoff.WaitingForWriter, offer.Handoff())
        Assert.Equal(1, (await Next(readyFrames)).GetProperty("payload").GetInt32())
        readyAttachment.Dispose()
        using let reattached = ready.AttachSession(session)
        Assert.Equal(SessionHostHandoff.WaitingForWriter, offer.Handoff())
        Assert.False(session.HostEvents.CanReportIdle)
        clock.Advance(TimeSpan.FromSeconds(120))
        Assert.True(first.HasFailed)

        using let replacement = session.HostEvents.Register(true)
        let delayedFrames = Capture(delayed)
        Assert.Equal(1, (await Next(delayedFrames)).GetProperty("payload").GetInt32())
        Assert.Equal(2, (await Next(readyFrames)).GetProperty("payload").GetInt32())
        Assert.Equal(2, (await Next(delayedFrames)).GetProperty("payload").GetInt32())
        await PumpBarrier(engine)
        Assert.True(session.HostEvents.CanReportIdle)
        Assert.False(replacement.HasFailed)
    }

    @Fact
    public async func ExpiredHostCanBeReplacedBeforeItsTimerCallbackRuns() Task {
        let clock = DeferredTimerClock()
        let process = NewProcess()
        await using let engine = process.OpenEngine(Launch(), clock: clock)
        using let session = engine.OpenSession(CancellationToken.None, publicId: "replace")
        using let first = session.HostEvents.Register(true, true)
        Assert.True(session.TryPublishHostEvent("task_transition", JsonElement.Parse("1")))
        let original = await NextOffer(first)
        let _ = Assert.Throws[InvalidOperationException](() -> session.HostEvents.Register(true, true))
        clock.Advance(TimeSpan.FromSeconds(120))

        using let replacement = session.HostEvents.Register(true, true)
        let replay = await NextOffer(replacement)
        Assert.True(first.HasFailed)
        Assert.Equal(HostEventAcknowledgement.Disconnected, original.State)
        Assert.Equal(SessionHostHandoff.Inactive, original.Handoff())
        Assert.Equal(1, replay.Event.Payload.GetInt32())
        Assert.Equal(SessionHostHandoff.Acknowledged, replay.Handoff())
    }

    @Fact
    public async func PreparationFailureCannotRetireAnOfferThatJustExpired() Task {
        let clock = DeferredTimerClock()
        let process = NewProcess()
        await using let engine = process.OpenEngine(Launch(), clock: clock)
        using let session = engine.OpenSession(CancellationToken.None)
        using let first = session.HostEvents.Register(true, true)
        let depth = Limits.MaxJsonNestingDepth
        let oversized = JsonElement.Parse(String('[', depth) + "0" + String(']', depth), JsonDocumentOptions{MaxDepth: depth})
        Assert.True(session.TryPublishHostEvent("task_transition", oversized))
        let offer = await NextOffer(first)
        clock.AdvanceAfterNextRead(TimeSpan.FromSeconds(120))
        Assert.Equal(SessionHostHandoff.Inactive, offer.Handoff())
        Assert.True(first.HasFailed)
        Assert.False(session.HostEvents.CanReportIdle)
        using let replacement = session.HostEvents.Register(true, true)
        let replay = await NextOffer(replacement)
        Assert.Equal(oversized.GetRawText(), replay.Event.Payload.GetRawText())
    }

    @Fact
    public async func FirstRoutingRetryArmFailurePreservesTheHeadAndEarlierFanout() Task {
        let clock = DeferredTimerClock()
        let process = NewProcess()
        await using let engine = process.OpenEngine(Launch(), clock: clock)
        using let session = engine.OpenSession(CancellationToken.None)
        using let host = session.HostEvents.Register(false)
        using let ready = engine.OpenConnection()
        using let late = engine.OpenConnection()
        using let readyAttachment = ready.AttachSession(session)
        using let lateAttachment = late.AttachSession(session)
        let readyFrames = Capture(ready)
        var rejected = false
        clock.BeforeNextTimerCreation(() -> {
            rejected = true
            throw InvalidOperationException("Routing retry timer unavailable.")
        })
        Assert.True(session.TryPublishHostEvent("task_transition", JsonElement.Parse("1")))
        await PumpBarrier(engine)
        Assert.True(rejected)
        Assert.False(session.HostEvents.CanReportIdle)
        Assert.Equal(1, (await Next(readyFrames)).GetProperty("payload").GetInt32())

        let lateFrames = Capture(late)
        Assert.Equal(1, (await Next(lateFrames)).GetProperty("payload").GetInt32())
        Assert.True(session.TryPublishHostEvent("task_transition", JsonElement.Parse("2")))
        Assert.Equal(2, (await Next(readyFrames)).GetProperty("payload").GetInt32())
        Assert.Equal(2, (await Next(lateFrames)).GetProperty("payload").GetInt32())
    }

    @Theory
    @InlineData(false)
    @InlineData(true)
    public async func ThrowingTimerDisposalDoesNotStrandTheNextEventOrSessionShutdown(closeSession bool) Task {
        let clock = DeferredTimerClock()
        let process = NewProcess()
        await using let engine = process.OpenEngine(Launch(), clock: clock)
        using let session = engine.OpenSession(CancellationToken.None, publicId: "retained", suppressStart: true)
        using let host = session.HostEvents.Register(true)
        using let connection = engine.OpenConnection()
        using let attachment = connection.AttachSession(session)
        var disposals = 0
        // Publishing the head synchronously creates its deadline before the pump can arm a routing retry.
        clock.OnNextInactiveTimerDisposal(() -> {
            let _ = Interlocked.Increment(ref disposals)
            throw InvalidOperationException("Timer disposal failed.")
        })
        Assert.True(session.TryPublishHostEvent("task_transition", JsonElement.Parse("1")))
        await PumpBarrier(engine)
        Assert.Equal(0, Volatile.Read(in disposals))
        if closeSession {
            await session.DisposeAsync().AsTask().WaitAsync(watchdog)
            using let replacement = engine.OpenSession(CancellationToken.None, publicId: "retained")
        } else {
            Assert.True(session.TryPublishHostEvent("task_transition", JsonElement.Parse("2")))
            let frames = Capture(connection)
            Assert.Equal(1, (await Next(frames)).GetProperty("payload").GetInt32())
            Assert.Equal(2, (await Next(frames)).GetProperty("payload").GetInt32())
            await PumpBarrier(engine)
            Assert.True(session.HostEvents.CanReportIdle)
        }
        Assert.Equal(1, Volatile.Read(in disposals))
    }

    @Fact
    public async func RoutingWakeupFailureDoesNotEscapeAttachDetachOrSkipOtherSessions() Task {
        let clock = DeferredTimerClock()
        let process = NewProcess()
        await using let engine = process.OpenEngine(Launch(), clock: clock)
        using let first = engine.OpenSession(CancellationToken.None)
        using let second = engine.OpenSession(CancellationToken.None)
        using let firstHost = first.HostEvents.Register(true)
        using let secondHost = second.HostEvents.Register(true)
        using let connection = engine.OpenConnection()
        using let firstAttachment = connection.AttachSession(first)
        using let secondAttachment = connection.AttachSession(second)
        Assert.True(first.TryPublishHostEvent("task_transition", JsonElement.Parse("1")))
        Assert.True(second.TryPublishHostEvent("task_transition", JsonElement.Parse("2")))
        await PumpBarrier(engine)

        var failures = 0
        let reject Action = () -> {
            failures += 1
            throw InvalidOperationException("Routing wakeup clock failed.")
        }
        using let extra = engine.OpenConnection()
        clock.BeforeNextTimestampRead(reject)
        using let extraAttachment = extra.AttachSession(first)
        Assert.True(extra.IsAttached(extraAttachment))
        clock.BeforeNextTimestampRead(reject)
        extraAttachment.Dispose()
        Assert.False(extra.IsAttached(extraAttachment))

        clock.BeforeNextTimestampRead(reject)
        let frames = Capture(connection)
        let delivered = (await Next(frames)).GetProperty("payload").GetInt32()
        Assert.Equal(3, failures)
        first.HostEvents.RoutingChanged()
        second.HostEvents.RoutingChanged()
        Assert.Equal(3 - delivered, (await Next(frames)).GetProperty("payload").GetInt32())
    }

    @Theory
    @InlineData(false)
    @InlineData(true)
    public async func WatchdogTimerFailureFencesTheRegistrationAndRetainsPendingEvents(failOnRearm bool) Task {
        let clock = DeferredTimerClock()
        let process = NewProcess()
        await using let engine = process.OpenEngine(Launch(), clock: clock)
        using let session = engine.OpenSession(CancellationToken.None)
        using let connection = engine.OpenConnection()
        using let attachment = connection.AttachSession(session)
        let frames = Capture(connection)
        using let host = session.HostEvents.Register(true, true)
        var rejected = false
        let reject Action = () -> {
            rejected = true
            throw InvalidOperationException("Watchdog timer unavailable.")
        }
        if !failOnRearm { clock.BeforeNextTimerCreation(reject) }
        Assert.True(session.TryPublishHostEvent("task_transition", JsonElement.Parse("1")))
        if failOnRearm {
            let original = await NextOffer(host)
            clock.BeforeNextTimerChange(reject)
            clock.AdvanceTimers(Limits.SessionHostEventDeliveryDeadline)
            Assert.Equal(HostEventAcknowledgement.Disconnected, original.State)
            Assert.Equal(SessionHostHandoff.Inactive, original.Handoff())
        }
        Assert.True(rejected)
        Assert.True(host.HasFailed)
        Assert.False(session.HostEvents.CanReportIdle)
        Assert.True(session.TryPublishHostEvent("task_transition", JsonElement.Parse("2")))
        using let replacement = session.HostEvents.Register(true, true)
        for value in []int32{1, 2} {
            let replay = await NextOffer(replacement)
            Assert.Equal(SessionHostHandoff.Acknowledged, replay.Handoff())
            Assert.Equal(value, (await Next(frames)).GetProperty("payload").GetInt32())
        }
        Assert.True(session.HostEvents.CanReportIdle)
    }

    @Fact
    public async func EngineRetainsAbandonedConnectionsOnlyWhileTheirWritersAreActive() Task {
        let process = NewProcess()
        await using let engine = process.OpenEngine(Launch())
        let (finished, released) = AbandonConnectionWithWriter(engine)
        Assert.True(finished.Complete())
        await finished.Completion.WaitAsync(watchdog)
        await AssertConnectionCollected(released)

        let (writer, retained) = AbandonConnectionWithWriter(engine)
        GC.Collect()
        GC.WaitForPendingFinalizers()
        GC.Collect()
        Assert.True(retained.IsAlive)
        await engine.DisposeAsync().AsTask().WaitAsync(watchdog)
        Assert.True(writer.Completion.IsCanceled)
    }

    @MethodImpl(MethodImplOptions.NoInlining)
    private func AbandonConnectionWithWriter(engine EngineScope) (OutboundFrameWriter, WeakReference) {
        let connection = engine.OpenConnection()
        let writer = connection.StartWriter(IdentityEncoder(), InProcessFrameSink(_ -> {}), UnexpectedFatal)
        return (writer, WeakReference(connection))
    }

    private async func AssertConnectionCollected(weak WeakReference) Task {
        using let timeout = CancellationTokenSource(watchdog)
        while weak.IsAlive {
            GC.Collect()
            if weak.IsAlive { await Task.Delay(TimeSpan.FromMilliseconds(10), timeout.Token) }
        }
    }

    @Fact
    public async func PendingFanoutDoesNotOwnDisposedRecipients() Task {
        let process = NewProcess()
        await using let engine = process.OpenEngine(Launch())
        using let session = engine.OpenSession(CancellationToken.None, publicId: "weak")
        using let notReady = engine.OpenConnection()
        using let pendingAttachment = notReady.AttachSession(session)
        using let host = session.HostEvents.Register(false, true)
        Assert.True(session.TryPublishHostEvent("task_transition", JsonElement.Parse("1")))
        let offer = await NextOffer(host)
        let retired = await TestLiveness.RunDedicated[WeakReference](() ->
            HandOffToRetiredConnection(engine, session, offer)).WaitAsync(watchdog)
        await AssertConnectionCollected(retired)
        Assert.False(session.HostEvents.CanReportIdle)
        let available = Capture(notReady)
        Assert.Equal(SessionHostHandoff.Acknowledged, offer.Handoff())
        Assert.Equal(1, (await Next(available)).GetProperty("payload").GetInt32())
    }

    @Theory
    @InlineData(false, 1L)
    @InlineData(true, 1L)
    @InlineData(false, 2000L)
    public async func AutomaticDeliveryRechecksAfterWriterlessConnectionIsCollected(bounded bool, quantumMilliseconds int64) Task {
        let clock = QuantizedTimerClock(quantumMilliseconds)
        let process = NewProcess()
        await using let engine = process.OpenEngine(Launch(), clock: clock)
        using let session = engine.OpenSession(CancellationToken.None)
        using let registration = session.HostEvents.Register(bounded)
        using let ready = engine.OpenConnection()
        let frames = Capture(ready)
        using let readyAttachment = ready.AttachSession(session)
        let weak = await TestLiveness.RunDedicated[WeakReference](() ->
            WaitForWriterOnWeakConnection(engine, session, clock.PositiveArm.Task)).WaitAsync(watchdog)
        if quantumMilliseconds > 1000 { Assert.InRange(clock.Deliveries, 1, 24) }
        Assert.Equal(1, (await Next(frames)).GetProperty("payload").GetInt32())
        GC.Collect()
        GC.WaitForPendingFinalizers()
        GC.Collect()
        Assert.False(weak.IsAlive)
        Assert.True(session.TryPublishHostEvent("task_transition", JsonElement.Parse("2")))
        clock.Inner.Advance(TimeSpan.FromMilliseconds(Math.Max(1000L, quantumMilliseconds)))
        Assert.Equal(2, (await Next(frames)).GetProperty("payload").GetInt32())
        await PumpBarrier(engine)
        Assert.True(session.HostEvents.CanReportIdle)
        Assert.False(registration.HasFailed)
    }

    @MethodImpl(MethodImplOptions.NoInlining)
    private func WaitForWriterOnWeakConnection(engine EngineScope, session SessionScope, rearmed Task) WeakReference {
        let connection = engine.OpenConnection()
        let _ = connection.AttachSession(session)
        Assert.True(session.TryPublishHostEvent("task_transition", JsonElement.Parse("1")))
        rearmed.WaitAsync(watchdog).GetAwaiter().GetResult()
        PumpBarrier(engine).WaitAsync(watchdog).GetAwaiter().GetResult()
        Assert.False(session.HostEvents.CanReportIdle)
        let weak = WeakReference(connection)
        GC.KeepAlive(connection)
        return weak
    }

    @Theory
    @InlineData(false)
    @InlineData(true)
    public async func RoutingRetryRearmFailureLeavesThePendingEventDeliverable(earlyFire bool) Task {
        let clock = DeferredTimerClock()
        let process = NewProcess()
        await using let engine = process.OpenEngine(Launch(), clock: clock)
        using let session = engine.OpenSession(CancellationToken.None)
        using let host = session.HostEvents.Register(false)
        using let connection = engine.OpenConnection()
        using let attachment = connection.AttachSession(session)
        Assert.True(session.TryPublishHostEvent("task_transition", JsonElement.Parse("1")))
        await PumpBarrier(engine)

        var rejected = false
        let reject Action = () -> {
            rejected = true
            throw InvalidOperationException("Routing retry timer unavailable.")
        }
        let interval = TimeSpan.FromSeconds(1)
        if earlyFire {
            clock.BeforeNextTimerChange(reject)
        } else {
            clock.BeforeNextTimerCreation(reject)
            clock.Advance(interval)
        }
        clock.AdvanceTimers(interval)
        Assert.True(rejected)
        Assert.False(session.HostEvents.CanReportIdle)

        var armed = false
        clock.BeforeNextTimerCreation(() -> { armed = true })
        session.HostEvents.RoutingChanged()
        await PumpBarrier(engine)
        Assert.True(armed)

        let frames = Capture(connection)
        Assert.Equal(1, (await Next(frames)).GetProperty("payload").GetInt32())
        await PumpBarrier(engine)
        Assert.True(session.HostEvents.CanReportIdle)
        Assert.False(host.HasFailed)
    }

    @MethodImpl(MethodImplOptions.NoInlining)
    private func HandOffToRetiredConnection(engine EngineScope, session SessionScope, offer SessionHostDelivery) WeakReference {
        using let connection = engine.OpenConnection()
        using let attachment = connection.AttachSession(session)
        let wrote = TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously)
        let _ = connection.StartWriter(IdentityEncoder(), InProcessFrameSink(_ -> wrote.SetResult()), UnexpectedFatal)
        Assert.Equal(SessionHostHandoff.WaitingForWriter, offer.Handoff())
        wrote.Task.WaitAsync(watchdog).GetAwaiter().GetResult()
        // Only test retention by the pending offer, not by the engine's active connection drain.
        connection.Tasks.ShutdownAsync(watchdog).GetAwaiter().GetResult()
        return WeakReference(connection)
    }

    @Fact
    public async func RouterContentionCannotCommitAnExpiredEventEvenIfTheTimerHasNotRun() Task {
        let clock = DeferredTimerClock()
        let process = NewProcess()
        await using let engine = process.OpenEngine(Launch(), clock: clock)
        using let connection = engine.OpenConnection()
        let frames = Capture(connection)
        using let session = engine.OpenSession(CancellationToken.None, publicId: "contended")
        using let attachment = connection.AttachSession(session)
        using let host = session.HostEvents.Register(true, true)
        Assert.True(session.TryPublishHostEvent("task_transition", JsonElement.Parse("1")))
        let offer = await NextOffer(host)
        let inFlight = BeginContendedHandoff(engine, offer, clock, () -> clock.Advance(TimeSpan.FromSeconds(120)))
        Assert.Equal(SessionHostHandoff.Inactive, await inFlight.WaitAsync(watchdog))
        Assert.True(host.HasFailed)
        Assert.False(session.HostEvents.CanReportIdle)
        Assert.True(process.HostEvents.TryPublish(HostEvent("file_watch", JsonElement.Parse("2"))))
        Assert.Equal(2, (await Next(frames)).GetProperty("payload").GetInt32())
        using let replacement = session.HostEvents.Register(true)
        Assert.Equal(1, (await Next(frames)).GetProperty("payload").GetInt32())
    }

    @Fact
    public async func CancellationAfterOfferClosesDeliveryWithoutFailingTheHost() Task {
        let clock = DeferredTimerClock()
        let process = NewProcess()
        await using let engine = process.OpenEngine(Launch(), clock: clock)
        using let caller = CancellationTokenSource()
        using let connection = engine.OpenConnection()
        let frames = Capture(connection)
        using let session = engine.OpenSession(caller.Token, publicId: "cancel")
        using let attachment = connection.AttachSession(session)
        using let host = session.HostEvents.Register(true, true)
        Assert.True(session.TryPublishHostEvent("task_transition", JsonElement.Parse("1")))
        let offer = await NextOffer(host)
        let pending = BeginContendedHandoff(engine, offer, clock, () -> caller.Cancel())
        Assert.Equal(SessionHostHandoff.Inactive, await pending.WaitAsync(watchdog))
        Assert.Equal(HostEventAcknowledgement.Disconnected, offer.State)
        Assert.False(host.HasFailed)
        Assert.False(session.HostEvents.CanReportIdle)
        Assert.False(session.TryPublishHostEvent("task_transition", JsonElement.Parse("2")))
        let _ = Assert.Throws[ObjectDisposedException](() -> session.HostEvents.Register(true, true))
        await host.Offers!!.Completion.WaitAsync(watchdog)
        Assert.True(process.HostEvents.TryPublish(HostEvent("file_watch", JsonElement.Parse("3"))))
        Assert.Equal(3, (await Next(frames)).GetProperty("payload").GetInt32())
    }

    private func BeginContendedHandoff(engine EngineScope, offer SessionHostDelivery, clock DeferredTimerClock,
                                       whileRoutingBlocked Action) Task[SessionHostHandoff] {
        lock engine.SessionGate {
            let admitted = clock.ObserveTimestamp()
            let pending = TestLiveness.RunDedicated[SessionHostHandoff](() -> offer.Handoff())
            admitted.WaitAsync(watchdog).GetAwaiter().GetResult()
            whileRoutingBlocked()
            return pending
        }
    }

    private func NextOffer(host SessionHostRegistration) Task[SessionHostDelivery] ->
        host.Offers!!.ReadAsync().AsTask().WaitAsync(watchdog)

    private func NewProcess() ProcessScope -> ProcessScope(HostScopeFixture.CreateRegistry())

    private async func PumpBarrier(engine EngineScope) Task {
        using let _ = engine.HostEvents.EnterOrigin()
        let completed = TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously)
        Assert.True(engine.HostEvents.TryPost(() -> completed.SetResult()))
        await completed.Task.WaitAsync(watchdog)
    }

    private func Capture(connection ConnectionScope) ChannelReader[ReadOnlyMemory[uint8]] {
        let channel = Channel.CreateUnbounded[ReadOnlyMemory[uint8]]()
        let _ = connection.StartWriter(IdentityEncoder(), InProcessFrameSink(frame -> {
            let _ = channel.Writer.TryWrite(frame)
        }), UnexpectedFatal)
        return channel.Reader
    }

    private async func Next(frames ChannelReader[ReadOnlyMemory[uint8]]) Task[JsonElement] {
        let frame = await frames.ReadAsync().AsTask().WaitAsync(watchdog)
        let notification = Assert.IsType[Notification](JsonRpcClassifier.Classify(frame))
        using let message = notification.Message
        Assert.Equal("host.event", notification.Method)
        return message.Parameters.Value.Clone()
    }

    private func MalformedUtf8Payload() JsonElement ->
        JsonElement.Parse(ReadOnlyMemory[uint8]([]uint8{0x22, 0xff, 0x22}).Span)

    private func UnexpectedFatal(ex Exception) {
        throw InvalidOperationException("Unexpected transport fault.", ex)
    }

    private func Launch() LaunchConfiguration -> LaunchConfiguration()

    private class BlockingDeliveryWriter(timeout TimeSpan) : System.IO.TextWriter {
        internal let Started TaskCompletionSource = TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously)
        internal let Release TaskCompletionSource = TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously)
        public override prop Encoding Encoding -> Encoding.UTF8

        public override func Write(message string?) {
            if message?.Contains("Delivery failed.", StringComparison.Ordinal) == true {
                let _ = Started.TrySetResult()
                Release.Task.WaitAsync(timeout).GetAwaiter().GetResult()
            }
        }
    }

    private class DeliveryProbeListener(prefix string, onRecord Action) : TraceListener {
        public override func Write(message string?) { }
        public override func WriteLine(message string?) { }

        public override func TraceEvent(cache TraceEventCache?, source string, eventType TraceEventType, id int32, message string?) {
            if message?.StartsWith(prefix + ":", StringComparison.Ordinal) == true { onRecord() }
        }
    }

    private class ClassifyingTransport : IRawContractRpcTransport {
        private var handle Func[JsonElement, ReadOnlyMemory[uint8], CancellationToken, Task[JsonElement]]? = nil

        public func RegisterRaw(method string, sessionId string?,
                                callback Func[JsonElement, ReadOnlyMemory[uint8], CancellationToken, Task[JsonElement]]) {
            Assert.Equal("host.event", method)
            Assert.Null(sessionId)
            handle = callback
        }

        public func Register(method string, sessionId string?, callback Func[JsonElement, CancellationToken, Task[JsonElement]]) {
            throw NotSupportedException()
        }

        public func RequestAsync(id string, method string, parameters JsonElement) Task[JsonElement] {
            throw NotSupportedException()
        }

        public func Notify(method string, parameters JsonElement) { throw NotSupportedException() }

        internal func DispatchAsync(message JsonRpcMessage) Task[JsonElement] ->
            handle!!.Invoke(message.Parameters.Value, message.RawParametersUtf8, CancellationToken.None)
    }

    private class RecordingHostHandler : IHostHandler {
        internal prop Payload JsonElement
        internal prop ConnectionId int64?
        internal prop Kind string?

        public func EventAsync(parameters HostEventParams, token CancellationToken) Task {
            Payload = parameters.Payload
            ConnectionId = parameters.Scope?.ConnectionId
            Kind = parameters.Kind?.Value
            return Task.CompletedTask
        }
    }

    private class IdentityEncoder : IFrameEncoder {
        public func Encode(body ReadOnlyMemory[uint8]) ReadOnlyMemory[uint8] -> body
    }

    internal class RejectFrameMemory : MemoryManager[uint8] {
        internal let Failure InvalidDataException = InvalidDataException("Unable to read the frame body.")
        internal prop Body ReadOnlyMemory[uint8] -> CreateMemory(1)
        public override func GetSpan() Span[uint8] { throw Failure }
        public override func Pin(elementIndex int32 = 0) MemoryHandle { throw NotSupportedException() }
        public override func Unpin() {}
        protected override func Dispose(disposing bool) {}
    }

    internal class GatedFailureFlushSink(beforeFlush Action, timeout TimeSpan) : IOutboundFrameSink {
        internal let FlushStarted TaskCompletionSource[CancellationToken] =
            TaskCompletionSource[CancellationToken](TaskCreationOptions.RunContinuationsAsynchronously)
        internal let ReleaseFlush TaskCompletionSource = TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously)
        internal var Flushed bool = false

        public func WriteFrameAsync(frame ReadOnlyMemory[uint8], cancellationToken CancellationToken) ValueTask {
            cancellationToken.ThrowIfCancellationRequested()
            beforeFlush()
            return ValueTask.CompletedTask
        }

        public async func FlushAsync(cancellationToken CancellationToken) ValueTask {
            FlushStarted.SetResult(cancellationToken)
            await ReleaseFlush.Task.WaitAsync(timeout, cancellationToken).ConfigureAwait(false)
            Flushed = true
        }
    }

    private class DeferredTimerClock : TimeProvider {
        private class InterceptedTimer(inner ITimer, beforeChange Action, afterDispose Action?) : ITimer {
            public func Change(dueTime TimeSpan, period TimeSpan) bool {
                beforeChange()
                return inner.Change(dueTime, period)
            }
            public func Dispose() {
                inner.Dispose()
                afterDispose?.Invoke()
            }
            public func DisposeAsync() ValueTask -> inner.DisposeAsync()
        }

        private let time ManualTimeProvider = ManualTimeProvider()
        private let timers ManualTimeProvider = ManualTimeProvider()
        private var observation TaskCompletionSource? = nil
        private var afterRead Action? = nil
        private var beforeTimerCreation Action? = nil
        private var beforeTimerChange Action? = nil
        private var afterNextInactiveTimerDisposal Action? = nil

        public override prop TimestampFrequency int64 -> time.TimestampFrequency
        public override func GetTimestamp() int64 {
            let timestamp = time.GetTimestamp()
            let _ = Volatile.Read(in observation)?.TrySetResult()
            Interlocked.Exchange[Action?](ref afterRead, nil)?.Invoke()
            return timestamp
        }

        public override func CreateTimer(callback TimerCallback, state object?, dueTime TimeSpan, period TimeSpan) ITimer {
            Interlocked.Exchange[Action?](ref beforeTimerCreation, nil)?.Invoke()
            let timer = timers.CreateTimer(callback, state, dueTime, period)
            // BudgetDeadline creates an inactive timer and arms it with Change; BCL waits create it already armed.
            let afterDispose = if dueTime == Timeout.InfiniteTimeSpan && period == Timeout.InfiniteTimeSpan {
                Interlocked.Exchange[Action?](ref afterNextInactiveTimerDisposal, nil)
            } else { nil }
            return InterceptedTimer(timer, () -> Interlocked.Exchange[Action?](ref beforeTimerChange, nil)?.Invoke(), afterDispose)
        }
        internal func ObserveTimestamp() Task {
            let next = TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously)
            Volatile.Write(ref observation, next)
            return next.Task
        }
        internal func Advance(delta TimeSpan) -> time.Advance(delta)
        internal func BeforeNextTimestampRead(action Action) -> Volatile.Write(ref afterRead, action)
        internal func AdvanceAfterNextRead(delta TimeSpan) -> BeforeNextTimestampRead(() -> Advance(delta))
        internal func BeforeNextTimerCreation(action Action) -> Volatile.Write(ref beforeTimerCreation, action)
        internal func BeforeNextTimerChange(action Action) -> Volatile.Write(ref beforeTimerChange, action)
        internal func OnNextInactiveTimerDisposal(action Action) -> Volatile.Write(ref afterNextInactiveTimerDisposal, action)
        internal func AdvanceTimers(delta TimeSpan) -> timers.Advance(delta)
    }

    private class NeverDrains : IOutboundFrameSink {
        internal let Started TaskCompletionSource = TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously)
        public func WriteFrameAsync(frame ReadOnlyMemory[uint8], cancellationToken CancellationToken) ValueTask {
            Started.SetResult()
            return ValueTask(Task.Delay(Timeout.InfiniteTimeSpan, cancellationToken))
        }
        public func FlushAsync(cancellationToken CancellationToken) ValueTask -> ValueTask.CompletedTask
    }
}
