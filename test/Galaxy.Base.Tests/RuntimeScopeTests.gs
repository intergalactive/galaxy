package Galaxy.Base.Tests

import Galaxy.Base.Concurrency
import Galaxy.Base.Configuration
import Galaxy.Base.Protocol
import Galaxy.Base.Time
import Galaxy.Runtime
import Galaxy.Runtime.Core
import System
import System.Collections.Generic
import System.IO.Pipelines
import System.Runtime.CompilerServices
import System.Threading
import System.Threading.Tasks
import Xunit

public class RuntimeScopeTests {
    private func Launch(path string) LaunchConfiguration -> LaunchConfiguration(dataDirectory: path)

    private func NewProcess() ProcessScope -> ProcessScope(FeatureRegistrationCatalog.CreateRegistry())

    @Fact
    public func EnginesShareOnlyProcessRegistrationsAndReleaseBothIds() {
        let process = NewProcess()
        let other = NewProcess()
        let a = process.OpenEngine(Launch("/a"))
        using let b = process.OpenEngine(Launch("/b"))
        Assert.NotEqual(0U, a.ServerId)
        Assert.NotEqual(0U, b.ServerId)
        Assert.NotEqual(a.ServerId, b.ServerId)
        Assert.NotEqual(0U, a.HostId)
        Assert.NotEqual(0U, b.HostId)
        Assert.NotEqual(a.HostId, b.HostId)
        Assert.Same(a, process.FindServer(a.ServerId))
        Assert.Same(a, process.FindHost(a.HostId))
        Assert.Null(other.FindServer(a.ServerId))
        Assert.Same(a.Process.FeatureHooks, b.Process.FeatureHooks)
        using let secret = a.Process.Redaction.Register("shared-across-engines")
        Assert.Equal("******", b.Process.Redaction.Redact("shared-across-engines"))
        Assert.Equal("shared-across-engines", other.Redaction.Redact("shared-across-engines"))
        Assert.NotSame(a.Process.FeatureHooks, RuntimeHost.Process.FeatureHooks)
        Assert.Equal("sessions", a.Process.FeatureHooks.SessionControl.Lookup().FeatureId)
        let _ = Assert.Throws[InvalidOperationException](() -> { let _ = ProcessScope(SeamRegistry()) })

        let key = ScopeKey[string]()
        Assert.True(a.Process.Registries.Get(key).TrySet("shared"))
        Assert.False(b.Process.Registries.Get(key).TrySet("other"))
        Assert.Equal("shared", b.Process.Registries.Get(key).Value)
        Assert.False(other.Registries.Get(key).HasValue)
        Assert.Equal("/a", a.LaunchConfiguration.DataDirectory)
        Assert.Equal("/b", b.LaunchConfiguration.DataDirectory)
        a.State.Get(key).SetOrThrow("only a")
        Assert.False(b.State.Get(key).HasValue)
        Assert.False(a.State.Get(ScopeKey[string]()).HasValue)
        let empty = Dictionary[string, string]()
        let names = []string{"TERM_PROGRAM"}
        a.Environment.SetOrThrow(EnvironmentSnapshot.Capture(names, _ -> "first", empty, OperatingSystem.IsWindows()))
        Assert.False(b.Environment.HasValue)
        b.Environment.SetOrThrow(EnvironmentSnapshot.Capture(names, _ -> "second", empty, OperatingSystem.IsWindows()))
        Assert.True(a.Environment.Value.TryGet("TERM_PROGRAM", out let first))
        Assert.True(b.Environment.Value.TryGet("TERM_PROGRAM", out let second))
        Assert.Equal("first", first)
        Assert.Equal("second", second)

        a.Dispose()
        a.Dispose()
        Assert.Null(process.FindServer(a.ServerId))
        Assert.Null(process.FindHost(a.HostId))
        Assert.Same(b, process.FindHost(b.HostId))
        Assert.Same(b, process.FindServer(b.ServerId))
        let _ = Assert.Throws[ObjectDisposedException](() -> { let _ = a.OpenConnection() })
    }

    @MethodImpl(MethodImplOptions.NoInlining)
    private func AbandonConnection(engine EngineScope, session SessionScope, held List[ConnectionScope]? = nil) (uint32, WeakReference) {
        let connection = engine.OpenConnection()
        let _ = connection.AttachSession(session)
        held?.Add(connection)
        let id = connection.ConnectionId
        Assert.Same(engine, engine.Process.FindConnectionEngine(id))
        return (id, WeakReference(connection))
    }

    @Fact
    public async func WeakIndexDropsCollectedConnectionWhileEngineIsLive() Task {
        let process = NewProcess()
        using let engine = process.OpenEngine(Launch("/a"))
        using let retained = engine.OpenConnection()
        // Startup delivery can temporarily hold a recipient snapshot across the collection.
        let session = engine.OpenSession(CancellationToken.None, owner: retained, suppressStart: true)
        let (id, weak) = AbandonConnection(engine, session)
        GC.Collect()
        GC.WaitForPendingFinalizers()
        GC.Collect()
        Assert.False(weak.IsAlive)
        Assert.Null(process.FindConnectionEngine(id))
        Assert.Same(engine, process.FindConnectionEngine(retained.ConnectionId))
        retained.Dispose()
        await retained.CloseCompletion.WaitAsync(TestLiveness.Watchdog)
        Assert.Null(engine.FindSession(session.PublicId))
    }

