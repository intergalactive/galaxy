package Galaxy.Base.Tests

import Galaxy.Runtime
import Galaxy.Runtime.Core
import System
import System.Collections.Generic
import System.Runtime.CompilerServices
import System.Threading
import System.Threading.Tasks
import Xunit

public class RuntimeScopeTests {
    private class Launch : ILaunchConfiguration {
        public prop DataDirectory string

        internal init(path string) {
            DataDirectory = path
        }
    }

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
        let source = Dictionary[string, string]()
        source["NAME"] = "first"
        a.Environment.SetOrThrow(EnvironmentSnapshot(source))
        Assert.False(b.Environment.HasValue)
        source["NAME"] = "second"
        b.Environment.SetOrThrow(EnvironmentSnapshot(source))
        Assert.True(a.Environment.Value.TryGet("NAME", out let first))
        Assert.True(b.Environment.Value.TryGet("NAME", out let second))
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
    private func AbandonConnection(engine EngineScope) (uint32, WeakReference) {
        let connection = engine.OpenConnection()
        let id = connection.ConnectionId
        Assert.Same(engine, engine.Process.FindConnectionEngine(id))
        return (id, WeakReference(connection))
    }

    @Fact
    public func WeakIndexDropsCollectedConnectionWhileEngineIsLive() {
        let process = NewProcess()
        using let engine = process.OpenEngine(Launch("/a"))
        using let retained = engine.OpenConnection()
        let (id, weak) = AbandonConnection(engine)
        GC.Collect()
        GC.WaitForPendingFinalizers()
        GC.Collect()
        Assert.False(weak.IsAlive)
        Assert.Null(process.FindConnectionEngine(id))
        Assert.Same(engine, process.FindConnectionEngine(retained.ConnectionId))
        GC.KeepAlive(retained)
    }

    @Fact
    public async func SessionDisposalDrainsOwnedWorkAndParentDisposalCancelsOnlyItsDescendants() Task {
        let process = NewProcess()
        let engine = process.OpenEngine(Launch("/a"))
        using let other = process.OpenEngine(Launch("/b"))
        let connection = engine.OpenConnection()
        let sibling = engine.OpenConnection()
        using let unrelated = other.OpenConnection()
        Assert.NotEqual(0U, connection.ConnectionId)
        Assert.NotEqual(connection.ConnectionId, sibling.ConnectionId)
        Assert.NotEqual(connection.ConnectionId, unrelated.ConnectionId)
        Assert.Same(engine, process.FindConnectionEngine(connection.ConnectionId))
        Assert.Same(other, process.FindConnectionEngine(unrelated.ConnectionId))
        using let caller = CancellationTokenSource()
        let first = connection.OpenSession(caller.Token)
        await using let second = connection.OpenSession(CancellationToken.None)
        await using let third = sibling.OpenSession(CancellationToken.None)
        Assert.Same(engine, first.Engine)
        Assert.Same(connection, first.Connection)
        let key = ScopeKey[string]()
        first.State.Get(key).SetOrThrow("private")
        connection.State.Get(key).SetOrThrow("connection")
        Assert.False(second.State.Get(key).HasValue)
        Assert.False(sibling.State.Get(key).HasValue)

        let started = TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously)
        let cleanup = TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously)
        let handle = first.Tasks.Spawn(async (token) -> {
            started.SetResult()
            try {
                await Task.Delay(Timeout.InfiniteTimeSpan, token)
            } finally {
                await cleanup.Task
            }
        })
        await started.Task.WaitAsync(TimeSpan.FromSeconds(5))
        caller.Cancel()
        Assert.True(first.Tasks.Token.IsCancellationRequested)
        Assert.False(second.Tasks.Token.IsCancellationRequested)
        let disposing = first.DisposeAsync().AsTask()
        Assert.False(disposing.IsCompleted)
        cleanup.SetResult()
        await disposing.WaitAsync(TimeSpan.FromSeconds(5))
        Assert.True(handle.IsCanceled)
        connection.Dispose()
        Assert.True(second.Tasks.Token.IsCancellationRequested)
        Assert.False(third.Tasks.Token.IsCancellationRequested)
        Assert.Null(process.FindConnectionEngine(connection.ConnectionId))
        let _ = Assert.Throws[ObjectDisposedException](() -> { let _ = connection.OpenSession(CancellationToken.None) })
        engine.Dispose()
        Assert.True(third.Tasks.Token.IsCancellationRequested)
        Assert.Null(process.FindConnectionEngine(sibling.ConnectionId))
        Assert.Same(other, process.FindConnectionEngine(unrelated.ConnectionId))
    }
}
