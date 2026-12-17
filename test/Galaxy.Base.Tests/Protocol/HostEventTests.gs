package Galaxy.Base.Tests.Protocol

import Galaxy.Base.Protocol
import Galaxy.Base.Time
import Galaxy.Runtime
import Galaxy.Runtime.Core
import System
import System.Text.Json
import System.Threading
import System.Threading.Channels
import System.Threading.Tasks
import Xunit

public class HostEventTests {
    private let watchdog TimeSpan = TimeSpan.FromSeconds(15)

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
        using let aSession = first.OpenSession(CancellationToken.None, "same")
        using let bSession = isolated.OpenSession(CancellationToken.None, "same")
        using let aAttachment = a.AttachSession(aSession)
        using let bAttachment = b.AttachSession(bSession)
        using let aHost = aSession.HostEvents.Register(false)
        using let bHost = bSession.HostEvents.Register(false)

        Assert.True(aSession.TryPublishHostEvent("task_transition", JsonElement.Parse("1")))
        {
            using let origin = isolated.HostEvents.EnterOrigin()
            await Task.Yield()
            Assert.False(aSession.TryPublishHostEvent("task_transition", JsonElement.Parse("99")))
            Assert.True(bSession.TryPublishHostEvent("task_transition", JsonElement.Parse("2")))
        }
        Assert.Null(RuntimeContext.HostEventIsolationId.Current)
        Assert.True(process.HostEvents.TryPublish(HostEvent("feature_flag_changed", JsonElement.Parse("3"))))
        Assert.Equal(1, (await Next(aFrames)).GetProperty("payload").GetInt32())
        Assert.Equal(2, (await Next(bFrames)).GetProperty("payload").GetInt32())
        Assert.Equal("global", (await Next(aFrames)).GetProperty("scope").GetProperty("type").GetString())
        Assert.Equal(3, (await Next(bFrames)).GetProperty("payload").GetInt32())
        Assert.Equal(3, (await Next(spectatorFrames)).GetProperty("payload").GetInt32())

        await using let third = process.OpenEngine(Launch())
        Assert.True(process.HostEvents.TryPublish(HostEvent("feature_flag_changed", JsonElement.Parse("4"))))
        {
            using let origin = isolated.HostEvents.EnterOrigin()
            Assert.True(process.HostEvents.TryPublish(HostEvent("feature_flag_changed", JsonElement.Parse("5"))))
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
        await using let embedder = process.OpenEngine(Launch(), nil, true)
        using let a = standalone.OpenConnection()
        using let b = standalone.OpenConnection()
        using let c = embedder.OpenConnection()
        let aFrames = Capture(a)
        let bFrames = Capture(b)
        let cFrames = Capture(c)
        Assert.True(process.HostEvents.TryPublish(HostEvent("file_watch", JsonElement.Parse("42"), nil, a)))
        Assert.True(process.HostEvents.TryPublish(HostEvent("log", JsonElement.Parse("\"record\""))))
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
        let record = await embedder.HostEvents.LogRecords!!.ReadAsync().AsTask().WaitAsync(watchdog)
        Assert.Equal("log", record.Kind)
        Assert.Equal("record", record.Payload.GetString())
    }