    @Fact
    public async func EngineShutdownJoinsTheUnindexedDirectConnection() Task {
        let process = NewProcess()
        let engine = process.OpenEngine(Launch("/a"))
        let direct = engine.OpenDirectConnection()
        Assert.Null(process.FindConnectionEngine(direct.ConnectionId))
        let started = TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously)
        let release = TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously)
        let work = direct.Tasks.Spawn(async (token) -> {
            started.SetResult()
            await release.Task
            token.ThrowIfCancellationRequested()
        })
        var closing Task? = nil
        try {
            await started.Task.WaitAsync(TestLiveness.Watchdog)
            closing = engine.DisposeAsync(ManualTimeProvider()).AsTask()
            Assert.False(closing.IsCompleted)
            Assert.True(direct.Tasks.Token.IsCancellationRequested)
        } finally {
            release.SetResult()
        }
        await closing.WaitAsync(TestLiveness.Watchdog)
        Assert.True(work.IsCanceled)
    }

    @Fact
    public async func SessionDisposalDrainsOwnedWorkAndRemovesAttachments() Task {
        let process = NewProcess()
        await using let engine = process.OpenEngine(Launch("/a"))
        using let connection = engine.OpenConnection()
        using let sibling = engine.OpenConnection()
        using let caller = CancellationTokenSource()
        let first = engine.OpenSession(caller.Token)
        await using let second = engine.OpenSession(CancellationToken.None)
        let attachment = connection.AttachSession(first)
        let otherAttachment = sibling.AttachSession(first)
        Assert.Same(engine, first.Engine)
        let key = ScopeKey[string]()
        first.Route!!.Services.Slots.Get(key).SetOrThrow("private")
        connection.State.Get(key).SetOrThrow("connection")
        Assert.False(second.Route!!.Services.Slots.Get(key).HasValue)
        Assert.False(sibling.State.Get(key).HasValue)

        let started = TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously)
        let cleaning = TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously)
        let cleanup = TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously)
        let handle = first.Tasks.Spawn(async (token) -> {
            started.SetResult()
            try {
                await Task.Delay(Timeout.InfiniteTimeSpan, token)
            } finally {
                cleaning.SetResult()
                await cleanup.Task
            }
        })
        var disposing Task? = nil
        try {
            await started.Task.WaitAsync(TestLiveness.Watchdog)
            await TestLiveness.RunDedicated(() -> caller.Cancel()).WaitAsync(TestLiveness.Watchdog)
            Assert.True(first.Tasks.Token.IsCancellationRequested)
            Assert.False(second.Tasks.Token.IsCancellationRequested)
            disposing = await TestLiveness.RunDedicated[Task](
                () -> first.DisposeAsync(TimeSpan.FromSeconds(30), ManualTimeProvider()).AsTask()).WaitAsync(TestLiveness.Watchdog)
            await cleaning.Task.WaitAsync(TestLiveness.Watchdog)
            Assert.False(disposing.IsCompleted)
        } finally {
            cleanup.SetResult()
        }
        await disposing.WaitAsync(TestLiveness.Watchdog)
        Assert.True(handle.IsCanceled)
        Assert.False(attachment.IsAttached)
        Assert.False(otherAttachment.IsAttached)
        let _ = Assert.Throws[ObjectDisposedException](() -> { let _ = connection.AttachSession(first) })
    }

    @Theory
    @InlineData("session", false)
    @InlineData("connection", false)
    @InlineData("draining-connection", false)
    @InlineData("engine-child", false)
    @InlineData("session", true)
    @InlineData("connection", true)
    @InlineData("draining-connection", true)
    @InlineData("engine-child", true)
    public async func ReentrantEngineDisposalLeavesRegistriesAndSiblingSessionsOpen(kind string, nested bool) Task {
        let process = NewProcess()
        let engine = process.OpenEngine(Launch("/a"))
        using let connection = engine.OpenConnection()
        using let requestConnection = engine.OpenConnection()
        using let engineChild = engine.CreateOwnedTaskScope()
        let session = engine.OpenSession(CancellationToken.None)
        let sibling = engine.OpenSession(CancellationToken.None)
        let attachment = connection.AttachSession(sibling)
        let started = TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously)
        let proceed = TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously)
        let reject Func[Task] = async () -> {
            let _ = await Assert.ThrowsAsync[InvalidOperationException](() -> engine.DisposeAsync(ManualTimeProvider()).AsTask())
        }
        let owner = switch kind {
            case "session": session.Tasks
            case "engine-child": engineChild
            default: requestConnection.Tasks
        }
        let attempt = owner.Spawn(async (_) -> {
            if kind == "draining-connection" {
                started.SetResult()
                await proceed.Task
            }
            if nested {
                await SchedulerRoot.RunAsync(CancellationToken.None, (_ SchedulerRoot) -> reject(),
                    TimeSpan.FromSeconds(30), ManualTimeProvider())
            } else {
                await reject()
            }
        })
        try {
            if kind == "draining-connection" {
                await started.Task.WaitAsync(TestLiveness.Watchdog)
                await TestLiveness.RunDedicated(() -> requestConnection.Dispose()).WaitAsync(TestLiveness.Watchdog)
                Assert.Null(process.FindConnectionEngine(requestConnection.ConnectionId))
                Assert.True(requestConnection.Tasks.Token.IsCancellationRequested)
            }
        } finally {
            let _ = proceed.TrySetResult()
        }
        await attempt.Completion.WaitAsync(TestLiveness.Watchdog)
        Assert.Same(engine, process.FindServer(engine.ServerId))
        Assert.Same(engine, process.FindHost(engine.HostId))
        Assert.Same(engine, process.FindConnectionEngine(connection.ConnectionId))
        Assert.False(connection.Tasks.Token.IsCancellationRequested)
        Assert.False(session.Tasks.IsShuttingDown)
        Assert.False(sibling.Tasks.IsShuttingDown)
        Assert.True(attachment.IsAttached)
        if kind != "draining-connection" {
            Assert.Same(engine, process.FindConnectionEngine(requestConnection.ConnectionId))
            Assert.False(requestConnection.Tasks.IsShuttingDown)
        }
        using let newConnection = engine.OpenConnection()

        using let unrelated = process.OpenEngine(Launch("/unrelated"))
        let allowed = unrelated.OpenSession(CancellationToken.None).Tasks.Spawn(
            (_ CancellationToken) -> engine.DisposeAsync(ManualTimeProvider()).AsTask())
        await allowed.Completion.WaitAsync(TestLiveness.Watchdog)
        Assert.True(sibling.Tasks.Token.IsCancellationRequested)
        Assert.False(attachment.IsAttached)
    }

    @Fact
    public async func SynchronousSessionDisposalRevokesAttachmentsButEngineStillJoinsWork() Task {
        let engine = NewProcess().OpenEngine(Launch("/a"))
        using let connection = engine.OpenConnection()
        let session = engine.OpenSession(CancellationToken.None)
        let attachment = connection.AttachSession(session)
        let entered = TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously)
        let release = TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously)
        let work = session.Tasks.Spawn((_ CancellationToken) -> {
            entered.SetResult()
            return release.Task
        })
        var close Task? = nil
        try {
            await entered.Task.WaitAsync(TestLiveness.Watchdog)
            await TestLiveness.RunDedicated(() -> session.Dispose()).WaitAsync(TestLiveness.Watchdog)
            Assert.False(attachment.IsAttached)
            Assert.True(session.Tasks.Token.IsCancellationRequested)
            close = await TestLiveness.RunDedicated[Task](
                () -> engine.DisposeAsync(ManualTimeProvider()).AsTask()).WaitAsync(TestLiveness.Watchdog)
            Assert.False(close.IsCompleted)
        } finally {
            let _ = release.TrySetResult()
        }
        await close.WaitAsync(TestLiveness.Watchdog)
        Assert.True(work.IsCompleted)
    }

    private class SessionDrainClock : TimeProvider {
        internal let Inner ManualTimeProvider = ManualTimeProvider()
        internal let TimerCreated TaskCompletionSource =
            TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously)

        public override prop TimestampFrequency int64 -> Inner.TimestampFrequency
        public override func GetTimestamp() int64 -> Inner.GetTimestamp()

        public override func CreateTimer(callback TimerCallback, state object?, dueTime TimeSpan, period TimeSpan) ITimer {
            let timer = Inner.CreateTimer(callback, state, dueTime, period)
            let _ = TimerCreated.TrySetResult()
            return timer
        }
    }

    @Theory
    @InlineData(false)
    @InlineData(true)
    public async func EngineSessionDrainUsesTheSuppliedClock(orphan bool) Task {
        let clock = SessionDrainClock()
        let engine = NewProcess().OpenEngine(Launch("/a"), clock: clock.Inner)
        using let owner = if orphan { engine.OpenConnection() } else { nil }
        let session = engine.OpenSession(CancellationToken.None, owner: owner)
        let entered = TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously)
        let release = TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously)
        let work = session.Tasks.Spawn((_ CancellationToken) -> {
            entered.SetResult()
            return release.Task
        })
        try {
            await entered.Task.WaitAsync(TestLiveness.Watchdog)
            if orphan {
                owner!!.Dispose()
                Assert.True(session.IsClosing)
            }
            let close = await TestLiveness.RunDedicated[Task](
                () -> engine.DisposeAsync(clock).AsTask()).WaitAsync(TestLiveness.Watchdog)
            await clock.TimerCreated.Task.WaitAsync(TestLiveness.Watchdog)
            clock.Inner.Advance(TimeSpan.FromSeconds(30))
            Assert.False(close.IsCompleted)
            clock.Inner.Advance(TimeSpan.FromTicks(1))
            let _ = await Assert.ThrowsAsync[TimeoutException](() -> close).WaitAsync(TestLiveness.Watchdog)
            Assert.False(work.IsCompleted)
            Assert.Contains(session, engine.Routes.SnapshotScopes())
            if orphan {
                await owner!!.CloseCompletion.WaitAsync(TestLiveness.Watchdog)
                let released = engine.Routes.Lifecycle.RunSessionAsync[bool](session.PublicId, false, true,
                    _ -> Task.FromResult(true), CancellationToken.None)
                let _ = await released.WaitAsync(TestLiveness.Watchdog)
            }
        } finally {
            release.SetResult()
        }
        await engine.DisposeAsync(clock).AsTask().WaitAsync(TestLiveness.Watchdog)
        Assert.True(work.IsCompleted)
        Assert.DoesNotContain(session, engine.Routes.SnapshotScopes())
    }

    @Fact
    public async func ConcurrentEngineDisposersJoinConnectionRequestsAfterRegistryRemoval() Task {
        let removed = TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously)
        let started = TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously)
        let cleaning = TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously)
        let finishRequest = TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously)
        let release = TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously)
        let process = ProcessScope(FeatureRegistrationCatalog.CreateRegistry(), () -> {
            removed.SetResult()
            release.Task.GetAwaiter().GetResult()
        })
        let engine = process.OpenEngine(Launch("/a"))
        using let connection = engine.OpenConnection()
        let request = connection.Tasks.Spawn(async (token) -> {
            started.SetResult()
            try {
                await Task.Delay(Timeout.InfiniteTimeSpan, token)
            } finally {
                cleaning.SetResult()
                await finishRequest.Task
            }
        })
        var first Task? = nil
        var second Task? = nil
        try {
            await started.Task.WaitAsync(TestLiveness.Watchdog)
            first = TestLiveness.RunDedicated[Task](() -> engine.DisposeAsync(ManualTimeProvider()).AsTask()).Unwrap()
            await removed.Task.WaitAsync(TestLiveness.Watchdog)
            Assert.Null(process.FindServer(engine.ServerId))
            Assert.Null(process.FindConnectionEngine(connection.ConnectionId))
            Assert.False(connection.Tasks.Token.IsCancellationRequested)
            second = await TestLiveness.RunDedicated[Task](
                () -> engine.DisposeAsync(ManualTimeProvider()).AsTask()).WaitAsync(TestLiveness.Watchdog)
            Assert.False(second.IsCompleted)
            let _ = release.TrySetResult()
            await cleaning.Task.WaitAsync(TestLiveness.Watchdog)
            Assert.False(first.IsCompleted)
            Assert.False(second.IsCompleted)
        } finally {
            let _ = release.TrySetResult()
            let _ = finishRequest.TrySetResult()
        }
        await Task.WhenAll(first, second).WaitAsync(TestLiveness.Watchdog)
        Assert.True(request.IsCanceled)
    }

    @Fact
    public async func EngineJoinsRequestsFromAnIndependentlyClosedConnection() Task {
        let process = NewProcess()
        let engine = process.OpenEngine(Launch("/a"))
        let connection = engine.OpenConnection()
        let started = TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously)
        let release = TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously)
        let request = connection.Tasks.Spawn((_ CancellationToken) -> {
            started.SetResult()
            return release.Task
        })
        var close Task? = nil
        try {
            await started.Task.WaitAsync(TestLiveness.Watchdog)
            connection.Dispose()
            Assert.Null(process.FindConnectionEngine(connection.ConnectionId))
            close = engine.DisposeAsync(ManualTimeProvider()).AsTask()
            Assert.False(close.IsCompleted)
        } finally {
            let _ = release.TrySetResult()
        }
        await close.WaitAsync(TestLiveness.Watchdog)
        Assert.True(request.IsCompleted)
    }

    @Theory
    @InlineData(false)
    @InlineData(true)
    public async func EngineJoinsUnframedLifetimeCallbacksWithoutPropagatingTheirFaults(direct bool) Task {
        let clock = ManualTimeProvider()
        // Unframed connection cleanup uses the engine's clock, not the disposal join's clock.
        let engine = NewProcess().OpenEngine(Launch("/a"), clock: clock)
        let connection = direct ? engine.OpenDirectConnection() : engine.OpenConnection()
        await connection.Tasks.RequestDisposal().WaitAsync(TestLiveness.Watchdog)
        let entered = TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously)
        let release = TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously)
        using let registration = connection.LifetimeToken.Register(() -> {
            entered.SetResult()
            release.Task.GetAwaiter().GetResult()
            throw InvalidOperationException("lifetime callback fixture fault")
        })
        var close Task? = nil
        try {
            if !direct { connection.Dispose() }
            close = engine.DisposeAsync(clock).AsTask()
            Assert.True(connection.LifetimeToken.IsCancellationRequested)
            await entered.Task.WaitAsync(TestLiveness.Watchdog)
            Assert.False(close.IsCompleted)
        } finally {
            release.SetResult()
        }
        await close.WaitAsync(TestLiveness.Watchdog)
    }

    @Fact
    public async func EngineShutdownStopsWaitingForCrossThreadLifetimeCallbackAtDeadline() Task {
        let clock = ManualTimeProvider()
        let engine = NewProcess().OpenEngine(Launch("/a"), clock: clock)
        let connection = engine.OpenConnection()
        let context = CrossThreadContext()
        using let abort = CancellationTokenSource()
        let attempted = TaskCompletionSource[Task](TaskCreationOptions.RunContinuationsAsynchronously)
        let returned = TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously)
        using let registration = context.Register(connection.LifetimeToken, () -> {
            Assert.Same(context, SynchronizationContext.Current)
            Assert.NotEqual(context.SenderThreadId, Environment.CurrentManagedThreadId)
            let shutdown = engine.DisposeAsync(clock).AsTask()
            attempted.SetResult(shutdown)
            shutdown.WaitAsync(abort.Token).GetAwaiter().GetResult()
            returned.SetResult()
        })
        try {
            connection.Dispose()
            Assert.Equal(ConnectionPhase.Closed, connection.Phase)
            Assert.True(connection.LifetimeToken.IsCancellationRequested)
            let shutdown = await attempted.Task.WaitAsync(TestLiveness.Watchdog)
            clock.Advance(Limits.ConnectionCloseCleanupTimeout - TimeSpan.FromTicks(1))
            Assert.False(shutdown.IsCompleted)
            Assert.False(returned.Task.IsCompleted)
            clock.Advance(TimeSpan.FromTicks(1))
            await shutdown.WaitAsync(TestLiveness.Watchdog)
            await returned.Task.WaitAsync(TestLiveness.Watchdog)
        } finally {
            abort.Cancel()
        }
    }

    @Fact
    public async func OwnedWorkUnregistersWithoutWaitingForRunningLifetimeCallback() Task {
        let clock = ManualTimeProvider()
        let engine = NewProcess().OpenEngine(Launch("/a"), clock: clock)
        let connection = engine.OpenConnection()
        let registered = TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously)
        let finishWork = TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously)
        let entered = TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously)
        let release = TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously)
        let run Func[CancellationToken, Task] = async (_) -> {
            using let registration = NonblockingCancellationRegistration(connection.LifetimeToken.UnsafeRegister(_ -> {
                entered.SetResult()
                release.Task.GetAwaiter().GetResult()
            }, nil))
            registered.SetResult()
            await finishWork.Task
        }
        let owned = connection.Tasks.Spawn(run)
        try {
            await registered.Task.WaitAsync(TestLiveness.Watchdog)
            connection.Dispose()
            let shutdown = engine.DisposeAsync(clock).AsTask()
            await entered.Task.WaitAsync(TestLiveness.Watchdog)
            finishWork.SetResult()
            await owned.Completion.WaitAsync(TestLiveness.Watchdog)
            Assert.False(shutdown.IsCompleted)
            clock.Advance(Limits.ConnectionCloseCleanupTimeout)
            await shutdown.WaitAsync(TestLiveness.Watchdog)
        } finally {
            let _ = release.TrySetResult()
            let _ = finishWork.TrySetResult()
        }
    }

    private class CrossThreadContext : SynchronizationContext {
        internal prop SenderThreadId int32 { get; private set; }

        internal func Register(token CancellationToken, callback Action) CancellationTokenRegistration {
            let previous = SynchronizationContext.Current
            SynchronizationContext.SetSynchronizationContext(this)
            try { return token.Register(callback, useSynchronizationContext: true) }
            finally { SynchronizationContext.SetSynchronizationContext(previous) }
        }

        public override func Send(callback SendOrPostCallback, state object?) {
            SenderThreadId = Environment.CurrentManagedThreadId
            let dispatched = TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously)
            let thread = Thread(() -> {
                SynchronizationContext.SetSynchronizationContext(this)
                try {
                    callback.Invoke(state)
                    dispatched.SetResult()
                } catch (failure Exception) { dispatched.SetException(failure) }
            })
            thread.IsBackground = true
            thread.Start()
            dispatched.Task.GetAwaiter().GetResult()
        }
    }

    @Fact
    public async func CallerCancellationCannotBlockSessionDisposalBeforeItsBudgetStarts() Task {
        using let engine = NewProcess().OpenEngine(Launch("/a"))
        using let caller = CancellationTokenSource()
        let session = engine.OpenSession(caller.Token)
        using let connection = engine.OpenConnection()
        let attachment = connection.AttachSession(session)
        let clock = ManualTimeProvider()
        let entered = TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously)
        let release = TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously)
        using let held = session.Tasks.Token.Register(() -> {
            entered.SetResult()
            release.Task.GetAwaiter().GetResult()
        })
        let cancelling = TestLiveness.RunDedicated(() -> caller.Cancel())
        var engineDrain Task? = nil
        try {
            await entered.Task.WaitAsync(TestLiveness.Watchdog)
            let disposal = await TestLiveness.RunDedicated[Task](
                () -> session.DisposeAsync(TimeSpan.FromSeconds(3), clock).AsTask()).WaitAsync(TestLiveness.Watchdog)
            await cancelling.WaitAsync(TestLiveness.Watchdog)
            Assert.False(disposal.IsCompleted)
            clock.Advance(TimeSpan.FromSeconds(3))
            Assert.False(disposal.IsCompleted)
            clock.Advance(TimeSpan.FromTicks(1))
            let _ = await Assert.ThrowsAsync[TimeoutException](() -> disposal).WaitAsync(TestLiveness.Watchdog)
            Assert.False(attachment.IsAttached)
            engineDrain = engine.DisposeAsync(clock).AsTask()
            Assert.False(engineDrain.IsCompleted)
        } finally {
            release.SetResult()
        }
        await engineDrain.WaitAsync(TestLiveness.Watchdog)
    }

    @Fact
    public func ConnectionCleanupReapsOnlySessionsItOrphans() {
        let process = NewProcess()
        using let engine = process.OpenEngine(Launch("/a"))
        using let owner = engine.OpenConnection()
        using let borrower = engine.OpenConnection()
        let orphan = engine.OpenSession(CancellationToken.None, owner: owner)
        let unowned = engine.OpenSession(CancellationToken.None)
        using let observing = borrower.AttachSession(orphan, borrowed: true)
        using let borrowing = owner.AttachSession(unowned, borrowed: true)

        owner.Dispose()

        Assert.True(orphan.IsClosing)
        Assert.False(observing.IsAttached)
        Assert.False(unowned.IsClosing)
        Assert.False(borrowing.IsAttached)
    }

    @Theory
    @InlineData(false)
    @InlineData(true)
    public async func OrphanRetirementWaitsForResumeAndRechecksOwnersAndAdmissions(reattach bool) Task {
        using let engine = NewProcess().OpenEngine(Launch("/a"))
        using let owner = engine.OpenConnection()
        using let replacement = engine.OpenConnection()
        let session = engine.OpenSession(CancellationToken.None, owner: owner)
        let release = TaskCompletionSource[bool](TaskCreationOptions.RunContinuationsAsynchronously)
        let lifecycle = engine.Routes.Lifecycle
        let resume = lifecycle.RunSessionAsync[bool](session.PublicId, true, false, _ -> release.Task, CancellationToken.None)
        let admission = engine.Routes.TryAdmit(session.Route!!.Key)!!
        try {
            owner.Dispose()
            Assert.Same(session, engine.FindSession(session.PublicId))
            Assert.False(owner.CloseCompletion.IsCompleted)
            if reattach { let _ = replacement.AttachSession(session) }
            let checked = lifecycle.RunSessionAsync[bool](session.PublicId, false, false,
                _ -> Task.FromResult(true), CancellationToken.None)
            release.SetResult(true)
            let _ = await checked.WaitAsync(TestLiveness.Watchdog)
            Assert.Same(session, engine.FindSession(session.PublicId))
            if !reattach { Assert.False(owner.CloseCompletion.IsCompleted) }
        } finally {
            let _ = release.TrySetResult(true)
            admission.Dispose()
            let _ = await resume.WaitAsync(TestLiveness.Watchdog)
        }
        await owner.CloseCompletion.WaitAsync(TestLiveness.Watchdog)
        Assert.Equal(reattach, object.ReferenceEquals(session, engine.FindSession(session.PublicId)))
    }

    @Theory
    @InlineData(false)
    @InlineData(true)
    public async func OrphanRetirementReleasesBothIdsAfterTheConnectionCleanupDeadline(holdLifecycle bool) Task {
        let clock = ManualTimeProvider()
        using let engine = NewProcess().OpenEngine(Launch("/a"), clock: clock)
        using let owner = engine.OpenConnection()
        let session = engine.OpenSession(CancellationToken.None, owner: owner,
            publicId: "public", nativeId: "native", allowNativeAlias: true)
        using let admission = if holdLifecycle { nil } else { engine.Routes.TryAdmit(session.Route!!.Key)!! }
        let entered = TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously)
        let release = TaskCompletionSource[bool](TaskCreationOptions.RunContinuationsAsynchronously)
        let resume = if holdLifecycle {
            engine.Routes.Lifecycle.RunSessionAsync[bool](session.PublicId, true, false, _ -> {
                entered.SetResult()
                return release.Task
            }, CancellationToken.None)
        } else { Task.FromResult(true) }

        try {
            if holdLifecycle { await entered.Task.WaitAsync(TestLiveness.Watchdog) }
            owner.Dispose()
            clock.Advance(Limits.ConnectionCloseCleanupTimeout - TimeSpan.FromTicks(1))
            Assert.False(owner.CloseCompletion.IsCompleted)
            clock.Advance(TimeSpan.FromTicks(1))
            await owner.CloseCompletion.WaitAsync(TestLiveness.Watchdog)
            Assert.Same(session, engine.FindSession(session.PublicId))
        } finally {
            admission?.Dispose()
            release.SetResult(true)
            let _ = await resume.WaitAsync(TestLiveness.Watchdog)
        }
        await session.CloseCompletion.WaitAsync(TestLiveness.Watchdog)
        Assert.Null(engine.FindSession(session.PublicId))
        Assert.Null(engine.Routes.FindByNative(session.NativeId))
        using let replacement = engine.OpenSession(CancellationToken.None,
            publicId: session.PublicId, nativeId: session.NativeId, allowNativeAlias: true)
        Assert.Same(replacement, engine.FindSession(session.PublicId))
    }

    @Theory
    @InlineData(false)
    @InlineData(true)
    public async func DepartedReplacementOwnerInvalidatesPendingOrphanRetirement(authenticateAfterAttach bool) Task {
        using let engine = NewProcess().OpenEngine(Launch("/a"), connectionToken: ConnectionToken.From("t"))
        using let owner = engine.OpenConnection()
        owner.MarkAuthenticated()
        using let replacement = if authenticateAfterAttach {
            engine.OpenConnection()
        } else {
            engine.OpenConnection(authenticated: true, transport: ConnectionTransport.InProcess, supervisedHost: true)
        }
        let session = engine.OpenSession(CancellationToken.None, owner: owner)
        let entered = TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously)
        let release = TaskCompletionSource[bool](TaskCreationOptions.RunContinuationsAsynchronously)
        let resume = engine.Routes.Lifecycle.RunSessionAsync[bool](session.PublicId, true, false, _ -> {
            entered.SetResult()
            return release.Task
        }, CancellationToken.None)
        try {
            await entered.Task.WaitAsync(TestLiveness.Watchdog)
            owner.Dispose()
            Assert.False(owner.CloseCompletion.IsCompleted)
            using let attachment = replacement.AttachSession(session)
            if authenticateAfterAttach {
                replacement.MarkAuthenticated()
                // Only in-process connections can be supervised; detach this TCP owner before close.
                attachment.Dispose()
            }
            replacement.Dispose()
            await replacement.CloseCompletion.WaitAsync(TestLiveness.Watchdog)
            Assert.False(engine.Routes.HasReferences(session.Route!!.Key))
        } finally {
            release.SetResult(true)
            let _ = await resume.WaitAsync(TestLiveness.Watchdog)
        }
        await owner.CloseCompletion.WaitAsync(TestLiveness.Watchdog)
        Assert.Same(session, engine.FindSession(session.PublicId))
    }

    @Theory
    @InlineData(false, false, false)
    @InlineData(true, false, false)
    @InlineData(true, true, false)
    @InlineData(true, false, true)
    public async func DelayedFramedCleanupDistinguishesCollectedPeerFromSupervisorDisconnect(
        collectPeer bool, pruneBeforeCleanup bool, supervisorReplacesPeer bool) Task {
        let clock = ManualTimeProvider()
        using let engine = NewProcess().OpenEngine(Launch("/a"), clock: clock)
        using let owner = engine.OpenConnection()
        using let supervisor = engine.OpenConnection(authenticated: true, transport: ConnectionTransport.InProcess,
            supervisedHost: true)
        let session = engine.OpenSession(CancellationToken.None, owner: owner, suppressStart: true)
        let held = List[ConnectionScope]()
        let weak = if collectPeer {
            let (_, target) = AbandonConnection(engine, session, held)
            target
        } else { nil }
        let pipe = Pipe()
        let closing = TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously)
        let release = TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously)
        let serving = owner.RunFramedAsync(pipe.Reader, FramingKind.Ndjson, InProcessFrameSink(_ -> {}), clock,
            () -> {}, CancellationToken.None, onInputEnd: () -> {
                closing.SetResult()
                release.Task.GetAwaiter().GetResult()
            })
        pipe.Writer.Complete()
        let supervisorRetains = !collectPeer || supervisorReplacesPeer
        try {
            await closing.Task.WaitAsync(TestLiveness.Watchdog)
            Assert.Equal(ConnectionPhase.Closing, owner.Phase)
            let key = session.Route!!.Key
            Assert.Equal(collectPeer, engine.Routes.HasReferences(key))
            if supervisorRetains { let _ = supervisor.AttachSession(session) }
            if collectPeer {
                held.Clear()
                GC.Collect()
                GC.WaitForPendingFinalizers()
                GC.Collect()
                Assert.False(weak!!.IsAlive)
                if pruneBeforeCleanup { Assert.False(engine.Routes.HasReferences(key)) }
            }
            if supervisorRetains {
                supervisor.Dispose()
                await supervisor.CloseCompletion.WaitAsync(TestLiveness.Watchdog)
            }
        } finally {
            release.SetResult()
            await serving.WaitAsync(TestLiveness.Watchdog)
        }
        await owner.CloseCompletion.WaitAsync(TestLiveness.Watchdog)
        if !supervisorRetains {
            Assert.Null(engine.FindSession(session.PublicId))
            await session.CloseCompletion.WaitAsync(TestLiveness.Watchdog)
        } else {
            Assert.Same(session, engine.FindSession(session.PublicId))
        }
    }

    @Theory
    @InlineData(false)
    @InlineData(true)
    public async func ReplacementCancelsTheSingleRetryBeforeTheBlockerClears(holdLifecycle bool) Task {
        let clock = ManualTimeProvider()
        using let engine = NewProcess().OpenEngine(Launch("/a"), clock: clock)
        var owner = engine.OpenConnection()
        let session = engine.OpenSession(CancellationToken.None, owner: owner)
        using let lifecycle = engine.Routes.Lifecycle.PinSession(session.PublicId)
        using let admission = if holdLifecycle { nil } else { engine.Routes.TryAdmit(session.Route!!.Key)!! }
        let entered = TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously)
        let release = TaskCompletionSource[bool](TaskCreationOptions.RunContinuationsAsynchronously)
        let resume = if holdLifecycle {
            engine.Routes.Lifecycle.RunSessionAsync[bool](session.PublicId, true, false, _ -> {
                entered.SetResult()
                return release.Task
            }, CancellationToken.None)
        } else { Task.FromResult(true) }
        try {
            if holdLifecycle { await entered.Task.WaitAsync(TestLiveness.Watchdog) }
            for i in 0 ... 3 {
                owner.Dispose()
                let waiting = TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously)
                var claim OrphanRetirementClaim
                lock engine.SessionGate {
                    claim = session.ClaimOrphanRetirementLocked()
                    if holdLifecycle { claim.LifecycleWaitRegisteredForTest = waiting }
                    else { claim.ProgressWaitRegisteredForTest = waiting }
                }
                let duplicate = session.RetireOrphanAsync(claim)
                clock.Advance(Limits.ConnectionCloseCleanupTimeout)
                await Task.WhenAll(owner.CloseCompletion, duplicate).WaitAsync(TestLiveness.Watchdog)
                let retry = claim.Retry!!
                await waiting.Task.WaitAsync(TestLiveness.Watchdog)
                if holdLifecycle { Assert.Equal(1, lifecycle.Locks.Lifecycle.WaitingWriterCount) }
                Assert.False(retry.IsCompleted)
                if i == 0 { Assert.Equal(1, session.Tasks.ActiveTaskCount) }

                owner = engine.OpenConnection()
                let _ = owner.AttachSession(session)
                let _ = await Assert.ThrowsAnyAsync[OperationCanceledException](
                    () -> retry.Completion.WaitAsync(TestLiveness.Watchdog))
            }
        } finally {
            admission?.Dispose()
            release.SetResult(true)
            let _ = await resume.WaitAsync(TestLiveness.Watchdog)
            owner.Dispose()
        }
        await session.CloseCompletion.WaitAsync(TestLiveness.Watchdog)
    }

    @Theory
    @InlineData(false)
    @InlineData(true)
    public async func TokenGatedAttachmentOnlyKeepsSessionAfterAuthentication(authenticate bool) Task {
        using let engine = NewProcess().OpenEngine(Launch("/a"), connectionToken: ConnectionToken.From("t"))
        using let owner = engine.OpenConnection()
        using let peer = engine.OpenConnection()
        owner.MarkAuthenticated()
        let session = engine.OpenSession(CancellationToken.None, owner: owner)
        using let attachment = peer.AttachSession(session)
        if authenticate { peer.MarkAuthenticated() }
        owner.Dispose()
        await owner.CloseCompletion.WaitAsync(TestLiveness.Watchdog)
        Assert.Equal(authenticate, attachment.IsAttached)
        Assert.Equal(authenticate, engine.Routes.HasReferences(session.Route!!.Key))
        Assert.Equal(authenticate, object.ReferenceEquals(session, engine.FindSession(session.PublicId)))
    }

    @Fact
    public func UnauthenticatedTokenRequiredConnectionClearsRegistrationsWithoutReaping() {
        using let engine = NewProcess().OpenEngine(Launch("/a"), connectionToken: ConnectionToken.From("t"))
        using let connection = engine.OpenConnection()
        using let session = engine.OpenSession(CancellationToken.None)
        using let attachment = connection.AttachSession(session)
        connection.Registry.CallbackFlags.Add("fixture", true)
        Assert.Equal(ConnectionPhase.Unauthenticated, connection.Phase)
        Assert.True(attachment.IsAttached)

        connection.Dispose()

        Assert.False(attachment.IsAttached)
        Assert.Empty(connection.Registry.CallbackFlags)
        Assert.Same(session, engine.FindSession(session.PublicId))
    }

    @Fact
    public func ConnectionCleanupPreservesSessionsOwnedByAnAuthenticatedSupervisor() {
        using let engine = NewProcess().OpenEngine(Launch("/a"))
        using let owner = engine.OpenConnection()
        using let supervisor = engine.OpenConnection(authenticated: true, transport: ConnectionTransport.InProcess,
            supervisedHost: true)
        let session = engine.OpenSession(CancellationToken.None, owner: owner)
        using let attachment = supervisor.AttachSession(session)

        owner.Dispose()

        Assert.Same(session, engine.FindSession(session.PublicId))
        Assert.True(attachment.IsAttached)
        supervisor.Dispose()
        Assert.False(session.IsClosing)
    }

    @Fact
    public async func ClosingConnectionCancelsRequestsButOnlyEngineShutdownDrainsSharedSession() Task {
        let process = NewProcess()
        let engine = process.OpenEngine(Launch("/a"))
        using let other = process.OpenEngine(Launch("/b"))
        let connection = engine.OpenConnection()
        let sibling = engine.OpenConnection()
        Assert.Equal(ConnectionPhase.Active, sibling.Phase)
        Assert.False(sibling.Authenticated)
        using let unrelated = other.OpenConnection()
        Assert.NotEqual(0U, connection.ConnectionId)
        Assert.NotEqual(connection.ConnectionId, sibling.ConnectionId)
        Assert.NotEqual(connection.ConnectionId, unrelated.ConnectionId)
        Assert.Same(engine, process.FindConnectionEngine(connection.ConnectionId))
        Assert.Same(other, process.FindConnectionEngine(unrelated.ConnectionId))
        let session = engine.OpenSession(CancellationToken.None)
        let origin = connection.AttachSession(session)
        let peer = sibling.AttachSession(session)
        Assert.False(sibling.HasOwningAttachment(session))
        Assert.Null(sibling.FindOwningSession(session.PublicId))
        let _ = Assert.Throws[ArgumentException](() -> { let _ = unrelated.AttachSession(session) })
        let request = connection.Tasks.Spawn((token) -> Task.Delay(Timeout.InfiniteTimeSpan, token))
        connection.Dispose()
        let _ = await Assert.ThrowsAnyAsync[OperationCanceledException](() -> request.Completion.WaitAsync(TestLiveness.Watchdog))
        Assert.Null(process.FindConnectionEngine(connection.ConnectionId))
        Assert.False(origin.IsAttached)
        Assert.True(peer.IsAttached)
        Assert.False(session.Tasks.Token.IsCancellationRequested)
        let _ = Assert.Throws[ObjectDisposedException](() -> { let _ = connection.AttachSession(session) })

        peer.Dispose()
        Assert.False(peer.IsAttached)
        Assert.False(session.Tasks.Token.IsCancellationRequested)
        let reattached = sibling.AttachSession(session)
        peer.Dispose()
        Assert.True(reattached.IsAttached)

        let started = TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously)
        let cleaning = TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously)
        let cleanup = TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously)
        let handle = reattached.Session.Tasks.Spawn(async (token) -> {
            started.SetResult()
            try {
                await Task.Delay(Timeout.InfiniteTimeSpan, token)
            } finally {
                cleaning.SetResult()
                await cleanup.Task
            }
        })
        var disposing Task? = nil
        try {
            await started.Task.WaitAsync(TestLiveness.Watchdog)
            disposing = await TestLiveness.RunDedicated[Task](
                () -> engine.DisposeAsync(ManualTimeProvider()).AsTask()).WaitAsync(TestLiveness.Watchdog)
            await cleaning.Task.WaitAsync(TestLiveness.Watchdog)
            Assert.True(session.Tasks.Token.IsCancellationRequested)
            Assert.False(reattached.IsAttached)
            Assert.False(disposing.IsCompleted)
        } finally {
            cleanup.SetResult()
        }
        await disposing.WaitAsync(TestLiveness.Watchdog)
        Assert.True(handle.IsCanceled)
        let _ = Assert.Throws[ObjectDisposedException](() -> { let _ = engine.OpenSession(CancellationToken.None) })
        Assert.Null(process.FindConnectionEngine(sibling.ConnectionId))
        Assert.Same(other, process.FindConnectionEngine(unrelated.ConnectionId))
    }
}
