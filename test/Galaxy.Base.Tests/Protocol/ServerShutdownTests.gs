package Galaxy.Base.Tests.Protocol

import Galaxy.Base.Configuration
import Galaxy.Base.Protocol
import Galaxy.Base.Strings
import Galaxy.Base.Time
import Galaxy.Contracts
import Galaxy.Runtime.Core
import Galaxy.Testing.Common
import System
import System.Collections.Concurrent
import System.Collections.Generic
import System.IO
import System.IO.Pipelines
import System.Net
import System.Net.Sockets
import System.Text
import System.Text.Json
import System.Threading
import System.Threading.Channels
import System.Threading.Tasks
import Xunit

public class ServerShutdownTests {
    private let watchdog TimeSpan = TestLiveness.Watchdog

    @Fact
    public async func TokenGatedShutdownRequiresAuthenticationAndQueuedConnectSuccess() Task {
        let host = RecordingHost()
        host.ReleasePreparation.SetResult()
        let process = ProcessScope(HostScopeFixture.CreateRegistry(host))
        let hooks = RequestPipelineHooks{BeforeHandshakeReply: (request, _) ->
            request.Message.Id.GetInt32() == 3 ? Task.FromException(InvalidOperationException("connect reply failed")) :
                Task.CompletedTask}
        using let engine = process.OpenEngine(LaunchConfiguration(dataDirectory: AppContext.BaseDirectory), requestHooks: hooks,
            connectionToken: ConnectionToken.From("t"))
        using let connection = engine.OpenConnection()
        let observerRejected = TaskCompletionSource[bool](TaskCreationOptions.RunContinuationsAsynchronously)
        engine.Shutdown.ObserveStandaloneReply(_ -> {
            let nested = process.ServerShutdownAsync(engine.ServerId)
            observerRejected.SetResult(nested.IsCompletedSuccessfully && !nested.Result)
        })
        let replies = Channel.CreateUnbounded[JsonElement]()
        let pipe = Pipe()
        let sink = GatedSink(replies.Writer, -1, Signal(), Signal())
        let serving = connection.RunFramedAsync(pipe.Reader, FramingKind.Ndjson, sink, engine.Clock, () -> {}, CancellationToken.None)
        try {
            let _ = await pipe.Writer.WriteAsync(Encoding.UTF8.GetBytes(RequestBody(1, "runtime.shutdown") + "\n")).AsTask().WaitAsync(watchdog)
            let denied = await replies.Reader.ReadAsync().AsTask().WaitAsync(watchdog)
            Assert.Equal(-32001, denied.GetProperty("error").GetProperty("code").GetInt32())
            Assert.Equal(RequestShutdownPhase.Running, engine.ShutdownPhase)
            Assert.Empty(host.Calls)
            let args = "{\"token\":\"t\"}"
            let _ = await pipe.Writer.WriteAsync(Encoding.UTF8.GetBytes(
                RequestBody(3, "connect", "{\"token\":\"t\",\"experimental\":true}") + "\n")).AsTask().WaitAsync(watchdog)
            let failedConnect = await replies.Reader.ReadAsync().AsTask().WaitAsync(watchdog)
            Assert.Equal(-32603, failedConnect.GetProperty("error").GetProperty("code").GetInt32())
            Assert.Null(connection.Client)
            let _ = await pipe.Writer.WriteAsync(Encoding.UTF8.GetBytes(RequestBody(4, "runtime.shutdown") + "\n")).AsTask().WaitAsync(watchdog)
            let afterFailedConnect = await replies.Reader.ReadAsync().AsTask().WaitAsync(watchdog)
            Assert.Equal(-32001, afterFailedConnect.GetProperty("error").GetProperty("code").GetInt32())
            Assert.Equal(RequestShutdownPhase.Running, engine.ShutdownPhase)
            Assert.Empty(host.Calls)
            let _ = await pipe.Writer.WriteAsync(Encoding.UTF8.GetBytes(RequestBody(5, "connect", args) + "\n")).AsTask().WaitAsync(watchdog)
            let connected = await replies.Reader.ReadAsync().AsTask().WaitAsync(watchdog)
            Assert.True(connected.GetProperty("result").GetProperty("ok").GetBoolean())
            let _ = await pipe.Writer.WriteAsync(Encoding.UTF8.GetBytes(RequestBody(6, "runtime.shutdown") + "\n")).AsTask().WaitAsync(watchdog)
            let allowed = await replies.Reader.ReadAsync().AsTask().WaitAsync(watchdog)
            Assert.Equal("{}", allowed.GetProperty("result").GetRawText())
            Assert.True(await observerRejected.Task.WaitAsync(watchdog))
        } finally {
            pipe.Writer.Complete()
            await serving.WaitAsync(watchdog)
        }
    }

    @Fact
    public async func SessionDrainBudgetStartsAfterGatedFinalizerFinishes() Task {
        let finalizerEntered = Signal()
        let releaseFinalizer = Signal()
        let host = RecordingHost(finish: (_ EngineScope) -> {
            finalizerEntered.SetResult()
            return releaseFinalizer.Task.WaitAsync(watchdog)
        })
        let process = ProcessScope(HostScopeFixture.CreateRegistry(host))
        let clock = ShutdownClock()
        using let engine = process.OpenEngine(LaunchConfiguration(), clock: clock)
        using let session = engine.OpenSession(CancellationToken.None)
        let started = Signal()
        let releaseWork = Signal()
        let work = session.Tasks.Spawn((_ CancellationToken) -> {
            started.SetResult()
            return releaseWork.Task
        })
        try {
            await started.Task.WaitAsync(watchdog)
            let closing = engine.DisposeAsync(clock).AsTask()
            await finalizerEntered.Task.WaitAsync(watchdog)
            Assert.False(clock.TimerCreated.Task.IsCompleted)
            clock.Advance(TimeSpan.FromSeconds(31))
            releaseFinalizer.SetResult()
            await clock.TimerCreated.Task.WaitAsync(watchdog)
            Assert.False(closing.IsCompleted)
            releaseWork.SetResult()
            await closing.WaitAsync(watchdog)
            Assert.True(work.IsCompleted)
        } finally {
            let _ = releaseFinalizer.TrySetResult()
            let _ = releaseWork.TrySetResult()
        }
    }

    @Fact
    public async func DirectHandlersLeaseTheSessionAndCannotStartAfterBeginShutdown() Task {
        let entered = Signal()
        let settled = Signal()
        let release = Signal()
        let disposing = Signal()
        settled.SetResult()
        let registrar = DrainFixture(entered, settled, release, Signal())
        let process = ProcessScope(HostScopeFixture.CreateRegistry(registrar: registrar))
        using let engine = process.OpenEngine(LaunchConfiguration(), contract: SettlementRoutes())
        let direct = engine.OpenDirectConnection()
        using let session = engine.OpenSession(CancellationToken.None, disposeResource: (_, _) -> {
            disposing.SetResult()
            return Task.CompletedTask
        })
        let invoke Func[NativeDispatch] = () -> direct.Dispatch("fixture.work", default(JsonElement), session, CancellationToken.None)
        let active = Assert.IsType[NativeResult](invoke()).Response
        try {
            await entered.Task.WaitAsync(watchdog)
            Assert.True(process.ServerBeginShutdown(engine.ServerId))
            let shutdown = session.ShutdownAsync(SessionShutdownKind.ServerShutdown, CancellationToken.None)
            Assert.False(disposing.Task.IsCompleted)
            let denied = Assert.Throws[StructuredRequestException](() -> { let _ = invoke() })
            Assert.Equal(-32000, denied.Error.Code)
            release.SetResult()
            Assert.True((await active.WaitAsync(watchdog)).GetBoolean())
            await shutdown.WaitAsync(watchdog)
            Assert.True(disposing.Task.IsCompletedSuccessfully)
        } finally {
            let _ = release.TrySetResult()
        }
    }

    @Fact
    public async func DirectServerDispatchChecksShutdownAdmission() Task {
        let process = ProcessScope(HostScopeFixture.CreateRegistry())
        using let engine = process.OpenEngine(LaunchConfiguration())
        let direct = engine.OpenDirectConnection()
        let ping Func[NativeDispatch] = () -> direct.Dispatch("ping", default(JsonElement), nil, CancellationToken.None)
        let response = await Assert.IsType[NativeResult](ping()).Response.WaitAsync(watchdog)
        Assert.Equal("pong", response.GetProperty("message").GetString())

        engine.BeginShutdownPreparation()
        let denied = Assert.Throws[StructuredRequestException](() -> { let _ = ping() })
        Assert.Equal(-32000, denied.Error.Code)
        let _ = Assert.IsType[NativeEngine](direct.Dispatch("status.get", default(JsonElement), nil, CancellationToken.None))
        direct.Dispose()
        let inactive = Assert.Throws[StructuredRequestException](() -> {
            let _ = direct.Dispatch(ServerShutdown.Method, default(JsonElement), nil, CancellationToken.None)
        })
        Assert.Equal(-32096, inactive.Error.Code)
    }

    @Fact
    public async func AsyncDisposalJoinsSessionWorkAfterFinalizationFails() Task {
        let failure = InvalidOperationException("finalizer failed")
        let process = ProcessScope(HostScopeFixture.CreateRegistry(RecordingHost(finish: (_ EngineScope) -> Task.FromException(failure))))
        using let engine = process.OpenEngine(LaunchConfiguration())
        using let session = engine.OpenSession(CancellationToken.None)
        let started = Signal()
        let release = Signal()
        let work = session.Tasks.Spawn((_ CancellationToken) -> {
            started.SetResult()
            return release.Task
        })
        try {
            await started.Task.WaitAsync(watchdog)
            let closing = engine.DisposeAsync().AsTask()
            Assert.False(closing.IsCompleted)
            release.SetResult()
            let error = await Assert.ThrowsAsync[InvalidOperationException](() -> closing.WaitAsync(watchdog))
            Assert.Same(failure, error)
            Assert.True(work.IsCompleted)
        } finally {
            let _ = release.TrySetResult()
        }
    }

