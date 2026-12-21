package Galaxy.Base.Tests.Protocol

import Galaxy.Base.Concurrency
import Galaxy.Base.Configuration
import Galaxy.Base.Strings
import Galaxy.Base.Time
import Galaxy.Runtime.Core
import System
import System.Text.Json
import System.Threading
import System.Threading.Tasks
import Xunit

public class SessionKernelTests {
    @Fact
    public func CreateAndDeleteUseExactSessionIdErrors() {
        for id in []string{"a/b", ".", "..", "café"} {
            let args = JsonElement.Parse("{\"sessionId\":\"$id\"}")
            let error = Assert.Throws[StructuredRequestException](() -> SessionId.ForCreate(args))
            let slots = []StringSlot{StringSlot("id", id)}
            let text = InterfaceStrings.Format("S04-001", slots)
            Assert.Equal("Rejected session.create request with invalid sessionId: $id", text)
            Assert.Equal(-32602, error.Error.Code)
            Assert.Equal(text, error.Error.Message)
            Assert.Equal(text, InterfaceStrings.Format("SX-007", slots))
        }
        let failure = SessionId.ValidateDelete("")!!
        Assert.False(failure.success)
        Assert.Equal("Invalid sessionId", failure.error)
    }

    @Theory
    @InlineData("{}")
    @InlineData("{\"sessionId\":null}")
    @InlineData("{\"sessionId\":\"\"}")
    public func AbsentCreateIdsMintLowercaseUuidV4(body string) {
        let id = SessionId.ForCreate(JsonElement.Parse(body))
        Assert.Equal(36, id.Length)
        Assert.Equal(id.ToLowerInvariant(), id)
        Assert.Equal('4', id[14])
        Assert.Contains(id[19], "89ab")
        Assert.True(Guid.TryParseExact(id, "D", out _))
    }

    @Fact
    public async func RoutingRefusesReuseUntilTeardownAndFencesStaleActions() Task {
        let process = ProcessScope(HostScopeFixture.CreateRegistry())
        await using let engine = process.OpenEngine(LaunchConfiguration())
        let routes = engine.Routes
        let first = engine.OpenSession(CancellationToken.None, publicId: "Public", nativeId: "native", allowNativeAlias: true)
        let original = first.Route!!.Key
        using let distinct = engine.OpenSession(CancellationToken.None, publicId: "public")
        Assert.Same(first, routes.FindByNative("native")!!.Scope)
        let _ = Assert.Throws[InvalidOperationException](() -> engine.OpenSession(
            CancellationToken.None, publicId: "another", nativeId: "native", allowNativeAlias: true))
        let _ = Assert.Throws[InvalidOperationException](() -> engine.OpenSession(CancellationToken.None, publicId: "native"))
        let _ = Assert.Throws[ArgumentException]("nativeId", () -> engine.OpenSession(
            CancellationToken.None, publicId: "root", nativeId: "wrong"))

        Assert.True(routes.TryReplace(original, SessionRouteMetadata(Summary: "new summary")))
        Assert.Equal(original, routes.Find("Public")!!.Key)
        Assert.Equal("new summary", routes.Find("Public")!!.Metadata.Summary)
        {
            using let connection = engine.OpenConnection()
            using let attachment = connection.AttachSession(first)
            Assert.Equal(original, routes.Find("Public")!!.Key)
        }
        let hold = routes.TryAdmit(original)!!
        let disposal = first.DisposeAsync().AsTask()
        try {
            Assert.False(disposal.IsCompleted)
            Assert.Null(engine.FindSession("Public"))
            let _ = Assert.Throws[InvalidOperationException](() -> engine.OpenSession(CancellationToken.None, publicId: "Public"))
        } finally {
            hold.Dispose()
        }
        await disposal.WaitAsync(TimeSpan.FromSeconds(15))
        using let replacement = engine.OpenSession(CancellationToken.None, publicId: "Public")
        Assert.True(replacement.Route!!.Key.Generation > distinct.Route!!.Key.Generation)
        routes.CompleteDisposal(original)
        Assert.Equal(SessionRetirement.Stale, routes.TryBeginRetirement(original, out _))
        Assert.False(routes.TryReplace(original, SessionRouteMetadata(Summary: "stale")))
        Assert.Same(replacement, engine.FindSession("Public"))
    }

    private class CancelOnOpenClock : TimeProvider {
        internal var Caller CancellationTokenSource? = nil

        public override func GetUtcNow() DateTimeOffset {
            Caller?.Cancel()
            return DateTimeOffset.UnixEpoch
        }
    }