    @Fact
    public async func PairingNotificationsRequireTheirOwningConnectionAndPreserveClientInfoRules() Task {
        let process = NewProcess()
        await using let engine = process.OpenEngine(Launch())
        using let connection = engine.OpenConnection()
        let frames = Capture(connection)
        let request = JsonElement.Parse("{\"pairingId\":\"p\",\"requestId\":\"r\",\"clientName\":\"client\",\"remoteAddress\":\"localhost\"}")
        let _ = Assert.Throws[ArgumentException](() -> { let _ = HostEvent("ahp_pairing_request", request) })
        let _ = Assert.Throws[ArgumentException](() -> { let _ = HostEvent("remote_pairing_request", request, nil, connection) })
        Assert.True(process.HostEvents.TryPublish(HostEvent("ahp_pairing_request", request, nil, connection)))
        let sent = await Next(frames)
        Assert.Equal(connection.ConnectionId, sent.GetProperty("scope").GetProperty("connectionId").GetUInt32())
        Assert.False(sent.GetProperty("payload").TryGetProperty("clientInfo", out _))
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
    public async func BlockedSubscriberDoesNotBlockProducersAndTimeoutReplaysInOrder() Task {
        let clock = ManualTimeProvider()
        let process = NewProcess()
        await using let engine = process.OpenEngine(Launch(), clock)
        using let connection = engine.OpenConnection()
        let frames = Capture(connection)
        using let session = engine.OpenSession(CancellationToken.None, "session")
        using let subscription = connection.AttachSession(session)
        using let release = ManualResetEventSlim(false)
        let waiting = TaskCompletionSource[SessionHostDelivery](TaskCreationOptions.RunContinuationsAsynchronously)
        using let firstHost = session.HostEvents.Register(true, delivery -> {
            waiting.SetResult(delivery)
            release.Wait()
        })
        try {
            Assert.True(session.TryPublishHostEvent("task_transition", JsonElement.Parse("1")))
            let first = await waiting.Task.WaitAsync(watchdog)
            Assert.True(session.TryPublishHostEvent("task_transition", JsonElement.Parse("2")))
            Assert.True(process.HostEvents.TryPublish(HostEvent("file_watch", JsonElement.Parse("3"))))
            clock.Advance(TimeSpan.FromSeconds(119.999))
            Assert.False(firstHost.HasFailed)
            Assert.Equal(HostEventAcknowledgement.Pending, first.State)
            clock.Advance(TimeSpan.FromMilliseconds(1))
            Assert.Equal(HostEventAcknowledgement.Disconnected, first.State)
            Assert.True(firstHost.HasFailed)
            Assert.False(first.TryAccept())
            Assert.False(first.TryHandoff())
            Assert.False(session.HostEvents.CanReportIdle)
            Assert.True(session.TryPublishHostEvent("task_transition", JsonElement.Parse("4")))

            using let replacement = session.HostEvents.Register(true)
            Assert.False(first.TryHandoff())
            Assert.False(session.HostEvents.CanReportIdle)
            release.Set()
            Assert.Equal(3, (await Next(frames)).GetProperty("payload").GetInt32())
            for expected in []int32{1, 2, 4} {
                let replay = await Next(frames)
                Assert.Equal(expected, replay.GetProperty("payload").GetInt32())
                Assert.Equal("session", replay.GetProperty("scope").GetProperty("type").GetString())
                Assert.Equal("session", replay.GetProperty("scope").GetProperty("sessionId").GetString())
            }
            await PumpBarrier(engine)
            Assert.False(replacement.HasFailed)
            Assert.True(session.HostEvents.CanReportIdle)
        } finally {
            release.Set()
        }
    }

    @Fact
    public async func DeadlineEndsAtWriterHandoffNotClientDrain() Task {
        let clock = ManualTimeProvider()
        let process = NewProcess()
        await using let engine = process.OpenEngine(Launch(), clock)
        using let connection = engine.OpenConnection()
        let sink = NeverDrains()
        let writer = connection.StartWriter(IdentityEncoder(), sink, UnexpectedFatal)
        using let session = engine.OpenSession(CancellationToken.None, "deadline")
        using let subscription = connection.AttachSession(session)
        let awaiting = TaskCompletionSource[SessionHostDelivery](TaskCreationOptions.RunContinuationsAsynchronously)
        using let host = session.HostEvents.Register(true, delivery -> awaiting.SetResult(delivery))
        Assert.True(session.TryPublishHostEvent("callback_progress", JsonElement.Parse("1")))
        let offered = await awaiting.Task.WaitAsync(watchdog)
        Assert.True(offered.TryAccept())
        clock.Advance(TimeSpan.FromSeconds(119))
        Assert.False(host.HasFailed)
        Assert.True(offered.TryHandoff())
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
        await using let engine = process.OpenEngine(Launch(), clock)
        using let session = engine.OpenSession(CancellationToken.None, "bounded")
        let initial = TaskCompletionSource[SessionHostDelivery](TaskCreationOptions.RunContinuationsAsynchronously)
        using let bounded = session.HostEvents.Register(true, delivery -> initial.SetResult(delivery))
        Assert.True(session.TryPublishHostEvent("callback_progress", JsonElement.Parse("1")))
        let accepted = await initial.Task.WaitAsync(watchdog)
        Assert.True(accepted.TryAccept())
        clock.Advance(TimeSpan.FromSeconds(120))
        Assert.True(bounded.HasFailed)
        Assert.False(accepted.TryHandoff())
        Assert.Equal(HostEventAcknowledgement.Accepted, accepted.State)
        Assert.False(session.HostEvents.CanReportIdle)

        let replayed = TaskCompletionSource[SessionHostDelivery](TaskCreationOptions.RunContinuationsAsynchronously)
        using let unbounded = session.HostEvents.Register(false, delivery -> replayed.SetResult(delivery))
        let replay = await replayed.Task.WaitAsync(watchdog)
        clock.Advance(TimeSpan.FromHours(1))
        Assert.False(unbounded.HasFailed)
        Assert.True(replay.TryHandoff())
        Assert.True(session.HostEvents.CanReportIdle)
    }

    private func NewProcess() ProcessScope -> ProcessScope(FeatureRegistrationCatalog.CreateRegistry())

    private async func PumpBarrier(engine EngineScope) Task {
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

    private func UnexpectedFatal(ex Exception) {
        throw InvalidOperationException("Unexpected transport fault.", ex)
    }

    private class Launch : ILaunchConfiguration {
        public prop DataDirectory string -> "/"
    }

    private class IdentityEncoder : IFrameEncoder {
        public func Encode(body ReadOnlyMemory[uint8]) ReadOnlyMemory[uint8] -> body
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