    @Fact
    public async func HostFinalizerFailureWinsOverLogFlushTimeout() Task {
        let failure = InvalidOperationException("finalizer failed")
        let host = RecordingHost(finish: (_ EngineScope) -> Task.FromException(failure))
        let process = ProcessScope(HostScopeFixture.CreateRegistry(host))
        let clock = ShutdownClock()
        using let engine = process.OpenEngine(LaunchConfiguration(), clock: clock)
        using let origin = engine.HostEvents.EnterOrigin()
        using let releasePump = ManualResetEventSlim()
        let pumpBlocked = Signal()
        Assert.True(engine.HostEvents.TryPost(() -> {
            pumpBlocked.SetResult()
            let _ = releasePump.Wait(watchdog)
        }))
        try {
            await pumpBlocked.Task.WaitAsync(watchdog)
            let close = process.HostShutdownAsync(engine.ServerId)
            await clock.TimerCreated.Task.WaitAsync(watchdog)
            Assert.False(close.IsCompleted)
            clock.Advance(TimeSpan.FromSeconds(30))
            Assert.False(await close.WaitAsync(watchdog))
        } finally {
            releasePump.Set()
        }
        let reported = await Assert.ThrowsAsync[InvalidOperationException](
            () -> engine.DisposeAsync(clock).AsTask().WaitAsync(watchdog))
        Assert.Same(failure, reported)
    }

    @Fact
    public async func DirectShutdownInsideFramedRequestDoesNotSignalItsReplyFlushed() Task {
        let process = ProcessScope(HostScopeFixture.CreateRegistry())
        using let engine = process.OpenEngine(LaunchConfiguration())
        let direct = engine.OpenDirectConnection()
        let method = "fixture.shutdown"
        let hooks = RequestPipelineHooks{DispatchLifecycle: (_, _, _, token) ->
            direct.Dispatch(ServerShutdown.Method, default(JsonElement), nil, token) as NativeResult}
        let routes = []NativeContractRoute{
            NativeContractRoute(method, "server", method, true, nil, ContractAccess(false, false, false), "stable", "fixture", "public", true)
        }
        using let framed = process.OpenEngine(LaunchConfiguration(), contract: routes, requestHooks: hooks)
        let replies = Channel.CreateUnbounded[JsonElement]()
        let connection = OpenTracked(process, framed, replies.Writer)
        await SendTrackedAsync(process, connection, RequestBody(1, method))
        let reply = await replies.Reader.ReadAsync().AsTask().WaitAsync(watchdog)
        Assert.True(reply.TryGetProperty("result", out let result), reply.GetRawText())
        Assert.Equal("{}", result.GetRawText())
        Assert.True(await process.ConnectionCloseAndWaitAsync(connection, 1000U).WaitAsync(watchdog))
        Assert.False(engine.Shutdown.ReplyFlushed.IsCompleted)
    }

