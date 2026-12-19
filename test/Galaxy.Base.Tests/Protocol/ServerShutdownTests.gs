package Galaxy.Base.Tests.Protocol

import Galaxy.Base.Configuration
import Galaxy.Base.Protocol
import Galaxy.Base.Time
import Galaxy.Runtime.Core
import System
import System.Collections.Concurrent
import System.IO.Pipelines
import System.Text
import System.Text.Json
import System.Threading
import System.Threading.Channels
import System.Threading.Tasks
import Xunit

public class ServerShutdownTests {
    private let watchdog TimeSpan = TimeSpan.FromSeconds(3)

    @Fact
    public async func InProcessShutdownCoalescesForceAndKeepsTheHostAlive() Task {
        let host = RecordingHost()
        let process = ProcessScope(HostScopeFixture.CreateRegistry(host))
        using let engine = process.OpenEngine(LaunchConfiguration(dataDirectory: AppContext.BaseDirectory), clock: ManualTimeProvider())
        var disposals = 0
        using let session = engine.OpenSession(CancellationToken.None, publicId: "session", disposeResource: (kind, _) -> {
            Assert.Equal(SessionShutdownKind.ServerShutdown, kind)
            let _ = Interlocked.Increment(ref disposals)
            return Task.CompletedTask
        })
        let replies = Channel.CreateUnbounded[JsonElement]()
        let connection = process.ConnectionOpenTracked(engine.ServerId, bytes -> {
            let text = Encoding.UTF8.GetString(bytes.Span)
            let _ = replies.Writer.TryWrite(JsonElement.Parse(text.Substring(text.IndexOf("\r\n\r\n", StringComparison.Ordinal) + 4)))
        })
        Assert.NotEqual(0U, connection)
        try {
            await SendTrackedAsync(process, connection, RequestBody(1, "connect"))
            Assert.True((await replies.Reader.ReadAsync().AsTask().WaitAsync(watchdog)).GetProperty("result").GetProperty("ok").GetBoolean())
            await SendTrackedAsync(process, connection, RequestBody(2, "runtime.shutdown"))
            await host.Preparing.Task.WaitAsync(watchdog)
            await SendTrackedAsync(process, connection, RequestBody(3, "runtime.shutdown", "{\"force\":true}"))
            await host.SecondAuthorization.Task.WaitAsync(watchdog)

            await SendTrackedAsync(process, connection, RequestBody(4, "status.get"))
            let status = await replies.Reader.ReadAsync().AsTask().WaitAsync(watchdog)
            Assert.Equal(4, status.GetProperty("id").GetInt32())
            let _ = status.GetProperty("result").GetProperty("version")
            await SendTrackedAsync(process, connection, RequestBody(5, "ping"))
            let ping = await replies.Reader.ReadAsync().AsTask().WaitAsync(watchdog)
            Assert.Equal(5, ping.GetProperty("id").GetInt32())
            Assert.Equal(-32000, ping.GetProperty("error").GetProperty("code").GetInt32())
            Assert.False(engine.Shutdown.ReplyFlushed.IsCompleted)

            host.ReleasePreparation.SetResult()
            let first = await replies.Reader.ReadAsync().AsTask().WaitAsync(watchdog)
            let second = await replies.Reader.ReadAsync().AsTask().WaitAsync(watchdog)
            Assert.NotEqual(first.GetProperty("id").GetInt32(), second.GetProperty("id").GetInt32())
            Assert.Equal("{}", first.GetProperty("result").GetRawText())
            Assert.Equal("{}", second.GetProperty("result").GetRawText())
            await engine.Shutdown.ReplyFlushed.WaitAsync(watchdog)
            Assert.Equal(1, Volatile.Read(in disposals))
            Assert.True(await process.ServerShutdownAsync(engine.ServerId).WaitAsync(watchdog))
            Assert.Same(engine, process.FindServer(engine.ServerId))
            Assert.True(await process.ConnectionCloseAndWaitAsync(connection, 1000U).WaitAsync(watchdog))
            await host.Closed.Task.WaitAsync(watchdog)
            Assert.True(await process.HostShutdownAsync(engine.ServerId).WaitAsync(watchdog))
            Assert.False(await process.HostShutdownAsync(engine.ServerId).WaitAsync(watchdog))
            Assert.Equal([]string{"authorize", "prepare", "authorize", "shutdown", "closed", "finalize"}, host.Calls.ToArray())
        } finally {
            let _ = host.ReleasePreparation.TrySetResult()
        }
    }

