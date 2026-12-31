package Galaxy.Base.Tests.Protocol

import Galaxy.Base.Configuration
import Galaxy.Base.Protocol
import Galaxy.Base.Concurrency
import Galaxy.Base.Time
import Galaxy.Runtime.Core
import Galaxy.Testing.Common
import System
import System.Collections.Concurrent
import System.Collections.Generic
import System.IO.Pipelines
import System.Threading
import System.Threading.Tasks
import Xunit

public class SessionIdleTimeoutTests {
    private let watchdog TimeSpan = TestLiveness.Watchdog
    private let timeout TimeSpan = TimeSpan.FromSeconds(30.0)

    @Fact
    public async func IdleTimeoutClosesAnIdleSessionButTouchesABusyOne() Task {
        let clock = ManualTimeProvider()
        await using let engine = Open(timeout, clock)
        await using let owner = Served(engine)
        let closes = ConcurrentQueue[string]()
        let idle = await Settled(engine, owner.Connection, "idle", closes)
        let busy = await Settled(engine, owner.Connection, "busy", closes)
        var lease IDisposable?
        lock engine.SessionGate { lease = busy.TryLeaseRequest(false) }
        try {
            clock.Advance(timeout - TimeSpan.FromTicks(1))
            Assert.False(idle.IsClosing)
            clock.Advance(TimeSpan.FromTicks(1))
            await engine.IdleSweep!!.LastSweep.WaitAsync(watchdog)
            await idle.CloseCompletion.WaitAsync(watchdog)
            Assert.Equal[string]([]string{"idle:TimedOut"}, closes)
            Assert.Null(engine.FindSession("idle"))
            Assert.False(busy.IsClosing)
            Assert.Equal(TimeSpan.Zero, clock.GetElapsedTime(busy.LastActivity))
        } finally {
            lease?.Dispose()
        }
        clock.Advance(timeout)
        await engine.IdleSweep!!.LastSweep.WaitAsync(watchdog)
        await busy.CloseCompletion.WaitAsync(watchdog)
        Assert.Equal[string]([]string{"idle:TimedOut", "busy:TimedOut"}, closes)
    }

    @Theory
    @InlineData(false)
    @InlineData(true)
    public async func IdleTimeoutEmitsOneRoutineShutdownEvenIfResourceReleaseFails(releaseFails bool) Task {
        let clock = ManualTimeProvider()
        await using let engine = Open(timeout, clock)
        await using let owner = Served(engine)
        let idle = await Settled(engine, owner.Connection, "idle", ConcurrentQueue[string](), () -> {
            if releaseFails { throw InvalidOperationException("Resource release failed.") }
        })
        let events = idle.Route!!.Events
        clock.Advance(timeout)
        await engine.IdleSweep!!.LastSweep.WaitAsync(watchdog)
        Assert.Null(engine.FindSession("idle"))
        let shutdown = Assert.Single(events.Read(nil, 100), record -> record.Type == "session.shutdown")
        let data = shutdown.Snapshot().Data
        Assert.Equal("routine", data.GetProperty("shutdownType").GetString())
        Assert.False(data.TryGetProperty("errorReason", out _))
    }

    @Fact
    public async func StaleSweepNeverClosesASameIdReplacement() Task {
        let clock = ManualTimeProvider()
        await using let engine = Open(nil, clock)
        await using let owner = Served(engine)
        let closes = ConcurrentQueue[string]()
        let original = await Settled(engine, owner.Connection, "same", closes)
        let observed = original.Route!!.Key
        await original.DisposeAsync(clock)
        let replacement = await Settled(engine, owner.Connection, "same", closes)
        Assert.NotEqual(observed.Generation, replacement.Route!!.Key.Generation)
        // A detached sweep has no timer, so the test decides which generation each attempt observed.
        using let sweep = SessionIdleSweep(engine, timeout)
        clock.Advance(timeout)
        let before = closes.Count
        Assert.False(await sweep.TryTimeOut(replacement, observed).WaitAsync(watchdog))
        Assert.False(replacement.IsClosing)
        Assert.Equal(before, closes.Count)
        Assert.Same(replacement, engine.FindSession("same"))
        Assert.True(await sweep.TryTimeOut(replacement, replacement.Route!!.Key).WaitAsync(watchdog))
        Assert.Equal(before + 1, closes.Count)
        Assert.Single(closes, entry -> entry == "same:TimedOut")
    }