    @Fact
    public async func ShutdownDrainsBlockedPumpAndPreservesDisposerSessionLog() Task {
        let retired = Signal()
        let host = RecordingHost((_ CancellationToken) -> {
            retired.SetResult()
            return Task.CompletedTask
        })
        host.ReleasePreparation.SetResult()
        let process = ProcessScope(HostScopeFixture.CreateRegistry(host))
        Assert.True(process.Logging.TryRegisterHostSink())
        using let engine = process.OpenEngine(LaunchConfiguration(), captureHostLogs: true)
        using let session = engine.OpenSession(CancellationToken.None, publicId: "leased", disposeResource: (_, _) -> {
            WriteSessionLog(engine, "leased", "disposer")
            return Task.CompletedTask
        }, suppressStart: true)
        using let origin = engine.HostEvents.EnterOrigin()
        using let releasePump = ManualResetEventSlim()
        let pumpBlocked = Signal()
        Assert.True(engine.HostEvents.TryPost(() -> {
            pumpBlocked.SetResult()
            let _ = releasePump.Wait(watchdog)
        }))
        try {
            await pumpBlocked.Task.WaitAsync(watchdog)
            let shutdown = process.ServerShutdownAsync(engine.ServerId)
            await retired.Task.WaitAsync(watchdog)
            Assert.False(shutdown.IsCompleted)
            releasePump.Set()
            Assert.True(await shutdown.WaitAsync(watchdog))
            Assert.True(engine.HostEvents.LogRecords!!.TryRead(out let log))
            Assert.Equal("disposer", log.Payload.GetProperty("message").GetString())
        } finally {
            releasePump.Set()
        }
    }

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
        let connection = OpenTracked(process, engine, replies.Writer)
        Assert.NotEqual(0U, connection)
        try {
            await SendTrackedAsync(process, connection, RequestBody(1, "connect"))
            Assert.True((await ReadShutdownReplyAsync(replies.Reader)).GetProperty("result").GetProperty("ok").GetBoolean())
            await SendTrackedAsync(process, connection, RequestBody(2, "runtime.shutdown"))
            await host.Preparing.Task.WaitAsync(watchdog)
            await SendTrackedAsync(process, connection, RequestBody(3, "runtime.shutdown", "{\"force\":true}"))
            await host.SecondAuthorization.Task.WaitAsync(watchdog)

            await SendTrackedAsync(process, connection, RequestBody(4, "status.get"))
            let status = await ReadShutdownReplyAsync(replies.Reader)
            Assert.Equal(4, status.GetProperty("id").GetInt32())
            let _ = status.GetProperty("result").GetProperty("version")
            await SendTrackedAsync(process, connection, RequestBody(5, "ping"))
            let ping = await ReadShutdownReplyAsync(replies.Reader)
            Assert.Equal(5, ping.GetProperty("id").GetInt32())
            Assert.Equal(-32000, ping.GetProperty("error").GetProperty("code").GetInt32())
            Assert.False(engine.Shutdown.ReplyFlushed.IsCompleted)

            host.ReleasePreparation.SetResult()
            let first = await ReadShutdownReplyAsync(replies.Reader)
            let second = await ReadShutdownReplyAsync(replies.Reader)
            Assert.NotEqual(first.GetProperty("id").GetInt32(), second.GetProperty("id").GetInt32())
            Assert.Equal("{}", first.GetProperty("result").GetRawText())
            Assert.Equal("{}", second.GetProperty("result").GetRawText())
            await engine.Shutdown.ReplyFlushed.WaitAsync(watchdog)
            Assert.Equal(1, disposals)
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

    private async func ReadShutdownReplyAsync(reader ChannelReader[JsonElement]) Task[JsonElement] {
        var message = await reader.ReadAsync().AsTask().WaitAsync(watchdog)
        while !message.TryGetProperty("id", out _) {
            Assert.Equal("session.lifecycle", message.GetProperty("method").GetString())
            message = await reader.ReadAsync().AsTask().WaitAsync(watchdog)
        }
        return message
    }

    @Fact
    public async func CancellingTheInitiatorLeavesTheJoinedAttemptRunning() Task {
        let host = RecordingHost()
        let process = ProcessScope(HostScopeFixture.CreateRegistry(host))
        using let engine = process.OpenEngine(LaunchConfiguration(), clock: ManualTimeProvider())
        let replies = Channel.CreateUnbounded[JsonElement]()
        let connection = OpenTracked(process, engine, replies.Writer)
        try {
            await SendTrackedAsync(process, connection, RequestBody(1, ServerShutdown.Method))
            await host.Preparing.Task.WaitAsync(watchdog)
            let attempt = CurrentAttempt(engine)
            await SendTrackedAsync(process, connection, RequestBody(2, ServerShutdown.Method))
            await host.SecondAuthorization.Task.WaitAsync(watchdog)
            await SendTrackedAsync(process, connection, "{\"jsonrpc\":\"2.0\",\"method\":\"$/cancelRequest\",\"params\":{\"id\":1}}")
            let cancelled = await replies.Reader.ReadAsync().AsTask().WaitAsync(watchdog)
            Assert.Equal(1, cancelled.GetProperty("id").GetInt32())
            Assert.Equal(-32800, cancelled.GetProperty("error").GetProperty("code").GetInt32())
            Assert.False(attempt.Completion.IsCompleted)
            Assert.NotEqual(RequestShutdownPhase.Running, engine.ShutdownPhase)

            host.ReleasePreparation.SetResult()
            let joined = await replies.Reader.ReadAsync().AsTask().WaitAsync(watchdog)
            Assert.Equal(2, joined.GetProperty("id").GetInt32())
            Assert.Equal("{}", joined.GetProperty("result").GetRawText())
            Assert.Same(attempt, CurrentAttempt(engine))
            Assert.Equal([]string{"authorize", "prepare", "authorize", "shutdown"}, host.Calls.ToArray())
            Assert.True(await process.ConnectionCloseAndWaitAsync(connection, 1000U).WaitAsync(watchdog))
        } finally {
            let _ = host.ReleasePreparation.TrySetResult()
        }
    }

    @Theory
    @InlineData(false, false)
    @InlineData(true, false)
    @InlineData(true, true)
    public async func CancellingDuringAuthorizationDoesNotWaitForTheHostOrStartShutdown(blocks bool, disconnect bool) Task {
        let entered = Signal()
        let release = Signal()
        let host = RecordingHost(authorize: (_ CancellationToken) -> {
            entered.SetResult()
            if blocks { release.Task.GetAwaiter().GetResult() }
            return release.Task
        })
        let process = ProcessScope(HostScopeFixture.CreateRegistry(host))
        // The watchdog bounds the test; real scheduling time must not consume the close budget.
        using let engine = process.OpenEngine(LaunchConfiguration(), clock: ManualTimeProvider())
        let replies = Channel.CreateUnbounded[JsonElement]()
        let connection = OpenTracked(process, engine, replies.Writer)
        try {
            await SendTrackedAsync(process, connection, RequestBody(1, ServerShutdown.Method))
            await entered.Task.WaitAsync(watchdog)
            if !disconnect {
                await SendTrackedAsync(process, connection, "{\"jsonrpc\":\"2.0\",\"method\":\"$/cancelRequest\",\"params\":{\"id\":1}}")
                let reply = await replies.Reader.ReadAsync().AsTask().WaitAsync(watchdog)
                Assert.Equal(1, reply.GetProperty("id").GetInt32())
                Assert.Equal(-32800, reply.GetProperty("error").GetProperty("code").GetInt32())
            }
            Assert.True(await process.ConnectionCloseAndWaitAsync(connection, 1000U).WaitAsync(watchdog))
            Assert.Equal(RequestShutdownPhase.Running, engine.ShutdownPhase)
            Assert.False(host.Preparing.Task.IsCompleted)
        } finally {
            let _ = release.TrySetException(InvalidOperationException("Late authorization fault."))
        }
    }

    @Fact
    public async func RetryCannotStartWhileCancellationCallbacksRun() Task {
        let clock = ShutdownClock()
        let entered = Signal()
        let releaseWork = Signal()
        let callbackEntered = Signal()
        let releaseCallback = Signal()
        var passes = 0
        let host = RecordingHost(async (token CancellationToken) -> {
            if Interlocked.Increment(ref passes) != 1 { return }
            using let registration = NonblockingCancellationRegistration(token.UnsafeRegister(_ -> {
                callbackEntered.SetResult()
                let _ = releaseCallback.Task.Wait(watchdog)
            }, nil))
            entered.SetResult()
            await releaseWork.Task.WaitAsync(watchdog)
        })
        host.ReleasePreparation.SetResult()
        let process = ProcessScope(HostScopeFixture.CreateRegistry(host))
        using let engine = process.OpenEngine(LaunchConfiguration(), clock: clock)
        try {
            let first = process.ServerShutdownAsync(engine.ServerId)
            await clock.WaitForDeadlineAsync(watchdog)
            await entered.Task.WaitAsync(watchdog)
            let attempt = CurrentAttempt(engine)
            clock.Advance(TimeSpan.FromSeconds(30))
            await callbackEntered.Task.WaitAsync(watchdog)
            releaseWork.SetResult()
            let _ = await Assert.ThrowsAnyAsync[OperationCanceledException](() -> attempt.Completion.WaitAsync(watchdog))

            let retry = process.ServerShutdownAsync(engine.ServerId)
            await clock.WaitForDeadlineAsync(watchdog)
            clock.Advance(TimeSpan.FromSeconds(30))
            Assert.False(await first.WaitAsync(watchdog))
            Assert.False(await retry.WaitAsync(watchdog))
            Assert.Same(attempt, CurrentAttempt(engine))
            Assert.Equal(1, Volatile.Read(in passes))

            let next = process.ServerShutdownAsync(engine.ServerId)
            releaseCallback.SetResult()
            Assert.True(await next.WaitAsync(watchdog))
            Assert.Equal(2, Volatile.Read(in passes))
        } finally {
            let _ = releaseWork.TrySetResult()
            let _ = releaseCallback.TrySetResult()
        }
    }

    @Fact
    public async func RetryWaitsForSessionCloseCallbacksAfterTheAttemptDeadline() Task {
        let clock = ShutdownClock()
        let callbackEntered = Signal()
        let releaseCallback = Signal()
        let host = RecordingHost()
        host.ReleasePreparation.SetResult()
        let process = ProcessScope(HostScopeFixture.CreateRegistry(host))
        using let engine = process.OpenEngine(LaunchConfiguration(), clock: clock)
        using let session = engine.OpenSession(CancellationToken.None)
        using let registration = NonblockingCancellationRegistration(session.Tasks.Token.UnsafeRegister(_ -> {
            callbackEntered.SetResult()
            let _ = releaseCallback.Task.Wait(watchdog)
        }, nil))
        try {
            let first = process.ServerShutdownAsync(engine.ServerId)
            await clock.WaitForDeadlineAsync(watchdog)
            await callbackEntered.Task.WaitAsync(watchdog)
            let attempt = CurrentAttempt(engine)
            clock.Advance(TimeSpan.FromSeconds(35))
            Assert.False(await first.WaitAsync(watchdog))
            let _ = await Assert.ThrowsAnyAsync[OperationCanceledException](() -> attempt.Completion.WaitAsync(watchdog))
            Assert.False(attempt.Stopped.IsCompleted)

            let retry = process.ServerShutdownAsync(engine.ServerId)
            await clock.WaitForDeadlineAsync(watchdog)
            clock.Advance(TimeSpan.FromSeconds(30))
            Assert.False(await retry.WaitAsync(watchdog))
            Assert.Same(attempt, CurrentAttempt(engine))
            Assert.Equal([]string{"prepare"}, host.Calls.ToArray())

            releaseCallback.SetResult()
            Assert.True(await process.ServerShutdownAsync(engine.ServerId).WaitAsync(watchdog))
            Assert.Equal([]string{"prepare", "prepare", "shutdown"}, host.Calls.ToArray())
        } finally { let _ = releaseCallback.TrySetResult() }
    }

    @Fact
    public async func ShutdownTracksAnAlreadyClosingSessionUntilItsCallbacksStop() Task {
        let process = ProcessScope(HostScopeFixture.CreateRegistry())
        using let engine = process.OpenEngine(LaunchConfiguration())
        using let session = engine.OpenSession(CancellationToken.None)
        using let cancel = CancellationTokenSource()
        let callbackEntered = Signal()
        let releaseCallback = Signal()
        let tracked = TaskCompletionSource[Task](TaskCreationOptions.RunContinuationsAsynchronously)
        using let registration = NonblockingCancellationRegistration(session.Tasks.Token.UnsafeRegister(_ -> {
            callbackEntered.SetResult()
            let _ = releaseCallback.Task.Wait(watchdog)
        }, nil))
        try {
            session.Dispose()
            await callbackEntered.Task.WaitAsync(watchdog)
            let shutdown = session.ShutdownAsync(SessionShutdownKind.ServerShutdown, cancel.Token, trackClose: tracked.SetResult)
            let drain = await tracked.Task.WaitAsync(watchdog)
            cancel.Cancel()
            let _ = await Assert.ThrowsAnyAsync[OperationCanceledException](() -> shutdown.WaitAsync(watchdog))
            Assert.False(drain.IsCompleted)
            releaseCallback.SetResult()
            await drain.WaitAsync(watchdog)
        } finally { let _ = releaseCallback.TrySetResult() }
    }

    @Fact
    public async func SessionOwnedWorkerCannotAwaitShutdownButItsScheduledWorkCan() Task {
        let process = ProcessScope(HostScopeFixture.CreateRegistry())
        using let engine = process.OpenEngine(LaunchConfiguration(), clock: ManualTimeProvider())
        using let session = engine.OpenSession(CancellationToken.None)
        let resumeScheduled = Signal()
        var scheduled Task[bool]? = nil
        try {
            let worker = session.Tasks.Spawn(async (_ CancellationToken) -> {
                scheduled = Task.Run[bool](async () -> {
                    await resumeScheduled.Task.WaitAsync(watchdog)
                    return await process.ServerShutdownAsync(engine.ServerId).WaitAsync(watchdog)
                })
                Assert.False(await process.ServerShutdownAsync(engine.ServerId).WaitAsync(watchdog))
            })
            await worker.Completion.WaitAsync(watchdog)
            Assert.Equal(RequestShutdownPhase.Running, engine.ShutdownPhase)
            resumeScheduled.SetResult()
            Assert.True(await scheduled!!.WaitAsync(watchdog))
        } finally { let _ = resumeScheduled.TrySetResult() }
    }

    @Fact
    public async func CompletionOneMillisecondAfterTheDeadlineDoesNotSucceed() Task {
        let clock = ShutdownClock()
        let entered = Signal()
        let release = Signal()
        let host = RecordingHost((_ CancellationToken) -> {
            entered.SetResult()
            return release.Task
        })
        host.ReleasePreparation.SetResult()
        let process = ProcessScope(HostScopeFixture.CreateRegistry(host))
        using let engine = process.OpenEngine(LaunchConfiguration(), clock: clock)
        let first = process.ServerShutdownAsync(engine.ServerId)
        try {
            await clock.WaitForDeadlineAsync(watchdog)
            await entered.Task.WaitAsync(watchdog)
            // Advance monotonic time without delivering the armed timer.
            clock.ElapseWithoutTimers(TimeSpan.FromMilliseconds(30001))
            release.SetResult()
            Assert.False(await first.WaitAsync(watchdog))
        } finally { let _ = release.TrySetResult() }
    }

    @Fact
    public async func DeadlineIncludesWaitingForTheSessionGate() Task {
        let clock = ShutdownClock()
        let process = ProcessScope(HostScopeFixture.CreateRegistry())
        using let engine = process.OpenEngine(LaunchConfiguration(), clock: clock)
        let held = Signal()
        let release = Signal()
        let holder = TestLiveness.RunDedicated[bool](() -> {
            lock engine.SessionGate {
                held.SetResult()
                return release.Task.Wait(watchdog)
            }
        })
        try {
            await held.Task.WaitAsync(watchdog)
            let call = process.ServerShutdownAsync(engine.ServerId)
            await clock.WaitForDeadlineAsync(watchdog)
            clock.Advance(TimeSpan.FromSeconds(30))
            Assert.False(await call.WaitAsync(watchdog))
            Assert.Equal(RequestShutdownPhase.Running, engine.ShutdownPhase)
        } finally { let _ = release.TrySetResult() }
        Assert.True(await holder.WaitAsync(watchdog))
    }

    @Theory
    @InlineData("direct")
    @InlineData("post-response")
    @InlineData("host-event")
    @InlineData("lifecycle")
    public async func SameEngineShutdownFromActiveWorkFailsWithoutLatching(kind string) Task {
        var invoke Func[CancellationToken, Task] = _ -> Task.CompletedTask
        let lifecycleEntered = Signal()
        let lifecycleRelease = Signal()
        let lifecycleMethod = "fixture.lifecycle"
        let lifecycle Func[CancellationToken, Task[JsonElement]] = async (token CancellationToken) -> {
            lifecycleEntered.SetResult()
            await lifecycleRelease.Task.WaitAsync(watchdog)
            await invoke(token)
            return JsonElement.Parse("true")
        }
        let hooks = RequestPipelineHooks{DispatchLifecycle: (_, _, _, token) -> NativeResult(lifecycle(token))}
        let registrar = DrainFixture(Signal(), Signal(), Signal(), Signal(),
            reenter: (token CancellationToken) -> invoke(token), registerShutdown: true,
            directReentry: kind == "direct")
        let process = ProcessScope(HostScopeFixture.CreateRegistry(registrar: registrar))
        let routes = []NativeContractRoute{
            NativeContractRoute("fixture.work", "session", "fixture.work", true, nil, ContractAccess(false, false, false), "stable", "fixture", "public", false),
            NativeContractRoute(ServerShutdown.Method, "server", ServerShutdown.Method, true, nil, ContractAccess(false, false, false), "stable", "fixture", "public", false),
            NativeContractRoute(lifecycleMethod, "server", lifecycleMethod, true, nil, ContractAccess(false, false, false), "stable", "fixture", "public", true),
            SettlementRoutes()[1], SettlementRoutes()[2]
        }
        using let engine = process.OpenEngine(LaunchConfiguration(), contract: routes, requestHooks: hooks)
        using let session = engine.OpenSession(CancellationToken.None, publicId: "leased")
        let direct = engine.OpenDirectConnection()
        let rejection = TaskCompletionSource[Exception](TaskCreationOptions.RunContinuationsAsynchronously)
        let resumeScheduled = Signal()
        var scheduled Task[bool]? = nil
        invoke = async (token CancellationToken) -> {
            try {
                if kind == "direct" {
                    scheduled = Task.Run[bool](async () -> {
                        await resumeScheduled.Task.WaitAsync(watchdog)
                        return await process.ServerShutdownAsync(engine.ServerId).WaitAsync(watchdog)
                    })
                }
                Assert.False(await process.ServerShutdownAsync(engine.ServerId).WaitAsync(watchdog))
                let result = Assert.IsType[NativeResult](direct.Dispatch(ServerShutdown.Method, default(JsonElement), nil, token))
                let _ = await result.Response.WaitAsync(watchdog)
                rejection.SetException(InvalidOperationException("Shutdown unexpectedly succeeded."))
            } catch (error Exception) { rejection.SetResult(error) }
        }
        switch kind {
            case "direct" {
                let result = Assert.IsType[NativeResult](direct.Dispatch("fixture.work", default(JsonElement), session, CancellationToken.None))
                let _ = await result.Response.WaitAsync(watchdog)
            }
            case "post-response" {
                let replies = Channel.CreateUnbounded[JsonElement]()
                let connection = OpenTracked(process, engine, replies.Writer)
                await SendTrackedAsync(process, connection, RequestBody(1, "fixture.work", "{\"sessionId\":\"leased\"}"))
                Assert.True((await replies.Reader.ReadAsync().AsTask().WaitAsync(watchdog)).GetProperty("result").GetBoolean())
            }
            case "lifecycle" {
                let replies = Channel.CreateUnbounded[JsonElement]()
                let connection = OpenTracked(process, engine, replies.Writer)
                await SendTrackedAsync(process, connection, RequestBody(1, lifecycleMethod))
                await lifecycleEntered.Task.WaitAsync(watchdog)
                lifecycleRelease.SetResult()
                Assert.True((await replies.Reader.ReadAsync().AsTask().WaitAsync(watchdog)).GetProperty("result").GetBoolean())
            }
            case _ {
                Assert.True(engine.HostEvents.TryPost(() -> { invoke(CancellationToken.None).GetAwaiter().GetResult() }))
            }
        }
        let failure = Assert.IsType[InvalidOperationException](await rejection.Task.WaitAsync(watchdog))
        let expected = InterfaceStrings.Format("S02-023")
        Assert.Equal("runtime.shutdown cannot be called from inside work of the runtime it would shut down.", expected)
        Assert.Equal(expected, failure.Message)
        Assert.Equal(-32603, RequestErrorFinalization.FromException(ServerShutdown.Method, failure).Error.Code)
        Assert.Equal(RequestShutdownPhase.Running, engine.ShutdownPhase)
        if kind == "direct" {
            resumeScheduled.SetResult()
            Assert.True(await scheduled!!.WaitAsync(watchdog))
        } else {
            Assert.True(await process.ServerShutdownAsync(engine.ServerId).WaitAsync(watchdog))
        }
    }

    @Theory
    @InlineData(false)
    @InlineData(true)
    public async func SessionCancellationCallbackCannotJoinItsEngineShutdown(viaHelper bool) Task {
        let process = ProcessScope(HostScopeFixture.CreateRegistry())
        using let engine = process.OpenEngine(LaunchConfiguration(), clock: ManualTimeProvider())
        using let session = engine.OpenSession(CancellationToken.None)
        let rejected = TaskCompletionSource[bool](TaskCreationOptions.RunContinuationsAsynchronously)
        let worker = session.Tasks.Spawn[CancellationTokenRegistration]((token) ->
            Task.FromResult(token.Register(() -> {
                if viaHelper {
                    // Sync-over-async: the helper runs as a different task while the callback blocks.
                    let helper = Task.Run[bool](() -> process.ServerShutdownAsync(engine.ServerId))
                    rejected.SetResult(helper.Wait(watchdog) && !helper.Result)
                } else {
                    let join = process.ServerShutdownAsync(engine.ServerId)
                    rejected.SetResult(join.IsCompletedSuccessfully && !join.Result)
                }
            })))
        using let registration = await worker.Completion.WaitAsync(watchdog)

        Assert.True(await process.ServerShutdownAsync(engine.ServerId).WaitAsync(watchdog))
        Assert.True(await rejected.Task.WaitAsync(watchdog))
    }

    @Fact
    public async func WorkScheduledByCancellationCallbackCanJoinShutdownAfterCallbackReturns() Task {
        let process = ProcessScope(HostScopeFixture.CreateRegistry())
        using let engine = process.OpenEngine(LaunchConfiguration(), clock: ManualTimeProvider())
        using let session = engine.OpenSession(CancellationToken.None)
        let callbackReturned = Signal()
        let joinObserved = TaskCompletionSource[bool](TaskCreationOptions.RunContinuationsAsynchronously)
        let scheduled = TaskCompletionSource[Task[bool]](TaskCreationOptions.RunContinuationsAsynchronously)
        // Callbacks run in reverse registration order: the scheduling callback returns
        // first, then the holding callback keeps the attempt open while the work joins.
        let holder = session.Tasks.Spawn[CancellationTokenRegistration]((token) ->
            Task.FromResult(token.Register(() -> {
                callbackReturned.SetResult()
                let _ = joinObserved.Task.Wait(watchdog)
            })))
        using let holding = await holder.Completion.WaitAsync(watchdog)
        let scheduler = session.Tasks.Spawn[CancellationTokenRegistration]((token) ->
            Task.FromResult(token.Register(() -> {
                scheduled.SetResult(Task.Run[bool](async () -> {
                    await callbackReturned.Task.WaitAsync(watchdog)
                    let join = process.ServerShutdownAsync(engine.ServerId)
                    joinObserved.SetResult(join.IsCompleted)
                    return await join.WaitAsync(watchdog)
                }))
            })))
        using let scheduling = await scheduler.Completion.WaitAsync(watchdog)

        Assert.True(await process.ServerShutdownAsync(engine.ServerId).WaitAsync(watchdog))
        Assert.False(await joinObserved.Task.WaitAsync(watchdog))
        Assert.True(await (await scheduled.Task.WaitAsync(watchdog)).WaitAsync(watchdog))
    }

    @Fact
    public async func SessionOwnedWorkerCannotDispatchDirectShutdown() Task {
        let host = RecordingHost()
        let process = ProcessScope(HostScopeFixture.CreateRegistry(host))
        using let engine = process.OpenEngine(LaunchConfiguration(), clock: ManualTimeProvider())
        using let session = engine.OpenSession(CancellationToken.None)
        let direct = engine.OpenDirectConnection()
        let worker = session.Tasks.Spawn(async (token CancellationToken) -> {
            let result = Assert.IsType[NativeResult](direct.Dispatch(ServerShutdown.Method, default(JsonElement), nil, token))
            let failure = await Assert.ThrowsAsync[InvalidOperationException](() -> result.Response.WaitAsync(watchdog))
            Assert.Equal(InterfaceStrings.Format("S02-023"), failure.Message)
        })
        await worker.Completion.WaitAsync(watchdog)
        Assert.Equal(RequestShutdownPhase.Running, engine.ShutdownPhase)
        Assert.Empty(host.Calls)
    }

    @Fact
    public async func WorkScheduledByHostEventCanShutDownEngineAfterCallbackReturns() Task {
        let process = ProcessScope(HostScopeFixture.CreateRegistry())
        using let engine = process.OpenEngine(LaunchConfiguration(), clock: ManualTimeProvider())
        let release = Signal()
        let scheduled = TaskCompletionSource[Task[bool]](TaskCreationOptions.RunContinuationsAsynchronously)
        try {
            Assert.True(engine.HostEvents.TryPost(() -> {
                scheduled.SetResult(Task.Run[bool](async () -> {
                    await release.Task.WaitAsync(watchdog)
                    return await process.ServerShutdownAsync(engine.ServerId).WaitAsync(watchdog)
                }))
            }))
            await engine.HostEvents.DrainPendingAsync(CancellationToken.None).WaitAsync(watchdog)
            release.SetResult()
            let shutdown = await scheduled.Task.WaitAsync(watchdog)
            Assert.True(await shutdown.WaitAsync(watchdog))
        } finally { let _ = release.TrySetResult() }
    }

    @Theory
    @InlineData(false)
    @InlineData(true)
    public async func WorkScheduledByTransportCallbackCanShutDownEngineAfterCallbackReturns(notification bool) Task {
        let process = ProcessScope(HostScopeFixture.CreateRegistry())
        let secondInvocation = Signal()
        let release = Signal()
        let rejected = TaskCompletionSource[bool](TaskCreationOptions.RunContinuationsAsynchronously)
        let scheduled = TaskCompletionSource[Task[bool]](TaskCreationOptions.RunContinuationsAsynchronously)
        var serverId uint32 = 0U
        let invoke Action = () -> {
            if scheduled.Task.IsCompleted {
                secondInvocation.SetResult()
                return
            }
            let nested = process.ServerShutdownAsync(serverId)
            rejected.SetResult(nested.IsCompletedSuccessfully && !nested.Result)
            scheduled.SetResult(Task.Run[bool](async () -> {
                await release.Task.WaitAsync(watchdog)
                return await process.ServerShutdownAsync(serverId).WaitAsync(watchdog)
            }))
        }
        let hooks = RequestPipelineHooks{OnNotification: (_, _, _) -> {
            invoke()
            return Task.CompletedTask
        }}
        using let engine = process.OpenEngine(LaunchConfiguration(dataDirectory: AppContext.BaseDirectory),
            clock: ManualTimeProvider(), requestHooks: hooks)
        serverId = engine.ServerId
        let connection = process.ConnectionOpenTracked(serverId, _ -> { if !notification { invoke() } })
        Assert.NotEqual(0U, connection)
        try {
            let first = notification ? "{\"jsonrpc\":\"2.0\",\"method\":\"fixture.notify\"}" : RequestBody(1, "connect")
            await SendTrackedAsync(process, connection, first)
            Assert.True(await rejected.Task.WaitAsync(watchdog))
            await SendTrackedAsync(process, connection, notification ? first : RequestBody(2, "status.get"))
            await secondInvocation.Task.WaitAsync(watchdog)
            release.SetResult()
            Assert.True(await (await scheduled.Task.WaitAsync(watchdog)).WaitAsync(watchdog))
        } finally { let _ = release.TrySetResult() }
    }

    @Theory
    @InlineData(false)
    @InlineData(true)
    public async func SuspendedSinkRejectsShutdownButItsDeferredWorkCanShutDown(flush bool) Task {
        let process = ProcessScope(HostScopeFixture.CreateRegistry())
        using let engine = process.OpenEngine(LaunchConfiguration(), clock: ManualTimeProvider())
        using let connection = engine.OpenConnection()
        let suspended = TaskCompletionSource[Task](TaskCreationOptions.RunContinuationsAsynchronously)
        let resume = Signal()
        let nextInvocation = Signal()
        let release = Signal()
        let scheduled = TaskCompletionSource[Task[bool]](TaskCreationOptions.RunContinuationsAsynchronously)
        let invoke Func[CancellationToken, Task] = async (token CancellationToken) -> {
            if scheduled.Task.IsCompleted {
                nextInvocation.SetResult()
                return
            }
            await resume.Task.WaitAsync(token)
            let nested = process.ServerShutdownAsync(engine.ServerId)
            if !nested.IsCompletedSuccessfully || nested.Result {
                scheduled.SetResult(Task.FromResult(false))
                return
            }
            let disposal = engine.DisposeAsync().AsTask()
            if !(disposal.Exception?.InnerException is InvalidOperationException) {
                scheduled.SetResult(Task.FromResult(false))
                return
            }
            scheduled.SetResult(Task.Run[bool](async () -> {
                await release.Task.WaitAsync(watchdog)
                return await process.ServerShutdownAsync(engine.ServerId).WaitAsync(watchdog)
            }))
        }
        let pipe = Pipe()
        let serving = connection.RunFramedAsync(pipe.Reader, FramingKind.Ndjson, CallbackSink(flush, invoke, suspended),
            engine.Clock, () -> {}, CancellationToken.None)
        try {
            let _ = await pipe.Writer.WriteAsync(Encoding.UTF8.GetBytes(RequestBody(1, "status.get") + "\n")).AsTask().WaitAsync(watchdog)
            Assert.False((await suspended.Task.WaitAsync(watchdog)).IsCompleted)
            resume.SetResult()
            let deferred = await scheduled.Task.WaitAsync(watchdog)
            Assert.False(deferred.IsCompleted)
            let _ = await pipe.Writer.WriteAsync(Encoding.UTF8.GetBytes(RequestBody(2, "status.get") + "\n")).AsTask().WaitAsync(watchdog)
            await nextInvocation.Task.WaitAsync(watchdog)
            release.SetResult()
            Assert.True(await deferred.WaitAsync(watchdog))
        } finally {
            let _ = resume.TrySetResult()
            let _ = release.TrySetResult()
            pipe.Writer.Complete()
            await serving.WaitAsync(watchdog)
        }
    }

    @Fact
    public async func ShutdownReportsTheFirstFailureInOrdinalOrderAndRetriesUnfinishedSessions() Task {
        let process = ProcessScope(HostScopeFixture.CreateRegistry())
        Assert.True(process.Logging.TryRegisterHostSink())
        using let engine = process.OpenEngine(LaunchConfiguration(), clock: ManualTimeProvider(), captureHostLogs: true)
        using let connection = engine.OpenConnection()
        let pending = Channel.CreateUnbounded[JsonElement]()
        let calls = ConcurrentQueue[string]()
        var fail = true
        using let last = engine.OpenSession(CancellationToken.None, publicId: "z", disposeResource: (_, _) -> {
            calls.Enqueue("z")
            return Task.CompletedTask
        }, suppressStart: true)
        using let second = engine.OpenSession(CancellationToken.None, publicId: "b", disposeResource: (_, _) -> {
            calls.Enqueue("b")
            return fail ? Task.FromException(InvalidOperationException("second failure")) : Task.CompletedTask
        }, suppressStart: true)
        using let first = engine.OpenSession(CancellationToken.None, publicId: "a", disposeResource: (_, _) -> {
            calls.Enqueue("a")
            if fail { return Task.FromException(InvalidOperationException("first failure")) }
            WriteSessionLog(engine, "a", "retry")
            return Task.CompletedTask
        }, suppressStart: true)
        let pipe = Pipe()
        let flushStarted = Signal()
        let releaseFlush = Signal()
        let sink = GatedSink(pending.Writer, 2, flushStarted, releaseFlush)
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
            Assert.True(engine.HostEvents.LogRecords!!.TryRead(out let log))
            Assert.Equal("retry", log.Payload.GetProperty("message").GetString())
        } finally {
            let _ = releaseFlush.TrySetResult()
            pipe.Writer.Complete()
            await serving.WaitAsync(watchdog)
        }
    }

