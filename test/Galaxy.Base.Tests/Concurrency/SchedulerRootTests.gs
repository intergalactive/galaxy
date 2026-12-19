package Galaxy.Base.Tests.Concurrency

import Galaxy.Base.Concurrency
import Galaxy.Base.Time
import Galaxy.Runtime.Core
import System
import System.Collections.Generic
import System.Threading
import System.Threading.Tasks
import Xunit

public class SchedulerRootTests {
    private class Approval : IPermissionPreApproval { }
    private class Request : IClientRequestContext { }
    private class ProgramCall : IProgramCallContext { }

    private class ChildFault : Exception {
        internal let Payload object

        internal init(payload object) : base("child fault") {
            Payload = payload
        }
    }

    private class WatchdogClock(beforeFirstSample Action? = nil) : TimeProvider {
        private class ArmingTimer(inner ITimer, armed TaskCompletionSource) : ITimer {
            public func Change(dueTime TimeSpan, period TimeSpan) bool {
                let changed = inner.Change(dueTime, period)
                if changed && dueTime != Timeout.InfiniteTimeSpan {
                    let _ = armed.TrySetResult()
                }
                return changed
            }

            public func Dispose() -> inner.Dispose()
            public func DisposeAsync() ValueTask -> inner.DisposeAsync()
        }

        internal let Armed TaskCompletionSource = TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously)
        private let inner ManualTimeProvider = ManualTimeProvider()
        private var samples int32 = 0

        public override prop TimestampFrequency int64 {
            get -> inner.TimestampFrequency
        }

        internal func Advance(delta TimeSpan) -> inner.Advance(delta)

        public override func GetTimestamp() int64 {
            if Interlocked.Increment(ref samples) == 1 {
                beforeFirstSample?.Invoke()
            }
            return inner.GetTimestamp()
        }