    @Fact
    public async func ShutdownReportsTheFirstFailureInOrdinalOrderAndRetriesUnfinishedSessions() Task {
        let process = ProcessScope(HostScopeFixture.CreateRegistry())
        using let engine = process.OpenEngine(LaunchConfiguration(), clock: ManualTimeProvider())
        using let connection = engine.OpenConnection()
        let pending = Channel.CreateUnbounded[JsonElement]()
        let calls = ConcurrentQueue[string]()
        var fail = true
        using let last = engine.OpenSession(CancellationToken.None, publicId: "z", disposeResource: (_, _) -> {
            calls.Enqueue("z")
            return Task.CompletedTask
        })
        using let second = engine.OpenSession(CancellationToken.None, publicId: "b", disposeResource: (_, _) -> {
            calls.Enqueue("b")
            return fail ? Task.FromException(InvalidOperationException("second failure")) : Task.CompletedTask
        })
        using let first = engine.OpenSession(CancellationToken.None, publicId: "a", disposeResource: (_, _) -> {
            calls.Enqueue("a")
            return fail ? Task.FromException(InvalidOperationException("first failure")) : Task.CompletedTask
        })
        let pipe = Pipe()
        let flushStarted = Signal()
        let releaseFlush = Signal()
        let sink = GatedSink((frame ReadOnlyMemory[uint8]) -> {
            let _ = pending.Writer.TryWrite(JsonElement.Parse(frame.Span))
        }, flushStarted, releaseFlush)
        let serving = connection.RunFramedAsync(pipe.Reader, FramingKind.Ndjson, sink, engine.Clock, () -> {}, CancellationToken.None)
        try {
            let _ = await pipe.Writer.WriteAsync(Encoding.UTF8.GetBytes(RequestBody(1, "runtime.shutdown") + "\n")).AsTask().WaitAsync(watchdog)
            let failure = (await pending.Reader.ReadAsync().AsTask().WaitAsync(watchdog)).GetProperty("error")
            Assert.Equal(-32603, failure.GetProperty("code").GetInt32())
            Assert.Contains("first failure", failure.GetProperty("message").GetString()!!)
            Assert.Equal([]string{"a", "b", "z"}, calls.ToArray())
            Assert.False(engine.Shutdown.ReplyFlushed.IsCompleted)

            fail = false
            let _ = await pipe.Writer.WriteAsync(Encoding.UTF8.GetBytes(RequestBody(2, "runtime.shutdown") + "\n")).AsTask().WaitAsync(watchdog)
            Assert.Equal("{}", (await pending.Reader.ReadAsync().AsTask().WaitAsync(watchdog)).GetProperty("result").GetRawText())
            await flushStarted.Task.WaitAsync(watchdog)
            Assert.False(engine.Shutdown.ReplyFlushed.IsCompleted)
            releaseFlush.SetResult()
            await engine.Shutdown.ReplyFlushed.WaitAsync(watchdog)
            Assert.Equal([]string{"a", "b", "z", "a", "b"}, calls.ToArray())
        } finally {
            let _ = releaseFlush.TrySetResult()
            pipe.Writer.Complete()
            await serving.WaitAsync(watchdog)
        }
    }

    @Fact
    public async func ServerShutdownCancelsAtThirtySecondsAndAbandonsTheDrainAfterFive() Task {
        let clock = ShutdownClock()
        let process = ProcessScope(HostScopeFixture.CreateRegistry())
        using let engine = process.OpenEngine(LaunchConfiguration(), clock: clock)
        let disposing = Signal()
        let cancelled = Signal()
        let release = Signal()
        var disposals = 0
        using let session = engine.OpenSession(CancellationToken.None, disposeResource: async (_, token) -> {
            if Interlocked.Increment(ref disposals) == 1 {
                using let registration = token.Register(() -> cancelled.SetResult())
                disposing.SetResult()
                await release.Task.WaitAsync(watchdog)
            }
        })
        let shutdown = process.ServerShutdownAsync(engine.ServerId)
        let attempt = engine.Shutdown.Start(CancellationToken.None)
        try {
            await disposing.Task.WaitAsync(watchdog)
            await clock.Deadline.Task.WaitAsync(watchdog)
            clock.Advance(TimeSpan.FromSeconds(29))
            Assert.False(cancelled.Task.IsCompleted)
            clock.Advance(TimeSpan.FromSeconds(1))
            await cancelled.Task.WaitAsync(watchdog)
            await clock.Drain.Task.WaitAsync(watchdog)
            clock.Advance(TimeSpan.FromSeconds(4))
            Assert.False(shutdown.IsCompleted)
            clock.Advance(TimeSpan.FromSeconds(1))
            Assert.False(await shutdown.WaitAsync(watchdog))
            Assert.True(process.ServerBeginShutdown(engine.ServerId))
            Assert.False(process.ServerBeginShutdown(0U))
        } finally {
            release.SetResult()
        }
        let _ = await Assert.ThrowsAnyAsync[OperationCanceledException](() -> attempt.Completion.WaitAsync(watchdog))
        Assert.True(await process.ServerShutdownAsync(engine.ServerId).WaitAsync(watchdog))
        Assert.Equal(2, Volatile.Read(in disposals))
    }