    @Theory
    @InlineData(1, 1)
    @InlineData(30, 30)
    @InlineData(300, 300)
    @InlineData(3600, 300)
    public async func SweepPeriodIsTheTimeoutCappedAtFiveMinutes(seconds int32, period int32) Task {
        let clock = ManualTimeProvider()
        let configured = TimeSpan.FromSeconds(double(seconds))
        await using let engine = Open(configured, clock)
        Assert.Equal(TimeSpan.FromSeconds(double(period)), engine.IdleSweep!!.Period)
        await using let owner = Served(engine)
        let closes = ConcurrentQueue[string]()
        let session = await Settled(engine, owner.Connection, "periodic", closes)
        clock.Advance(engine.IdleSweep!!.Period)
        await engine.IdleSweep!!.LastSweep.WaitAsync(watchdog)
        Assert.Equal(seconds == period, session.IsClosing)
        clock.Advance(configured - engine.IdleSweep!!.Period)
        await engine.IdleSweep!!.LastSweep.WaitAsync(watchdog)
        await session.CloseCompletion.WaitAsync(watchdog)
        Assert.Equal[string]([]string{"periodic:TimedOut"}, closes)
    }

    @Fact
    public async func ZeroOrAbsentTimeoutDisablesTheSweep() Task {
        await using let absent = Open(nil, ManualTimeProvider())
        Assert.Null(absent.IdleSweep)
        await using let zero = Open(TimeSpan.Zero, ManualTimeProvider())
        Assert.Null(zero.IdleSweep)
    }

    @Fact
    public async func RunningWorkIsTouchedAndSkipped() Task {
        let clock = ManualTimeProvider()
        await using let engine = Open(timeout, clock)
        await using let owner = Served(engine)
        let closes = ConcurrentQueue[string]()
        let session = await Settled(engine, owner.Connection, "running", closes)
        let run = session.Route!!.QueueAndTurn.Cancellation.BeginRun()
        clock.Advance(timeout)
        await engine.IdleSweep!!.LastSweep.WaitAsync(watchdog)
        Assert.False(session.IsClosing)
        Assert.Equal(TimeSpan.Zero, clock.GetElapsedTime(session.LastActivity))
        Assert.Empty(closes)
        let _ = session.TurnCancellation.FinishRun(run, CancellationToken.None)
        run.Dispose()
        Assert.False(session.TurnCancellation.HasActiveRun)
        clock.Advance(timeout)
        await engine.IdleSweep!!.LastSweep.WaitAsync(watchdog)
        await session.CloseCompletion.WaitAsync(watchdog)
        Assert.Equal[string]([]string{"running:TimedOut"}, closes)
    }

    @Fact
    public async func BackgroundWorkIsTouchedAndSkipped() Task {
        let clock = ManualTimeProvider()
        await using let engine = Open(timeout, clock)
        await using let owner = Served(engine)
        let closes = ConcurrentQueue[string]()
        let session = await Settled(engine, owner.Connection, "background", closes)
        let lease = session.Route!!.QueueAndTurn.Drainer.BeginBackgroundWork(BackgroundWorkSource.Shell)
        try {
            clock.Advance(timeout)
            await engine.IdleSweep!!.LastSweep.WaitAsync(watchdog)
            Assert.False(session.IsClosing)
            Assert.Equal(TimeSpan.Zero, clock.GetElapsedTime(session.LastActivity))
            Assert.Empty(closes)
        } finally {
            lease.Dispose()
        }
        clock.Advance(timeout)
        await engine.IdleSweep!!.LastSweep.WaitAsync(watchdog)
        await session.CloseCompletion.WaitAsync(watchdog)
        Assert.Equal[string]([]string{"background:TimedOut"}, closes)
    }

    @Fact
    public async func SweepTicksDoNotInheritTheStartersAsyncLocals() Task {
        let clock = ManualTimeProvider()
        let marker = AsyncLocal[string?]()
        let observed = ConcurrentQueue[string?]()
        marker.Value = "starter"
        await using let engine = Open(timeout, clock)
        marker.Value = "ticker"
        await using let owner = Served(engine)
        let session = await Settled(engine, owner.Connection, "context", ConcurrentQueue[string](), disposeResource: () -> {
            observed.Enqueue(marker.Value)
        })
        // With flow suppressed the fake clock runs the tick in the advancing caller's context.
        clock.Advance(timeout)
        await engine.IdleSweep!!.LastSweep.WaitAsync(watchdog)
        await session.CloseCompletion.WaitAsync(watchdog)
        Assert.Equal[string?]([]string?{"ticker"}, observed)
    }