    @Fact
    public async func RuntimeShutdownRetriesFaultedSessionCleanup() Task {
        var cleanups = 0
        var releases = 0
        let host = RecordingHost(cleanup: (_ SessionScope) -> {
            if Interlocked.Increment(ref cleanups) == 1 {
                return Task.FromException(InvalidOperationException("Session cleanup failed."))
            }
            return Task.CompletedTask
        })
        host.ReleasePreparation.SetResult()
        let process = ProcessScope(HostScopeFixture.CreateRegistry(host))
        using let engine = process.OpenEngine(LaunchConfiguration())
        using let connection = engine.OpenConnection()
        using let session = engine.OpenSession(CancellationToken.None, publicId: "retry-cleanup", disposeResource: (_, _) -> {
            let _ = Interlocked.Increment(ref releases)
            return Task.CompletedTask
        })
        let replies = Channel.CreateUnbounded[JsonElement]()
        let pipe = Pipe()
        let sink = GatedSink(replies.Writer, -1, Signal(), Signal())
        let serving = connection.RunFramedAsync(pipe.Reader, FramingKind.Ndjson, sink, engine.Clock, () -> {}, CancellationToken.None)
        try {
            let _ = await pipe.Writer.WriteAsync(Encoding.UTF8.GetBytes(RequestBody(1, "runtime.shutdown") + "\n")).AsTask().WaitAsync(watchdog)
            let failure = (await replies.Reader.ReadAsync().AsTask().WaitAsync(watchdog)).GetProperty("error")
            Assert.Equal(-32603, failure.GetProperty("code").GetInt32())
            Assert.Contains("Session cleanup failed.", failure.GetProperty("message").GetString()!!)
            Assert.Same(session, engine.FindSession(session.PublicId))
            Assert.False(session.CloseCompletion.IsCompleted)
            Assert.Equal(0, releases)

            let _ = await pipe.Writer.WriteAsync(Encoding.UTF8.GetBytes(RequestBody(2, "runtime.shutdown") + "\n")).AsTask().WaitAsync(watchdog)
            Assert.Equal("{}", (await replies.Reader.ReadAsync().AsTask().WaitAsync(watchdog)).GetProperty("result").GetRawText())
            await session.CloseCompletion.WaitAsync(watchdog)
            Assert.False(engine.Routes.IsRegistered(session.Route!!.Key))
            Assert.Equal(2, cleanups)
            Assert.Equal(1, releases)
        } finally {
            pipe.Writer.Complete()
            await serving.WaitAsync(watchdog)
        }
    }