    @Fact
    public async func HostFinalizationNotifiesOnlyTheLastOwnerAndFlushesAcceptedLogs() Task {
        let host = RecordingHost()
        let process = ProcessScope(HostScopeFixture.CreateRegistry(host))
        using let engine = process.OpenEngine(LaunchConfiguration(), captureHostLogs: true)
        using let first = engine.OpenConnection(authenticated: true)
        using let second = engine.OpenConnection(authenticated: true)
        using let session = engine.OpenSession(CancellationToken.None, owner: first)
        let _ = second.AttachSession(session)
        first.Dispose()
        Assert.Equal([]string{"closed"}, host.Calls.ToArray())
        second.Dispose()
        Assert.Equal([]string{"closed", "orphaned", "closed"}, host.Calls.ToArray())

        using let origin = engine.HostEvents.EnterOrigin()
        using let releasePump = ManualResetEventSlim()
        let pumpBlocked = Signal()
        Assert.True(engine.HostEvents.TryPost(() -> {
            pumpBlocked.SetResult()
            let _ = releasePump.Wait(watchdog)
        }))
        var shutdown Task[bool]
        try {
            await pumpBlocked.Task.WaitAsync(watchdog)
            Assert.True(process.HostEvents.TryPublish(HostEvent("log", JsonElement.Parse("1"))))
            shutdown = process.HostShutdownAsync(engine.ServerId)
            Assert.Null(process.FindServer(engine.ServerId))
            Assert.False(shutdown.IsCompleted)
        } finally {
            releasePump.Set()
        }
        Assert.True(await shutdown.WaitAsync(watchdog))
        let logs = engine.HostEvents.LogRecords!!
        Assert.True(logs.TryRead(out let record))
        Assert.Equal(1, record.Payload.GetInt32())
        Assert.False(await logs.WaitToReadAsync().AsTask().WaitAsync(watchdog))
    }

    private func Signal() TaskCompletionSource -> TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously)

    private func RequestBody(id int32, method string, args string = "{}") string ->
        "{\"jsonrpc\":\"2.0\",\"id\":$id,\"method\":\"$method\",\"params\":$args}"

    private async func SendTrackedAsync(process ProcessScope, connection uint32, body string) Task {
        let bytes = Encoding.UTF8.GetBytes("Content-Length: ${body.Length}\r\n\r\n$body")
        Assert.True(await process.ConnectionWriteAsync(connection, bytes).WaitAsync(watchdog))
    }

    private class RecordingHost : SessionHost, IHostProtocolEngine {
        internal let Calls ConcurrentQueue[string] = ConcurrentQueue[string]()
        internal let Preparing TaskCompletionSource = TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously)
        internal let ReleasePreparation TaskCompletionSource = TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously)
        internal let SecondAuthorization TaskCompletionSource = TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously)
        internal let Closed TaskCompletionSource = TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously)
        private var authorizations int32

        public prop FeatureId string -> "recording"
        public func CreateSessionHost() SessionHost -> this

        internal override func AuthorizeRuntimeShutdownAsync(connection ConnectionScope, token CancellationToken) Task {
            Calls.Enqueue("authorize")
            if Interlocked.Increment(ref authorizations) == 2 { SecondAuthorization.SetResult() }
            return Task.CompletedTask
        }

        internal override func PrepareServerShutdownAsync(engine EngineScope, token CancellationToken) Task {
            Calls.Enqueue("prepare")
            Preparing.SetResult()
            return ReleasePreparation.Task.WaitAsync(token)
        }

        internal override func ShutdownServerAsync(engine EngineScope, token CancellationToken) Task {
            Calls.Enqueue("shutdown")
            return Task.CompletedTask
        }

        internal override func FinalizeServerShutdownAsync(engine EngineScope) Task {
            Calls.Enqueue("finalize")
            return Task.CompletedTask
        }

        internal override func ConnectionClosed(connection ConnectionScope) {
            Calls.Enqueue("closed")
            let _ = Closed.TrySetResult()
        }
        internal override func SessionOrphaned(session SessionScope) -> Calls.Enqueue("orphaned")
    }

    private class GatedSink(write Action[ReadOnlyMemory[uint8]], started TaskCompletionSource, release TaskCompletionSource) : IOutboundFrameSink {
        private var count int32

        public func WriteFrameAsync(frame ReadOnlyMemory[uint8], cancellationToken CancellationToken) ValueTask {
            write.Invoke(frame)
            return ValueTask.CompletedTask
        }

        public func FlushAsync(cancellationToken CancellationToken) ValueTask {
            if Interlocked.Increment(ref count) == 1 { return ValueTask.CompletedTask }
            started.SetResult()
            return ValueTask(release.Task.WaitAsync(cancellationToken))
        }
    }

    private class ShutdownClock : TimeProvider {
        private let inner ManualTimeProvider = ManualTimeProvider()
        internal let Deadline TaskCompletionSource = TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously)
        internal let Drain TaskCompletionSource = TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously)

        internal func Advance(amount TimeSpan) -> inner.Advance(amount)
        public override func GetTimestamp() int64 -> inner.GetTimestamp()
        public override prop TimestampFrequency int64 -> inner.TimestampFrequency
        public override func CreateTimer(callback TimerCallback, state object?, dueTime TimeSpan, period TimeSpan) ITimer {
            let timer = inner.CreateTimer(callback, state, dueTime, period)
            if dueTime == TimeSpan.FromSeconds(30) { let _ = Deadline.TrySetResult() }
            if dueTime == TimeSpan.FromSeconds(5) { let _ = Drain.TrySetResult() }
            return timer
        }
    }
}