        public override func CreateTimer(callback TimerCallback, state object?, dueTime TimeSpan, period TimeSpan) ITimer ->
            ArmingTimer(inner.CreateTimer(callback, state, dueTime, period), Armed)
    }

    private func Signal() TaskCompletionSource -> TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously)

    private func RunRoot(caller CancellationToken, work Func[SchedulerRoot, Task]) Task ->
        SchedulerRoot.RunAsync(caller, work, TimeSpan.FromSeconds(30), ManualTimeProvider())

    @Fact
    public async func AmbientValuesFlowThroughHopsAndChildrenWithoutLeakingToSibling() Task {
        let entered = Signal()
        let release = Signal()
        let approval = Approval()
        let current = Request()
        let context = ProgramCall()
        let first = RunRoot(CancellationToken.None, async (root) -> {
            using let host = RuntimeContext.HostEventIsolationId.Push(17U)
            using let permission = RuntimeContext.PermissionPreApproval.Push(approval)
            using let request = RuntimeContext.CurrentClientRequest.Push(current)
            using let program = RuntimeContext.ProgramCallContext.Push(context)
            await RunRoot(root.Token, async (hop) -> {
                Assert.Equal(17U, RuntimeContext.HostEventIsolationId.Current!!)
                let child = hop.Spawn(async (_) -> {
                    using let nested = RuntimeContext.HostEventIsolationId.Push(19U)
                    entered.SetResult()
                    await release.Task
                    Assert.Equal(19U, RuntimeContext.HostEventIsolationId.Current!!)
                    Assert.Same(approval, RuntimeContext.PermissionPreApproval.Current)
                    Assert.Same(current, RuntimeContext.CurrentClientRequest.Current)
                    Assert.Same(context, RuntimeContext.ProgramCallContext.Current)
                })
                await child.Completion
                Assert.Equal(17U, RuntimeContext.HostEventIsolationId.Current!!)
            })
        })
        try {
            await entered.Task.WaitAsync(TestLiveness.Watchdog)
            await RunRoot(CancellationToken.None, (_) -> {
                CheckEmpty()
                return Task.CompletedTask
            }).WaitAsync(TestLiveness.Watchdog)
        } finally {
            release.SetResult()
        }
        await first.WaitAsync(TestLiveness.Watchdog)
        CheckEmpty()
    }

    private func CheckEmpty() {
        Assert.Null(RuntimeContext.HostEventIsolationId.Current)
        Assert.Null(RuntimeContext.PermissionPreApproval.Current)
        Assert.Null(RuntimeContext.CurrentClientRequest.Current)
        Assert.Null(RuntimeContext.ProgramCallContext.Current)
    }

    @Fact
    public async func RootsAndChildrenDoNotInheritTheCallersLockOwner() Task {
        using let owner = LockOwnerScope.Enter()
        let rw = RecursiveReadWriteLock.CreateSessionLock(ManualTimeProvider(), LockOrderChecker(true))
        using let write = rw.TryAcquireWrite()!!
        using let ambient = RuntimeContext.HostEventIsolationId.Push(17U)
        await RunRoot(CancellationToken.None, async (root) -> {
            using let rootOwner = LockOwnerScope.Enter()
            Assert.Null(rw.TryAcquireRead())
            Assert.Equal(17U, RuntimeContext.HostEventIsolationId.Current!!)

            let rootLock = RecursiveReadWriteLock.CreateSessionLock(ManualTimeProvider(), LockOrderChecker(true))
            using let rootWrite = rootLock.TryAcquireWrite()!!
            let child = root.Spawn((_) -> {
                using let childOwner = LockOwnerScope.Enter()
                Assert.Null(rootLock.TryAcquireRead())
                Assert.Equal(17U, RuntimeContext.HostEventIsolationId.Current!!)
                return Task.CompletedTask
            })
            await child.Completion
        }).WaitAsync(TestLiveness.Watchdog)
        Assert.True(rw.IsWriteLockHeldByCurrentFlow)
    }

    @Fact
    public func AmbientGuardsRestoreOuterValuesAndThenClearAllFourFlows() {
        let first = Approval()
        let second = Approval()
        {
            using let host = RuntimeContext.HostEventIsolationId.Push(7U)
            using let permission = RuntimeContext.PermissionPreApproval.Push(first)
            using let request = RuntimeContext.CurrentClientRequest.Push(Request())
            using let program = RuntimeContext.ProgramCallContext.Push(ProgramCall())
            {
                using let replacement = RuntimeContext.PermissionPreApproval.Push(second)
                let _ = Assert.Throws[InvalidOperationException](() -> permission.Dispose())
                Assert.Same(second, RuntimeContext.PermissionPreApproval.Current)
            }
            Assert.Same(first, RuntimeContext.PermissionPreApproval.Current)
        }
        CheckEmpty()
    }

    @Fact
    public async func CancellationReachesNestedRootsAndChildrenButNotAnIndependentSibling() Task {
        using let caller = CancellationTokenSource()
        let leftReady = Signal()
        let rightReady = Signal()
        let siblingReady = Signal()
        let release = Signal()
        let tokens = List[CancellationToken]()
        let sibling = RunRoot(CancellationToken.None, async (root) -> {
            siblingReady.SetResult()
            await release.Task
            Assert.False(root.Token.IsCancellationRequested)
        })
        let task = RunRoot(caller.Token, async (root) -> {
            tokens.Add(root.Token)
            let left = root.Spawn(async (token) -> {
                tokens.Add(token)
                leftReady.SetResult()
                await Task.Delay(Timeout.InfiniteTimeSpan, token)
            })
            await leftReady.Task
            await RunRoot(root.Token, async (nested) -> {
                tokens.Add(nested.Token)
                let right = nested.Spawn(async (token) -> {
                    tokens.Add(token)
                    rightReady.SetResult()
                    await Task.Delay(Timeout.InfiniteTimeSpan, token)
                })
                await right.Completion
            })
            await left.Completion
        })
        try {
            await Task.WhenAll(rightReady.Task, siblingReady.Task).WaitAsync(TestLiveness.Watchdog)
            caller.Cancel()
            let _ = await Assert.ThrowsAnyAsync[OperationCanceledException](() -> task).WaitAsync(TestLiveness.Watchdog)
            Assert.Equal(4, HashSet[CancellationToken](tokens).Count)
            for token in tokens {
                Assert.True(token.IsCancellationRequested)
            }
        } finally {
            caller.Cancel()
            release.SetResult()
        }
        await sibling.WaitAsync(TestLiveness.Watchdog)
    }

    private async func ParentAsync(
        caller CancellationToken,
        ready TaskCompletionSource,
        cleaning TaskCompletionSource,
        release TaskCompletionSource,
        events List[string]
    ) Task {
        try {
            await RunRoot(caller, async (root) -> {
                let child = root.Spawn(async (token) -> {
                    ready.SetResult()
                    try {
                        await Task.Delay(Timeout.InfiniteTimeSpan, token)
                    } finally {
                        cleaning.SetResult()
                        await release.Task
                        events.Add("child cleaned")
                    }
                })
                // Leave the child to its owner, rather than explicitly joining it.
                await Task.Delay(Timeout.InfiniteTimeSpan, root.Token)
            })
        } finally {
            events.Add("parent unwound")
        }
    }

    @Fact
    public async func ParentCannotUnwindUntilChildCompletesAsyncCleanup() Task {
        using let caller = CancellationTokenSource()
        let ready = Signal()
        let cleaning = Signal()
        let release = Signal()
        let events = List[string]()
        let parent = ParentAsync(caller.Token, ready, cleaning, release, events)
        try {
            await ready.Task.WaitAsync(TestLiveness.Watchdog)
            caller.Cancel()
            await cleaning.Task.WaitAsync(TestLiveness.Watchdog)
            Assert.False(parent.IsCompleted)
        } finally {
            caller.Cancel()
            release.SetResult()
        }
        let _ = await Assert.ThrowsAnyAsync[OperationCanceledException](() -> parent).WaitAsync(TestLiveness.Watchdog)
        Assert.Equal([]string{"child cleaned", "parent unwound"}, events.ToArray())
    }

    @Fact
    public async func FaultedChildPreservesTheActualExceptionAndPayloadAcrossRoots() Task {
        let payload = Object()
        let original = ChildFault(payload)
        let childStarted = Signal()
        let failure = Signal()
        let task = RunRoot(CancellationToken.None, (root) ->
            RunRoot(root.Token, (hop) -> {
                let _ = hop.Spawn(async (_) -> {
                    childStarted.SetResult()
                    await failure.Task
                    throw original
                })
                return Task.CompletedTask
            })
        )
        try {
            await childStarted.Task.WaitAsync(TestLiveness.Watchdog)
        } finally {
            failure.SetResult()
        }
        let caught = await Assert.ThrowsAsync[ChildFault](() -> task).WaitAsync(TestLiveness.Watchdog)
        Assert.Same(original, caught)
        Assert.Same(payload, caught.Payload)
    }

    @Fact
    public async func BlockedWatchdogClockCannotStallCallerCancelOrRootCancellation() Task {
        using let caller = CancellationTokenSource()
        let releaseClock = Signal()
        let clockEntered = Signal()
        let started = Signal()
        let cleaning = Signal()
        let releaseCleanup = Signal()
        let clock = WatchdogClock(() -> {
            clockEntered.SetResult()
            releaseClock.Task.GetAwaiter().GetResult()
        })
        let parent = SchedulerRoot.RunAsync(caller.Token, async (root) -> {
            started.SetResult()
            try {
                await Task.Delay(Timeout.InfiniteTimeSpan, root.Token)
            } finally {
                cleaning.SetResult()
                await releaseCleanup.Task
            }
        }, TimeSpan.FromSeconds(1), clock)
        try {
            await started.Task.WaitAsync(TestLiveness.Watchdog)
            let cancelling = TestLiveness.RunDedicated(() -> caller.Cancel())
            await clockEntered.Task.WaitAsync(TestLiveness.Watchdog)
            await cancelling.WaitAsync(TestLiveness.Watchdog)
            await cleaning.Task.WaitAsync(TestLiveness.Watchdog)
            Assert.False(parent.IsCompleted)
        } finally {
            releaseClock.SetResult()
            let _ = caller.CancelAsync()
            let _ = releaseCleanup.TrySetResult()
        }
        let _ = await Assert.ThrowsAnyAsync[OperationCanceledException](() -> parent).WaitAsync(TestLiveness.Watchdog)
    }

    @Fact
    public async func WatchdogReportsWhileDelegateStillAwaitsChildCleanupWithoutMaskingFault() Task {
        using let caller = CancellationTokenSource()
        let started = Signal()
        let cleaning = Signal()
        let release = Signal()
        let clock = WatchdogClock()
        let budget = TimeSpan.FromMilliseconds(20)
        let overrun = TaskCompletionSource[BoundedTeardownReport](TaskCreationOptions.RunContinuationsAsynchronously)
        let events = List[string]()
        let original = ChildFault(Object())
        let parent = Task.Run(async () -> {
            try {
                await SchedulerRoot.RunAsync(caller.Token, async (root) -> {
                    let child = root.Spawn(async (token) -> {
                        started.SetResult()
                        try {
                            await Task.Delay(Timeout.InfiniteTimeSpan, token)
                        } finally {
                            cleaning.SetResult()
                            await release.Task
                            events.Add("child cleaned")
                            throw original
                        }
                    })
                    await child.Completion
                }, budget, clock, report -> {
                    overrun.SetResult(report)
                    throw InvalidOperationException("reporter failed")
                })
            } finally {
                events.Add("parent unwound")
            }
        })
        try {
            await started.Task.WaitAsync(TestLiveness.Watchdog)
            caller.Cancel()
            await cleaning.Task.WaitAsync(TestLiveness.Watchdog)
            await clock.Armed.Task.WaitAsync(TestLiveness.Watchdog)
            clock.Advance(budget)
            Assert.False(overrun.Task.IsCompleted)
            clock.Advance(TimeSpan.FromTicks(1))
            let report = await overrun.Task.WaitAsync(TestLiveness.Watchdog)
            Assert.True(report.TimedOut)
            Assert.Equal(budget + TimeSpan.FromTicks(1), report.Elapsed)
            Assert.False(parent.IsCompleted)
        } finally {
            caller.Cancel()
            release.SetResult()
        }
        let caught = await Assert.ThrowsAsync[ChildFault](() -> parent).WaitAsync(TestLiveness.Watchdog)
        Assert.Same(original, caught)
        Assert.Same(original.Payload, caught.Payload)
        Assert.Equal([]string{"child cleaned", "parent unwound"}, events.ToArray())
    }
}