    @Theory
    @InlineData(false)
    @InlineData(true)
    public async func ServerShutdownCancelsAtThirtySecondsAndAbandonsTheDrainAfterFive(jumpThroughDrain bool) Task {
        let clock = ShutdownClock()
        let host = RecordingHost()
        host.ReleasePreparation.SetResult()
        let process = ProcessScope(HostScopeFixture.CreateRegistry(host))
        let warning = Signal()
        using let stderr = ActionWriter((line string) -> {
            if line.Contains("[WARNING] Shutdown work ended.", StringComparison.Ordinal) { let _ = warning.TrySetResult() }
        })
        using let temp = TestTempDirectory("shutdown-fence")
        using let originalStderr = StringWriter()
        let data = WrapperArgumentTests.PrivateDataDirectory(temp)
        let argv = ReadOnlyMemory[uint8](Encoding.UTF8.GetBytes(JsonSerializer.Serialize([]string{"--data-dir=$data", "--log-level=warn"})))
        let knobs = EnvironmentKnobRegistry(LogEnvironment(Dictionary[string, string?]()), clock)
        var originalId = 0U
        if jumpThroughDrain {
            originalId = EmbeddedHostStart.Start(process, argv, nil, 0U, originalStderr, knobs, clock, standalone: true)
            Assert.NotEqual(0U, originalId)
        }
        let id = EmbeddedHostStart.Start(process, argv, nil, 0U, stderr, knobs, clock, standalone: true)
        Assert.NotEqual(0U, id)
        using let engine = process.FindServer(id)!!
        Assert.Equal(!jumpThroughDrain, engine.OwnedStderr != nil)
        Assert.False(engine.LaunchConfiguration.FileLoggingEnabled)
        if jumpThroughDrain {
            Assert.True(await process.HostShutdownAsync(originalId).WaitAsync(watchdog))
            host.Calls.Clear()
        }
        let disposing = Signal()
        let cancelled = Signal()
        let release = Signal()
        let laterDisposal = Signal()
        using let first = engine.OpenSession(CancellationToken.None, publicId: "a", disposeResource: async (_, token) -> {
            using let registration = token.Register(() -> cancelled.SetResult())
            disposing.SetResult()
            await release.Task.WaitAsync(watchdog)
        })
        using let later = engine.OpenSession(CancellationToken.None, publicId: "b", disposeResource: (_, _) -> {
            laterDisposal.SetResult()
            return Task.CompletedTask
        })
        let shutdown = process.ServerShutdownAsync(engine.ServerId)
        try {
            await clock.WaitForDeadlineAsync(watchdog)
            await disposing.Task.WaitAsync(watchdog)
            let attempt = CurrentAttempt(engine)
            Assert.False(cancelled.Task.IsCompleted)
            if jumpThroughDrain { clock.Advance(TimeSpan.FromSeconds(35)) }
            else {
                clock.Advance(TimeSpan.FromSeconds(29))
                Assert.False(cancelled.Task.IsCompleted)
                clock.Advance(TimeSpan.FromSeconds(1))
                await cancelled.Task.WaitAsync(watchdog)
                await clock.WaitForDrainTimersAsync(watchdog)
                Assert.False(shutdown.IsCompleted)
                clock.Advance(TimeSpan.FromSeconds(5))
            }
            await cancelled.Task.WaitAsync(watchdog)
            Assert.False(await shutdown.WaitAsync(watchdog))
            Assert.False(attempt.Stopped.IsCompleted)

            let retryWaiting = Signal()
            engine.Shutdown.OnSelectionWait = pending -> {
                if Object.ReferenceEquals(pending, attempt.Stopped) { let _ = retryWaiting.TrySetResult() }
            }
            let retry = process.ServerShutdownAsync(engine.ServerId)
            await clock.WaitForDeadlineAsync(watchdog)
            await retryWaiting.Task.WaitAsync(watchdog)
            clock.Advance(TimeSpan.FromSeconds(29))
            Assert.False(retry.IsCompleted)
            clock.Advance(TimeSpan.FromSeconds(1))
            Assert.False(await retry.WaitAsync(watchdog))
            Assert.Same(attempt, CurrentAttempt(engine))
            Assert.Equal([]string{"prepare"}, host.Calls.ToArray())

            Assert.True(process.ServerBeginShutdown(engine.ServerId))
            Assert.False(process.ServerBeginShutdown(0U))
            Assert.True(await process.HostShutdownAsync(engine.ServerId).WaitAsync(watchdog))
            Assert.False(attempt.Completion.IsCompleted)
            Assert.Equal([]string{"prepare", "finalize"}, host.Calls.ToArray())
            Assert.False(warning.Task.IsCompleted)

            release.SetResult()
            let _ = await Assert.ThrowsAnyAsync[OperationCanceledException](() -> attempt.Completion.WaitAsync(watchdog))
            await attempt.Stopped.WaitAsync(watchdog)
            await warning.Task.WaitAsync(watchdog)
            Assert.Equal(1, stderr.Written)
            Assert.Empty(originalStderr.ToString())
            Assert.False(laterDisposal.Task.IsCompleted)
            Assert.Equal([]string{"prepare", "finalize"}, host.Calls.ToArray())
            Assert.False(await shutdown)
            Assert.False(await retry)
        } finally {
            let _ = release.TrySetResult()
            await process.Logging.StopStderrAsync().WaitAsync(watchdog)
        }
    }