    @Theory
    @InlineData(false)
    @InlineData(true)
    public func CanceledOpenDoesNotReserveEitherId(preCanceled bool) {
        let clock = CancelOnOpenClock()
        let process = ProcessScope(HostScopeFixture.CreateRegistry())
        using let engine = process.OpenEngine(LaunchConfiguration(), clock: clock)
        using let caller = CancellationTokenSource()
        if preCanceled { caller.Cancel() } else { clock.Caller = caller }

        let failure = Assert.Throws[OperationCanceledException](() -> engine.OpenSession(caller.Token,
            publicId: "public", nativeId: "native", allowNativeAlias: true))
        Assert.Equal(caller.Token, failure.CancellationToken)
        Assert.Empty(engine.SnapshotSessionsForShutdown())
        using let retry = engine.OpenSession(CancellationToken.None,
            publicId: "public", nativeId: "native", allowNativeAlias: true)
        Assert.Same(retry, engine.FindSession("public"))
        Assert.Same(retry, engine.Routes.FindByNative("native")!!.Scope)
    }

    @Fact
    public async func RetirementRefusesReferencesAndAdmissionsWithoutSealing() Task {
        let process = ProcessScope(HostScopeFixture.CreateRegistry())
        await using let engine = process.OpenEngine(LaunchConfiguration())
        await using let session = engine.OpenSession(CancellationToken.None)
        let routes = engine.Routes
        let key = session.Route!!.Key
        for retain in []bool{false, true} {
            using let reference = routes.TryReference(key, retain)!!
            Assert.Equal(SessionRetirement.Referenced, routes.TryBeginRetirement(key, out _))
        }
        var pending Task?
        {
            using let admission = routes.TryAdmit(key)!!
            Assert.Equal(SessionRetirement.AdmissionBusy, routes.TryBeginRetirement(key, out pending))
            Assert.False(pending!!.IsCompleted)
            using let later = routes.TryAdmit(key)
            Assert.NotNull(later)
        }
        await pending!!.WaitAsync(TimeSpan.FromSeconds(15))
        Assert.Equal(SessionRetirement.Started, routes.TryBeginRetirement(key, out _))
        Assert.Null(routes.TryAdmit(key))
    }

    @Fact
    public async func SessionWriteReentryFailsAtOnceAndAnotherFlowTimesOutAtThirtySeconds() Task {
        let clock = ManualTimeProvider()
        let process = ProcessScope(HostScopeFixture.CreateRegistry())
        await using let engine = process.OpenEngine(LaunchConfiguration(), clock: clock)
        await using let session = engine.OpenSession(CancellationToken.None)
        let rw = session.StateLock
        let release = TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously)
        let holder = HoldWriteAsync(rw, release.Task)
        try {
            using let owner = LockOwnerScope.Enter()
            let pending = rw.AcquireWriteAsync("second-operation")
            clock.Advance(TimeSpan.FromMilliseconds(29_999))
            Assert.False(pending.IsCompleted)
            clock.Advance(TimeSpan.FromMilliseconds(1))
            let timeout = await Assert.ThrowsAsync[TimeoutException](() -> pending)
            Assert.Contains("stuck-operation", timeout.Message)
        } finally {
            release.SetResult()
            await holder
        }
    }

    private async func HoldWriteAsync(rw RecursiveReadWriteLock, release Task) Task {
        using let owner = LockOwnerScope.Enter()
        using let write = rw.TryAcquireWrite("stuck-operation")!!
        let _ = Assert.Throws[LockRecursionException](() -> rw.TryAcquireWrite("re-entry"))
        await release
    }

    @Fact
    public async func CreateAliasStaysLockedUntilCountedNestedResumeFinishes() Task {
        let table = SessionLifecycleTable(TimeProvider.System)
        let release = TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously)
        var nested Task[bool]? = nil
        let outer = table.RunCreateAsync[bool]("request", op -> {
            op.Alias("canonical")
            nested = op.ResumeNestedAsync[bool](async (_) -> {
                await release.Task
                return true
            }, CancellationToken.None)
            return Task.FromResult(true)
        }, CancellationToken.None)
        let next = table.RunSessionAsync[bool]("canonical", false, false, _ -> Task.FromResult(true), CancellationToken.None)
        try {
            Assert.NotNull(nested)
            Assert.False(outer.IsCompleted)
            Assert.False(next.IsCompleted)
        } finally {
            release.SetResult()
            let _ = await Task.WhenAll(outer, next, nested!!).WaitAsync(TimeSpan.FromSeconds(15))
        }
    }
}
