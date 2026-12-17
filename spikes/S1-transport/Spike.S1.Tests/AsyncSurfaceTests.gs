package Spike.S1.Tests

import Galaxy.Base.Time
import System
import System.Collections.Generic
import System.Runtime.CompilerServices
import System.Threading
import System.Threading.Tasks
import Xunit

public class AsyncSurfaceTests {
    @Fact
    public async func ValueTask_SyncAndAsyncCompletionPaths_WorkCorrectly() Task {
        let syncVoid = CompleteSyncOrAsyncVoid(true)
        Assert.True(syncVoid.IsCompletedSuccessfully)
        await syncVoid

        let asyncVoid = CompleteSyncOrAsyncVoid(false)
        await asyncVoid

        let syncTyped = ComputeSyncOrAsync(21, true)
        Assert.True(syncTyped.IsCompletedSuccessfully)
        Assert.Equal(42, await syncTyped)

        let asyncTyped = ComputeSyncOrAsync(21, false)
        Assert.Equal(42, await asyncTyped)
    }

    private func CompleteSyncOrAsyncVoid(syncPath bool) ValueTask {
        if syncPath {
            return ValueTask.CompletedTask
        }
        return CompleteAsyncVoidCore()
    }

    private async func CompleteAsyncVoidCore() ValueTask {
        await Task.Yield()
    }

    private func ComputeSyncOrAsync(input int32, syncPath bool) ValueTask[int32] {
        if syncPath {
            return ValueTask[int32](input * 2)
        }
        return ComputeAsyncCore(input)
    }

    private async func ComputeAsyncCore(input int32) ValueTask[int32] {
        await Task.Yield()
        return input * 2
    }

    @Fact
    public async func AwaitUsing_IAsyncDisposable_DisposesInLifoOrderAndOnException() Task {
        let events = List[string]()

        {
            await using let first = RecordingAsyncDisposable("first", events, false)
            await using let second = RecordingAsyncDisposable("second", events, true)
            events.Add("body")
        }

        Assert.Equal(
            []string{"body", "dispose-start:second", "dispose-end:second", "dispose-start:first", "dispose-end:first"},
            events.ToArray()
        )

        let exEvents = List[string]()
        let _ = await Assert.ThrowsAsync[InvalidOperationException](async () -> {
            await using let outer = RecordingAsyncDisposable("outer", exEvents, true)
            await using let inner = RecordingAsyncDisposable("inner", exEvents, true)
            exEvents.Add("throwing")
            throw InvalidOperationException("boom")
        })

        Assert.Equal(
            []string{"throwing", "dispose-start:inner", "dispose-end:inner", "dispose-start:outer", "dispose-end:outer"},
            exEvents.ToArray()
        )
    }

    @Fact
    public async func AwaitFor_IAsyncEnumerable_StopsPromptlyOnCancellationAndForwardsEnumeratorCancellation() Task {
        let clock = ManualTimeProvider()
        using let cts = CancellationTokenSource()
        let received = List[int32]()
        var observedCancelledInGenerator = false

        let _ = await Assert.ThrowsAnyAsync[OperationCanceledException](async () -> {
            await for item in GenerateItemsAsync(clock, () -> { observedCancelledInGenerator = true }).WithCancellation(cts.Token) {
                received.Add(item)
                if item == 2 {
                    cts.Cancel()
                }
            }
        })

        Assert.Equal([]int32{0, 1, 2}, received.ToArray())
        Assert.True(observedCancelledInGenerator, "Expected @EnumeratorCancellation to forward WithCancellation(ct) into the async iterator.")

        // Probe all 4 @EnumeratorCancellation token combinations without hanging.
        using let directCts = CancellationTokenSource()
        using let withCts = CancellationTokenSource()

        let tokenDefaultOnly = await CaptureSingleTokenAsync(InspectTokenAsync())
        let tokenWithOnly = await CaptureSingleTokenAsync(InspectTokenAsync().WithCancellation(withCts.Token))
        let tokenDirectOnly = await CaptureSingleTokenAsync(InspectTokenAsync(directCts.Token))
        let tokenBoth = await CaptureSingleTokenAsync(InspectTokenAsync(directCts.Token).WithCancellation(withCts.Token))

        Assert.False(tokenDefaultOnly.CanBeCanceled)
        Assert.Equal(withCts.Token, tokenWithOnly)
        Assert.Equal(directCts.Token, tokenDirectOnly)

        // Empirical G# 0.6.85 gap characterization:
        // When BOTH a non-default direct token and WithCancellation(withCts.Token) are supplied,
        // gsc 0.6.85 overwrites the parameter with withCts.Token instead of emitting
        // CancellationTokenSource.CreateLinkedTokenSource(directToken, enumeratorToken).
        // Runtime code must link multiple tokens explicitly before passing a single token.
        directCts.Cancel()
        let directTriggeredCombined = tokenBoth.IsCancellationRequested
        withCts.Cancel()
        let withTriggeredCombined = tokenBoth.IsCancellationRequested

        Assert.Equal(withCts.Token, tokenBoth)
        Assert.False(directTriggeredCombined)
        Assert.True(withTriggeredCombined)
    }