    @Fact
    public async func SessionShutdownWaitsForAfterResponseWork() Task {
        let postStarted = Signal()
        let releasePost = Signal()
        let disposing = Signal()
        let settled = Signal()
        let releaseHandler = Signal()
        settled.SetResult()
        releaseHandler.SetResult()
        let registrar = DrainFixture(Signal(), settled, releaseHandler, Signal(), afterResponse: (token CancellationToken) -> {
            postStarted.SetResult()
            return releasePost.Task.WaitAsync(token)
        })
        let process = ProcessScope(HostScopeFixture.CreateRegistry(registrar: registrar))
        using let engine = process.OpenEngine(LaunchConfiguration(), contract: SettlementRoutes())
        using let session = engine.OpenSession(CancellationToken.None, publicId: "leased", disposeResource: (_, _) -> {
            disposing.SetResult()
            return Task.CompletedTask
        })
        let replies = Channel.CreateUnbounded[JsonElement]()
        let connection = OpenTracked(process, engine, replies.Writer)
        try {
            await SendTrackedAsync(process, connection, RequestBody(1, "fixture.work", "{\"sessionId\":\"leased\"}"))
            Assert.True((await replies.Reader.ReadAsync().AsTask().WaitAsync(watchdog)).GetProperty("result").GetBoolean())
            await postStarted.Task.WaitAsync(watchdog)
            let shutdown = session.ShutdownAsync(SessionShutdownKind.ServerShutdown, CancellationToken.None)
            Assert.False(disposing.Task.IsCompleted)
            releasePost.SetResult()
            await shutdown.WaitAsync(watchdog)
            Assert.True(disposing.Task.IsCompletedSuccessfully)
            Assert.True(await process.ConnectionCloseAndWaitAsync(connection, 1000U).WaitAsync(watchdog))
        } finally {
            let _ = releasePost.TrySetResult()
        }
    }

    @Fact
    public async func SessionShutdownDrainsHandlersAndAllowsSettlementDuringDisposal() Task {
        let entered = Signal()
        let settled = Signal()
        let release = Signal()
        let disposing = Signal()
        let disposeSettled = Signal()
        let registrar = DrainFixture(entered, settled, release, disposeSettled)
        let process = ProcessScope(HostScopeFixture.CreateRegistry(registrar: registrar))
        using let engine = process.OpenEngine(LaunchConfiguration(), contract: SettlementRoutes())
        using let session = engine.OpenSession(CancellationToken.None, publicId: "leased", disposeResource: (_, token) -> {
            disposing.SetResult()
            return disposeSettled.Task.WaitAsync(watchdog, token)
        })
        let replies = Channel.CreateUnbounded[JsonElement]()
        let connection = OpenTracked(process, engine, replies.Writer)
        Assert.NotEqual(0U, connection)
        let live = process.FindConnection(connection)!!
        using let settlement = live.RegisterSettlement("fixture.settle", session.PublicId, JsonElement.Parse("2"))
        using let disposerSettlement = live.RegisterSettlement("fixture.dispose.settle", session.PublicId, JsonElement.Parse("3"))
        let args = "{\"sessionId\":\"leased\"}"
        try {
            await SendTrackedAsync(process, connection, RequestBody(1, "fixture.work", args))
            await entered.Task.WaitAsync(watchdog)
            engine.FinishShutdownPreparation()
            let shutdown = session.ShutdownAsync(SessionShutdownKind.ServerShutdown, CancellationToken.None)
            Assert.False(disposing.Task.IsCompleted)

            await SendTrackedAsync(process, connection, RequestBody(2, "fixture.settle", args))
            Assert.True((await replies.Reader.ReadAsync().AsTask().WaitAsync(watchdog)).GetProperty("result").GetBoolean())
            Assert.True(settled.Task.IsCompletedSuccessfully)
            Assert.False(disposing.Task.IsCompleted)
            release.SetResult()
            Assert.True((await replies.Reader.ReadAsync().AsTask().WaitAsync(watchdog)).GetProperty("result").GetBoolean())
            await disposing.Task.WaitAsync(watchdog)
            Assert.False(shutdown.IsCompleted)
            await SendTrackedAsync(process, connection, RequestBody(4, "fixture.dispose.settle", args))
            let rejected = await replies.Reader.ReadAsync().AsTask().WaitAsync(watchdog)
            Assert.Equal(-32000, rejected.GetProperty("error").GetProperty("code").GetInt32())
            await SendTrackedAsync(process, connection, RequestBody(3, "fixture.dispose.settle", args))
            Assert.True((await replies.Reader.ReadAsync().AsTask().WaitAsync(watchdog)).GetProperty("result").GetBoolean())
            await shutdown.WaitAsync(watchdog)
            Assert.True(await process.ConnectionCloseAndWaitAsync(connection, 1000U).WaitAsync(watchdog))
        } finally {
            let _ = release.TrySetResult()
            let _ = disposeSettled.TrySetResult()
        }
    }

    @Theory
    @InlineData(false)
    @InlineData(true)
    public async func SessionShutdownWaitsForSettlementAndDoesNotReleaseResourceTwice(retry bool) Task {
        let disposing = Signal()
        let settled = Signal()
        let release = Signal()
        let registrar = DrainFixture(Signal(), Signal(), Signal(), settled, release)
        let process = ProcessScope(HostScopeFixture.CreateRegistry(registrar: registrar))
        using let engine = process.OpenEngine(LaunchConfiguration(), contract: SettlementRoutes())
        using let cancel = CancellationTokenSource()
        var disposals int32 = 0
        using let session = engine.OpenSession(CancellationToken.None, publicId: "leased", disposeResource: (_, _) -> {
            disposals += 1
            let _ = disposing.TrySetResult()
            settled.Task.WaitAsync(watchdog).GetAwaiter().GetResult()
            return Task.CompletedTask
        })
        let replies = Channel.CreateUnbounded[JsonElement]()
        let connection = OpenTracked(process, engine, replies.Writer)
        Assert.NotEqual(0U, connection)
        using let settlement = process.FindConnection(connection)!!.RegisterSettlement("fixture.dispose.settle", session.PublicId, JsonElement.Parse("1"))
        engine.FinishShutdownPreparation()
        let started = TestLiveness.RunDedicated[Task](() -> session.ShutdownAsync(SessionShutdownKind.ServerShutdown, cancel.Token))
        try {
            await disposing.Task.WaitAsync(watchdog)
            await SendTrackedAsync(process, connection, RequestBody(1, "fixture.dispose.settle", "{\"sessionId\":\"leased\"}"))
            let shutdown = await started.WaitAsync(watchdog)
            Assert.False(session.IsClosing)
            Assert.False(shutdown.IsCompleted)
            var retried Task? = nil
            if retry {
                cancel.Cancel()
                let _ = await Assert.ThrowsAnyAsync[OperationCanceledException](() -> shutdown.WaitAsync(watchdog))
                Assert.False(session.IsClosing)
                retried = session.ShutdownAsync(SessionShutdownKind.ServerShutdown, CancellationToken.None)
                Assert.False(retried.IsCompleted)
            }
            release.SetResult()
            Assert.True((await replies.Reader.ReadAsync().AsTask().WaitAsync(watchdog)).GetProperty("result").GetBoolean())
            await (retried ?? shutdown).WaitAsync(watchdog)
            Assert.Equal(1, disposals)
            Assert.True(session.IsClosing)
            Assert.True(await process.ConnectionCloseAndWaitAsync(connection, 1000U).WaitAsync(watchdog))
        } finally {
            let _ = release.TrySetResult()
        }
    }

    @Fact
    public async func SessionShutdownWaitsForSettlementAdmittedBeforeDisposalAcrossRetry() Task {
        let disposing = Signal()
        let settling = Signal()
        let release = Signal()
        let registrar = DrainFixture(Signal(), Signal(), Signal(), settling, release)
        let process = ProcessScope(HostScopeFixture.CreateRegistry(registrar: registrar))
        using let engine = process.OpenEngine(LaunchConfiguration(), contract: SettlementRoutes())
        using let cancel = CancellationTokenSource()
        var disposals int32 = 0
        using let session = engine.OpenSession(CancellationToken.None, publicId: "leased", disposeResource: (_, _) -> {
            disposals += 1
            let _ = disposing.TrySetResult()
            return Task.CompletedTask
        })
        let replies = Channel.CreateUnbounded[JsonElement]()
        let connection = OpenTracked(process, engine, replies.Writer)
        Assert.NotEqual(0U, connection)
        using let settlement = process.FindConnection(connection)!!.RegisterSettlement("fixture.dispose.settle", session.PublicId, JsonElement.Parse("1"))
        engine.FinishShutdownPreparation()
        try {
            // The settlement holds its lease; no ordinary request is active.
            await SendTrackedAsync(process, connection, RequestBody(1, "fixture.dispose.settle", "{\"sessionId\":\"leased\"}"))
            await settling.Task.WaitAsync(watchdog)
            let shutdown = session.ShutdownAsync(SessionShutdownKind.ServerShutdown, cancel.Token)
            // Give an unguarded disposer time to start.
            let _ = await Task.WhenAny(shutdown, disposing.Task, Task.Delay(TimeSpan.FromMilliseconds(200))).WaitAsync(watchdog)
            Assert.False(disposing.Task.IsCompleted)
            Assert.False(shutdown.IsCompleted)

            cancel.Cancel()
            let _ = await Assert.ThrowsAnyAsync[OperationCanceledException](() -> shutdown.WaitAsync(watchdog))
            Assert.False(session.IsClosing)
            let retried = session.ShutdownAsync(SessionShutdownKind.ServerShutdown, CancellationToken.None)
            let _ = await Task.WhenAny(retried, disposing.Task, Task.Delay(TimeSpan.FromMilliseconds(200))).WaitAsync(watchdog)
            Assert.False(disposing.Task.IsCompleted)
            Assert.False(retried.IsCompleted)

            release.SetResult()
            Assert.True((await replies.Reader.ReadAsync().AsTask().WaitAsync(watchdog)).GetProperty("result").GetBoolean())
            await retried.WaitAsync(watchdog)
            Assert.Equal(1, Volatile.Read(in disposals))
            Assert.True(session.IsClosing)
            Assert.True(await process.ConnectionCloseAndWaitAsync(connection, 1000U).WaitAsync(watchdog))
        } finally {
            let _ = release.TrySetResult()
        }
    }