    @Fact
    public async func OwnerlessAndRetainedSessionsAreExcluded() Task {
        let clock = ManualTimeProvider()
        await using let engine = Open(timeout, clock, keepOwnerless: TimeSpan.FromMinutes(10.0))
        let closes = ConcurrentQueue[string]()
        let ownerless = Open(engine, nil, "ownerless", closes)
        await using let owner = Served(engine)
        let retained = await Settled(engine, owner.Connection, "retained", closes)
        using let retention = engine.Routes.TryReference(retained.Route!!.Key, retain: true)!!
        let owned = await Settled(engine, owner.Connection, "owned", closes)
        clock.Advance(timeout)
        await engine.IdleSweep!!.LastSweep.WaitAsync(watchdog)
        await owned.CloseCompletion.WaitAsync(watchdog)
        Assert.False(ownerless.IsClosing)
        Assert.False(retained.IsClosing)
        Assert.Equal[string]([]string{"owned:TimedOut"}, closes)
    }

    @Fact
    public async func SessionRequestRefreshesActivity() Task {
        let clock = ManualTimeProvider()
        await using let engine = Open(timeout, clock)
        await using let owner = Served(engine)
        let closes = ConcurrentQueue[string]()
        let session = await Settled(engine, owner.Connection, "requested", closes)
        clock.Advance(timeout - TimeSpan.FromSeconds(1.0))
        let reply = Assert.IsType[NativeResult](owner.Connection.Dispatch("session.metadata.isProcessing",
            System.Text.Json.JsonElement.Parse("{\"sessionId\":\"requested\"}"), session, CancellationToken.None))
        let _ = await reply.Response.WaitAsync(watchdog)
        Assert.Equal(TimeSpan.Zero, clock.GetElapsedTime(session.LastActivity))
        clock.Advance(TimeSpan.FromSeconds(1.0))
        await engine.IdleSweep!!.LastSweep.WaitAsync(watchdog)
        Assert.False(session.IsClosing)
        Assert.Empty(closes)
    }

    @Theory
    @InlineData(false)
    @InlineData(true)
    public async func ClosingAnExtensionOrSupervisedHostConnectionNeverReaps(supervised bool) Task {
        await using let engine = Open(nil, ManualTimeProvider())
        let closes = ConcurrentQueue[string]()
        let connection = if supervised {
            engine.OpenConnection(authenticated: true, transport: ConnectionTransport.InProcess, supervisedHost: true)
        } else {
            engine.OpenConnection(authenticated: true, extension: true)
        }
        let session = Open(engine, connection, "kept", closes)
        connection.Dispose()
        await connection.CloseCompletion.WaitAsync(watchdog)
        Assert.False(session.IsClosing)
        Assert.Same(session, engine.FindSession("kept"))
        Assert.Empty(closes)
    }

    // Closing a session waits for event delivery to attached clients, so owners need a live transport.
    private sealed class ServedConnection : IAsyncDisposable {
        private let input Pipe = Pipe()
        private let serving Task
        internal let Connection ConnectionScope

        internal init(connection ConnectionScope) {
            Connection = connection
            serving = connection.RunFramedAsync(input.Reader, FramingKind.Ndjson, InProcessFrameSink(_ -> {}),
                connection.Engine.Clock, () -> {}, CancellationToken.None)
        }

        public async func DisposeAsync() ValueTask {
            input.Writer.Complete()
            await serving.WaitAsync(TestLiveness.Watchdog)
        }
    }

    shared {
        private func Served(engine EngineScope) ServedConnection ->
            ServedConnection(engine.OpenConnection(authenticated: true))

        private func Open(idleTimeout TimeSpan?, clock TimeProvider, keepOwnerless TimeSpan? = nil) EngineScope {
            let process = ProcessScope(HostScopeFixture.CreateRegistry())
            return process.OpenEngine(LaunchConfiguration(sessionIdleTimeout: idleTimeout,
                keepOwnerlessSessions: keepOwnerless), clock: clock)
        }

        // Event delivery fails a session whose publications miss the writer deadline, so let them reach it before time jumps.
        private async func Settled(engine EngineScope, owner ConnectionScope, id string,
                                   closes ConcurrentQueue[string], disposeResource Action? = nil) Task[SessionScope] {
            let session = Open(engine, owner, id, closes, disposeResource)
            await session.Route!!.Events.DrainAsync().WaitAsync(TestLiveness.Watchdog)
            await session.EventDelivery.DrainBeforeReplayAsync().WaitAsync(TestLiveness.Watchdog)
            return session
        }

        private func Open(engine EngineScope, owner ConnectionScope?, id string, closes ConcurrentQueue[string],
                          disposeResource Action? = nil) SessionScope ->
            engine.OpenSession(CancellationToken.None, owner: owner, publicId: id, disposeResource: (kind, _) -> {
                disposeResource?.Invoke()
                closes.Enqueue("$id:$kind")
                return Task.CompletedTask
            })
    }
}