    private async func CaptureSingleTokenAsync(source IAsyncEnumerable[CancellationToken]) Task[CancellationToken] {
        await for t in source {
            return t
        }
        return CancellationToken.None
    }

    private async func CaptureSingleTokenAsync(source ConfiguredCancelableAsyncEnumerable[CancellationToken]) Task[CancellationToken] {
        await for t in source {
            return t
        }
        return CancellationToken.None
    }

    private async func InspectTokenAsync(
        @EnumeratorCancellation ct CancellationToken = default(CancellationToken)
    ) IAsyncEnumerable[CancellationToken] {
        await Task.Yield()
        yield ct
    }

    private async func GenerateItemsAsync(
        clock TimeProvider,
        onCancelled Action,
        @EnumeratorCancellation ct CancellationToken = default(CancellationToken)
    ) IAsyncEnumerable[int32] {
        try {
            var i = 0
            while true {
                if i > 2 {
                    await Task.Delay(TimeSpan.FromSeconds(60), clock, ct)
                } else {
                    ct.ThrowIfCancellationRequested()
                    await Task.Yield()
                }
                yield i
                i += 1
            }
        } finally {
            if ct.IsCancellationRequested {
                onCancelled()
            }
        }
    }

    @Fact
    public async func AsyncLocal_FlowsAcrossAwaitContinuationsAndIsolatesSiblings() Task {
        let ambient = AsyncLocal[string]()
        ambient.Value = "root"

        await Task.Yield()
        Assert.Equal("root", ambient.Value)

        let taskA = RunAsyncLocalFlowAsync(ambient, "flow-A")
        let taskB = RunAsyncLocalFlowAsync(ambient, "flow-B")
        let results = await Task.WhenAll(taskA, taskB)

        Assert.Equal("flow-A:flow-A", results[0])
        Assert.Equal("flow-B:flow-B", results[1])
        Assert.Equal("root", ambient.Value)
    }

    private async func RunAsyncLocalFlowAsync(ambient AsyncLocal[string], value string) Task[string] {
        ambient.Value = value
        await Task.Yield()
        let afterYield = ambient.Value ?? "<nil>"
        let afterRun = await Task.Run(async () -> {
            await Task.Yield()
            return ambient.Value ?? "<nil>"
        })
        return "$afterYield:$afterRun"
    }

    @Fact
    public async func ReaderWriterLockSlim_TryEnterReadLock30s_SucceedsOnceWriterReleases() Task {
        using let rwLock = ReaderWriterLockSlim()
        using let writerEntered = ManualResetEventSlim(false)
        using let releaseWriter = ManualResetEventSlim(false)
        using let readerAttempting = ManualResetEventSlim(false)
        var sharedValue = 0

        let writerTask = Task.Factory.StartNew(() -> {
            rwLock.EnterWriteLock()
            try {
                writerEntered.Set()
                let _ = releaseWriter.Wait(TimeSpan.FromSeconds(10))
                Volatile.Write(ref sharedValue, 99)
            } finally {
                rwLock.ExitWriteLock()
            }
        }, CancellationToken.None, TaskCreationOptions.LongRunning, TaskScheduler.Default)

        Assert.True(writerEntered.Wait(TimeSpan.FromSeconds(5)))

        let readerEntered = TaskCompletionSource[bool](TaskCreationOptions.RunContinuationsAsynchronously)
        let readerTask = Task.Run(() -> {
            readerAttempting.Set()
            let acquired = rwLock.TryEnterReadLock(TimeSpan.FromSeconds(30))
            if !acquired {
                let _ = readerEntered.TrySetResult(false)
                return -1
            }
            try {
                let _ = readerEntered.TrySetResult(true)
                return Volatile.Read(in sharedValue)
            } finally {
                rwLock.ExitReadLock()
            }
        })

        Assert.True(readerAttempting.Wait(TimeSpan.FromSeconds(5)))
        // Wait briefly while write lock is held to ensure reader blocks on TryEnterReadLock(30s), then release writer.
        await Task.Delay(25)
        Assert.False(readerEntered.Task.IsCompleted)

        releaseWriter.Set()
        await writerTask.WaitAsync(TimeSpan.FromSeconds(10))

        let entered = await readerEntered.Task.WaitAsync(TimeSpan.FromSeconds(10))
        let readVal = await readerTask.WaitAsync(TimeSpan.FromSeconds(10))
        Assert.True(entered)
        Assert.Equal(99, readVal)
    }
}

internal class RecordingAsyncDisposable : IAsyncDisposable {
    private let name string
    private let log List[string]
    private let asyncYield bool

    public init(name string, log List[string], asyncYield bool) {
        this.name = name
        this.log = log
        this.asyncYield = asyncYield
    }

    public func DisposeAsync() ValueTask {
        log.Add("dispose-start:$name")
        if !asyncYield {
            log.Add("dispose-end:$name")
            return ValueTask.CompletedTask
        }
        return DisposeAsyncCore()
    }

    private async func DisposeAsyncCore() ValueTask {
        await Task.Yield()
        log.Add("dispose-end:$name")
    }
}