    @Fact
    public async func UnframedCloseHookCannotJoinItsEngineDisposal() Task {
        let host = RecordingHost(onClose: (engine EngineScope) -> {
            Assert.True(engine.DisposeAsync().AsTask().Wait(watchdog))
        })
        let process = ProcessScope(HostScopeFixture.CreateRegistry(host))
        using let engine = process.OpenEngine(LaunchConfiguration())
        using let connection = engine.OpenConnection()

        await engine.DisposeAsync().AsTask().WaitAsync(watchdog)
        Assert.True(host.Closed.Task.IsCompletedSuccessfully)
        Assert.False(connection.IsOpen())
    }

    @Fact
    public async func UnframedCloseHookStartsDisposalOfRunningEngine() Task {
        let finalizing = Signal()
        let releaseFinalizer = Signal()
        let host = RecordingHost(finish: (_ EngineScope) -> {
            finalizing.SetResult()
            return releaseFinalizer.Task
        }, onClose: (engine EngineScope) -> {
            Assert.True(engine.DisposeAsync().AsTask().Wait(watchdog))
        })
        let process = ProcessScope(HostScopeFixture.CreateRegistry(host))
        using let engine = process.OpenEngine(LaunchConfiguration())
        using let session = engine.OpenSession(CancellationToken.None)
        using let connection = engine.OpenConnection()
        try {
            connection.Dispose()
            await host.Closed.Task.WaitAsync(watchdog)
            await finalizing.Task.WaitAsync(watchdog)
            Assert.True(session.IsClosing)
            let disposal = engine.DisposeAsync().AsTask()
            Assert.False(disposal.IsCompleted)
            releaseFinalizer.SetResult()
            await disposal.WaitAsync(watchdog)
        } finally { let _ = releaseFinalizer.TrySetResult() }
    }

    @Fact
    public async func FinalizerCanJoinFetchWaitingForHeaders() Task {
        using let listener = TcpListener(IPAddress.Loopback, 0)
        listener.Start()
        using let requestLifetime = CancellationTokenSource()
        let fetchStarted = TaskCompletionSource[Task[FetchStream]](TaskCreationOptions.RunContinuationsAsynchronously)
        let host = RecordingHost(finish: async (_ EngineScope) -> {
            let opening = await fetchStarted.Task
            let _ = await Assert.ThrowsAnyAsync[OperationCanceledException](() -> opening)
        })
        let process = ProcessScope(HostScopeFixture.CreateRegistry(host))
        using let engine = process.OpenEngine(LaunchConfiguration(offline: true))
        let opening = engine.Fetch.OpenAsync(FetchRequest(Uri("http://${listener.LocalEndpoint}/")), requestLifetime.Token)
        fetchStarted.SetResult(opening)
        try {
            using let peer = await listener.AcceptTcpClientAsync().WaitAsync(watchdog)
            using let reader = StreamReader(peer.GetStream(), Encoding.ASCII)
            for {
                let line = await reader.ReadLineAsync().WaitAsync(watchdog)
                Assert.NotNull(line)
                if line == "" { break }
            }
            Assert.False(opening.IsCompleted)
            await engine.DisposeAsync().AsTask().WaitAsync(watchdog)
            Assert.True(opening.IsCanceled)
            Assert.Equal([]string{"finalize"}, host.Calls.ToArray())
        } finally {
            requestLifetime.Cancel()
        }
    }

    @Fact
    public async func FinalizerCanDisposeItsEngineWithoutUnblockingIndependentDisposal() Task {
        let reentered = Signal()
        let release = Signal()
        let host = RecordingHost(finish: async (engine EngineScope) -> {
            await Task.Yield()
            engine.Dispose()
            await engine.DisposeAsync().AsTask().WaitAsync(watchdog)
            reentered.SetResult()
            await release.Task.WaitAsync(watchdog)
        })
        let process = ProcessScope(HostScopeFixture.CreateRegistry(host))
        using let engine = process.OpenEngine(LaunchConfiguration(), clock: ManualTimeProvider())
        let finalizing = process.HostShutdownAsync(engine.ServerId)
        try {
            await reentered.Task.WaitAsync(watchdog)
            let joined = engine.DisposeAsync().AsTask()
            Assert.False(joined.IsCompleted)
            Assert.False(finalizing.IsCompleted)
            release.SetResult()
            Assert.True(await finalizing.WaitAsync(watchdog))
            await joined.WaitAsync(watchdog)
            Assert.Equal([]string{"finalize"}, host.Calls.ToArray())
        } finally {
            let _ = release.TrySetResult()
        }
    }

    @Theory
    @InlineData(false)
    @InlineData(true)
    public async func AllClosePathsRespectTheClaimAndDrainCancellationCallbacks(hostClaimsFirst bool) Task {
        let started = TaskCompletionSource[CancellationToken](TaskCreationOptions.RunContinuationsAsynchronously)
        let releaseWorker = Signal()
        let callbackEntered = Signal()
        let releaseCallback = Signal()
        let host = RecordingHost(async (token CancellationToken) -> {
            using let registration = NonblockingCancellationRegistration(token.UnsafeRegister(_ -> {
                callbackEntered.SetResult()
                let _ = releaseCallback.Task.Wait(watchdog)
            }, nil))
            started.SetResult(token)
            await releaseWorker.Task.WaitAsync(watchdog)
        })
        host.ReleasePreparation.SetResult()
        let clock = ManualTimeProvider()
        let process = ProcessScope(HostScopeFixture.CreateRegistry(host))
        using let engine = process.OpenEngine(LaunchConfiguration(), clock: clock)
        let graceful = process.ServerShutdownAsync(engine.ServerId)
        try {
            let token = await started.Task.WaitAsync(watchdog)
            let attempt = CurrentAttempt(engine)
            clock.Advance(TimeSpan.FromSeconds(30))
            Assert.True(token.IsCancellationRequested)
            await callbackEntered.Task.WaitAsync(watchdog)
            releaseWorker.SetResult()
            let _ = await Assert.ThrowsAnyAsync[OperationCanceledException](() -> attempt.Completion.WaitAsync(watchdog))

            var hostClose Task[bool]? = nil
            if hostClaimsFirst { hostClose = process.HostShutdownAsync(engine.ServerId) }
            else { engine.Dispose() }
            let joined = engine.DisposeAsync(clock).AsTask()
            engine.Dispose()
            Assert.Same(engine, process.FindServer(engine.ServerId))
            Assert.DoesNotContain("finalize", host.Calls)
            Assert.False(joined.IsCompleted)
            Assert.False(await process.HostShutdownAsync(engine.ServerId).WaitAsync(watchdog))

            releaseCallback.SetResult()
            if let claimed = hostClose { Assert.True(await claimed.WaitAsync(watchdog)) }
            await joined.WaitAsync(watchdog)
            Assert.False(await graceful.WaitAsync(watchdog))
            Assert.Equal([]string{"prepare", "shutdown", "finalize"}, host.Calls.ToArray())
            Assert.Null(process.FindServer(engine.ServerId))
        } finally {
            let _ = releaseWorker.TrySetResult()
            let _ = releaseCallback.TrySetResult()
        }
    }

    @Theory
    @InlineData(false)
    @InlineData(true)
    public async func FinalizationClaimsShutdownAndWaitsForItsDrain(expire bool) Task {
        let entered = Signal()
        let cancelled = Signal()
        let release = Signal()
        var reenter Func[Task[bool]] = () -> Task.FromResult(true)
        let host = RecordingHost(async (token CancellationToken) -> {
            Assert.False(await reenter().WaitAsync(watchdog))
            using let cancellation = token.Register(() -> cancelled.SetResult())
            entered.SetResult()
            await release.Task.WaitAsync(watchdog)
        })
        host.ReleasePreparation.SetResult()
        let clock = ManualTimeProvider()
        let process = ProcessScope(HostScopeFixture.CreateRegistry(host))
        using let engine = process.OpenEngine(LaunchConfiguration(), clock: clock)
        reenter = () -> process.HostShutdownAsync(engine.ServerId)
        let graceful = process.ServerShutdownAsync(engine.ServerId)
        try {
            await entered.Task.WaitAsync(watchdog)
            let finalizing = process.HostShutdownAsync(engine.ServerId)
            await cancelled.Task.WaitAsync(watchdog)
            Assert.False(finalizing.IsCompleted)
            Assert.DoesNotContain("finalize", host.Calls)
            Assert.False(await process.HostShutdownAsync(engine.ServerId).WaitAsync(watchdog))
            Assert.False(await process.ServerShutdownAsync(engine.ServerId).WaitAsync(watchdog))

            if expire { clock.Advance(TimeSpan.FromSeconds(5)) }
            else { release.SetResult() }
            Assert.True(await finalizing.WaitAsync(watchdog))
            Assert.Equal([]string{"prepare", "shutdown", "finalize"}, host.Calls.ToArray())
            if expire { Assert.False(graceful.IsCompleted) }
        } finally {
            let _ = release.TrySetResult()
        }
        Assert.False(await graceful.WaitAsync(watchdog))
    }

    @Fact
    public func AuthenticatedAttachmentStartsANewOwnershipPeriod() {
        let host = RecordingHost()
        let process = ProcessScope(HostScopeFixture.CreateRegistry(host))
        using let engine = process.OpenEngine(LaunchConfiguration(keepOwnerlessSessions: TimeSpan.FromMinutes(1)),
            connectionToken: ConnectionToken.From("t"))
        using let first = engine.OpenConnection(authenticated: true, transport: ConnectionTransport.Stdio)
        using let session = engine.OpenSession(CancellationToken.None, owner: first)
        first.Dispose()
        Assert.Equal([]string{"orphaned", "closed"}, host.Calls.ToArray())

        using let replacement = engine.OpenConnection()
        let _ = replacement.AttachSession(session)
        Assert.False(replacement.HasOwningAttachment(session))
        replacement.MarkAuthenticated()
        Assert.True(replacement.HasOwningAttachment(session))
        replacement.Dispose()
        Assert.Equal([]string{"orphaned", "closed", "orphaned", "closed"}, host.Calls.ToArray())
    }

    @Fact
    public async func HostFinalizationNotifiesOnlyTheLastOwnerAndFlushesAcceptedLogs() Task {
        let host = RecordingHost()
        let process = ProcessScope(HostScopeFixture.CreateRegistry(host))
        Assert.True(process.Logging.TryRegisterHostSink())
        using let engine = process.OpenEngine(LaunchConfiguration(keepOwnerlessSessions: TimeSpan.FromMinutes(1)), captureHostLogs: true)
        using let first = engine.OpenConnection(authenticated: true)
        using let second = engine.OpenConnection(authenticated: true)
        using let session = engine.OpenSession(CancellationToken.None, owner: first, suppressStart: true)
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
            WriteSessionLog(engine, session.PublicId, "pending at close")
            shutdown = process.HostShutdownAsync(engine.ServerId)
            Assert.Null(process.FindServer(engine.ServerId))
            Assert.False(shutdown.IsCompleted)
        } finally {
            releasePump.Set()
        }
        Assert.True(await shutdown.WaitAsync(watchdog))
        let logs = engine.HostEvents.LogRecords!!
        Assert.True(logs.TryRead(out let record))
        Assert.Equal("pending at close", record.Payload.GetProperty("message").GetString())
        Assert.Equal(session.PublicId, record.Scope.SessionId)
        Assert.False(await logs.WaitToReadAsync().AsTask().WaitAsync(watchdog))
    }

    private func Signal() TaskCompletionSource -> TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously)

    private func CurrentAttempt(engine EngineScope) ServerShutdown.Attempt {
        lock engine.SessionGate { return engine.Shutdown.CurrentAttemptLocked!! }
    }

    private func WriteSessionLog(engine EngineScope, sessionId string, message string) {
        let fields = JsonElement.Parse("{\"session_id\":\"" + JsonEncodedText.Encode(sessionId).ToString() + "\"}")
        // These fixtures assert on accepted logs; let the offer reenter the gate on this thread.
        lock engine.SessionGate {
            engine.Process.Logging.Write(RuntimeLogLevel.Info, "test", message, fields, engine)
        }
    }

    private func OpenTracked(process ProcessScope, engine EngineScope, replies ChannelWriter[JsonElement]) uint32 ->
        process.ConnectionOpenTracked(engine.ServerId, bytes -> {
            let text = Encoding.UTF8.GetString(bytes.Span)
            let _ = replies.TryWrite(JsonElement.Parse(text.Substring(text.IndexOf("\r\n\r\n", StringComparison.Ordinal) + 4)))
        })

    private func RequestBody(id int32, method string, args string = "{}") string ->
        "{\"jsonrpc\":\"2.0\",\"id\":$id,\"method\":\"$method\",\"params\":$args}"

    private async func SendTrackedAsync(process ProcessScope, connection uint32, body string) Task {
        let bytes = Encoding.UTF8.GetBytes("Content-Length: ${body.Length}\r\n\r\n$body")
        Assert.True(await process.ConnectionWriteAsync(connection, bytes).WaitAsync(watchdog))
    }

    private func SettlementRoutes() []NativeContractRoute -> []NativeContractRoute{
        NativeContractRoute("fixture.work", "session", "fixture.work", true, nil, ContractAccess(false, false, false), "stable", "fixture", "public", false),
        NativeContractRoute("fixture.settle", "session", "fixture.settle", true, nil, ContractAccess(false, false, false), "stable", "fixture", "public", false),
        NativeContractRoute("fixture.dispose.settle", "session", "fixture.dispose.settle", true, nil, ContractAccess(false, false, false), "stable", "fixture", "public", false)
    }

    private class DrainFixture(entered TaskCompletionSource, settled TaskCompletionSource, release TaskCompletionSource,
                               disposeSettled TaskCompletionSource, releaseDisposerSettlement TaskCompletionSource? = nil,
                               afterResponse Func[CancellationToken, Task]? = nil,
                               reenter Func[CancellationToken, Task]? = nil, registerShutdown bool = false,
                               directReentry bool = false)
            : INativeHandlerRegistrar {
        public prop FeatureId string -> "fixture"
        public func RegisterNativeHandlers(registry NativeHandlerRegistry) {
            if registerShutdown { ServerShutdown.Register(registry) }
            registry.RegisterSession("fixture.work", async (_, _, token) -> {
                if let nested = reenter {
                    if directReentry { await nested.Invoke(token) }
                    else { RuntimeContext.Dispatch.Current!!.RunAfterResponse(nested) }
                    return JsonElement.Parse("true")
                }
                if afterResponse != nil { RuntimeContext.Dispatch.Current!!.RunAfterResponse(afterResponse) }
                entered.SetResult()
                await settled.Task.WaitAsync(token)
                await release.Task.WaitAsync(token)
                return JsonElement.Parse("true")
            })
            registry.RegisterSession("fixture.settle", (_, _, _) -> {
                settled.SetResult()
                return Task.FromResult(JsonElement.Parse("true"))
            })
            registry.RegisterSession("fixture.dispose.settle", async (_, _, token) -> {
                disposeSettled.SetResult()
                if let releaseSettlement = releaseDisposerSettlement { await releaseSettlement.Task.WaitAsync(token) }
                return JsonElement.Parse("true")
            })
        }
    }

    private class RecordingHost(stop Func[CancellationToken, Task]? = nil, finish Func[EngineScope, Task]? = nil,
                                onClose Action[EngineScope]? = nil, authorize Func[CancellationToken, Task]? = nil,
                                cleanup Func[SessionScope, Task]? = nil)
            : SessionHost, IHostProtocolEngine {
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
            return authorize?.Invoke(token) ?? Task.CompletedTask
        }

        internal override func PrepareServerShutdownAsync(engine EngineScope, token CancellationToken) Task {
            Calls.Enqueue("prepare")
            let _ = Preparing.TrySetResult()
            return ReleasePreparation.Task.WaitAsync(token)
        }

        internal override func ShutdownServerAsync(engine EngineScope, token CancellationToken) Task {
            Calls.Enqueue("shutdown")
            return stop?.Invoke(token) ?? Task.CompletedTask
        }

        internal override func CleanupSessionAsync(session SessionScope) Task ->
            cleanup?.Invoke(session) ?? Task.CompletedTask

        internal override func FinalizeServerShutdownAsync(engine EngineScope) Task {
            Calls.Enqueue("finalize")
            return finish?.Invoke(engine) ?? Task.CompletedTask
        }

        internal override func ConnectionClosed(connection ConnectionScope) {
            Calls.Enqueue("closed")
            onClose?.Invoke(connection.Engine)
            let _ = Closed.TrySetResult()
        }
        internal override func SessionOrphaned(session SessionScope) -> Calls.Enqueue("orphaned")
    }

    private class CallbackSink(flush bool, invoke Func[CancellationToken, Task], invoked TaskCompletionSource[Task]) : IOutboundFrameSink {
        public func WriteFrameAsync(frame ReadOnlyMemory[uint8], cancellationToken CancellationToken) ValueTask ->
            flush ? ValueTask.CompletedTask : Run(cancellationToken)

        public func FlushAsync(cancellationToken CancellationToken) ValueTask ->
            flush ? Run(cancellationToken) : ValueTask.CompletedTask

        private func Run(cancellationToken CancellationToken) ValueTask {
            let pending = invoke(cancellationToken)
            let _ = invoked.TrySetResult(pending)
            return ValueTask(pending)
        }
    }

    private class GatedSink(replies ChannelWriter[JsonElement], gatedId int32,
                            started TaskCompletionSource, release TaskCompletionSource) : IOutboundFrameSink {
        private var containsShutdownReply bool

        public func WriteFrameAsync(frame ReadOnlyMemory[uint8], cancellationToken CancellationToken) ValueTask {
            let response = JsonElement.Parse(frame.Span)
            if response.GetProperty("id").GetInt32() == gatedId && response.TryGetProperty("result", out _) {
                containsShutdownReply = true
            }
            let _ = replies.TryWrite(response)
            return ValueTask.CompletedTask
        }

        public func FlushAsync(cancellationToken CancellationToken) ValueTask {
            if !containsShutdownReply { return ValueTask.CompletedTask }
            containsShutdownReply = false
            started.SetResult()
            return ValueTask(release.Task.WaitAsync(cancellationToken))
        }
    }

    private class ShutdownClock : TimeProvider {
        private let inner ManualTimeProvider = ManualTimeProvider()
        private var timestamp int64
        internal let TimerCreated TaskCompletionSource = TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously)
        private let armed Channel[bool] = Channel.CreateUnbounded[bool]()
        private let drainArmed Channel[bool] = Channel.CreateUnbounded[bool]()

        private class ObservedTimer(timer ITimer, armed ChannelWriter[bool], drainArmed ChannelWriter[bool]) : ITimer {
            public func Change(dueTime TimeSpan, period TimeSpan) bool {
                let changed = timer.Change(dueTime, period)
                if changed && dueTime == TimeSpan.FromSeconds(30) {
                    let _ = armed.TryWrite(true)
                }
                if changed && dueTime == TimeSpan.FromSeconds(5) {
                    let _ = drainArmed.TryWrite(true)
                }
                return changed
            }

            public func Dispose() { timer.Dispose() }
            public func DisposeAsync() ValueTask -> timer.DisposeAsync()
        }

        internal func WaitForDeadlineAsync(timeout TimeSpan) Task -> armed.Reader.ReadAsync().AsTask().WaitAsync(timeout)

        internal async func WaitForDrainTimersAsync(timeout TimeSpan) Task {
            // The attempt's cleanup cutoff and the caller's separate drain wait both start at t=30.
            let _ = await drainArmed.Reader.ReadAsync().AsTask().WaitAsync(timeout)
            let _ = await drainArmed.Reader.ReadAsync().AsTask().WaitAsync(timeout)
        }

        internal func Advance(amount TimeSpan) {
            // Make the entire jump visible before waking any timer continuations.
            ElapseWithoutTimers(amount)
            inner.Advance(amount)
        }
        internal func ElapseWithoutTimers(amount TimeSpan) {
            let _ = Interlocked.Add(ref timestamp, amount.Ticks)
        }
        public override func GetTimestamp() int64 -> Volatile.Read(in timestamp)
        public override prop TimestampFrequency int64 -> inner.TimestampFrequency
        public override func CreateTimer(callback TimerCallback, state object?, dueTime TimeSpan, period TimeSpan) ITimer {
            let timer = inner.CreateTimer(callback, state, dueTime, period)
            let _ = TimerCreated.TrySetResult()
            return ObservedTimer(timer, armed.Writer, drainArmed.Writer)
        }
    }
}
