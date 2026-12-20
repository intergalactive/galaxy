package Galaxy.Sdk.Tests

import Galaxy.Base.Time
import Galaxy.Sdk
import Microsoft.Extensions.Logging
import System
import System.IO
import System.IO.Pipelines
import System.Linq
import System.Text
import System.Threading
import System.Threading.Tasks
import Xunit

public class SdkStderrPumpTests {
    @Fact
    public async func BlockedEchoDropsOverflowWithoutStallingDiagnosticCapture() Task {
        let pipe = Pipe()
        let timeout = TimeSpan.FromSeconds(15)
        let entered = TaskCompletionSource[bool](TaskCreationOptions.RunContinuationsAsynchronously)
        let release = TaskCompletionSource[bool](TaskCreationOptions.RunContinuationsAsynchronously)
        let eof = TaskCompletionSource[bool](TaskCreationOptions.RunContinuationsAsynchronously)
        using let captured = SemaphoreSlim(0)
        using let echoed = MemoryStream()
        let diagnostics = SdkStderrDiagnostics(nil)
        let pump = SdkStderrPump(pipe.Reader.AsStream(), (chunk, _) -> {
            echoed.Write(chunk.Span)
            let _ = entered.TrySetResult(true)
            return ValueTask(release.Task)
        }, ManualTimeProvider(), capture: chunk -> {
            let retained = diagnostics.Capture(chunk)
            let _ = captured.Release()
            return retained
        }, completeCapture: () -> {
            let retained = diagnostics.CompleteCapture()
            let _ = eof.TrySetResult(true)
            return retained
        })
        let accepted = []string{"in progress\n", "queued 1\n", "queued 2\n", "queued 3\n", "queued 4\n"}
        let overflow = []string{"dropped 1\n", "dropped 2"}
        let delivered = String.Concat(accepted)
        try {
            try {
                for chunk in accepted.Concat(overflow) {
                    let _ = await pipe.Writer.WriteAsync(Encoding.UTF8.GetBytes(chunk)).AsTask().WaitAsync(timeout)
                    // Keep writes in separate reads, and block echo before filling the queue.
                    Assert.True(await captured.WaitAsync(timeout))
                    if chunk == accepted[0] { await entered.Task.WaitAsync(timeout) }
                }
            } finally { pipe.Writer.Complete() }
            // Writer completion alone would let the pump race echo while processing its last reads.
            await eof.Task.WaitAsync(timeout)
            Assert.Equal(delivered + String.Concat(overflow), diagnostics.Read())
            Assert.Equal[int64?](int64(Encoding.UTF8.GetByteCount(delivered + String.Concat(overflow))), pump.BytesAtEof)
        } finally {
            let _ = release.TrySetResult(true)
            await pump.FinishAtExitAsync().WaitAsync(timeout)
        }
        Assert.Equal(delivered, Encoding.UTF8.GetString(echoed.ToArray()))
    }

    @Fact
    public func ReadinessReleasesStartupHistoryAndKeepsTheLastEightKiB() {
        let diagnostics = SdkStderrDiagnostics(nil)
        let startup = "discarded" + String('a', 8192)
        let _ = diagnostics.Capture(Encoding.UTF8.GetBytes(startup).AsMemory())
        Assert.Equal(startup, diagnostics.Read())
        diagnostics.KeepTailOnly()
        let _ = diagnostics.Capture(Encoding.UTF8.GetBytes("latest").AsMemory())
        Assert.Equal(String('a', 8192 - 6) + "latest", diagnostics.Read())
    }

    @Fact
    public async func EofFinishesWithoutWarning() Task {
        let clock = ManualTimeProvider()
        let logger = PumpWarningLog()
        let eof = TaskCompletionSource[bool](TaskCreationOptions.RunContinuationsAsynchronously)
        let echoed = TaskCompletionSource[bool](TaskCreationOptions.RunContinuationsAsynchronously)
        let input = PumpStream(false, eof.Task)
        var actual uint8 = 0
        let pump = SdkStderrPump(input, (chunk, _) -> {
            actual = chunk.Span[0]
            let _ = echoed.TrySetResult(true)
            return ValueTask.CompletedTask
        }, clock, logger)
        await echoed.Task.WaitAsync(TimeSpan.FromSeconds(15))
        let finish = pump.FinishAtExitAsync()
        clock.Advance(TimeSpan.FromMilliseconds(4999))
        Assert.False(finish.IsCompleted)
        let _ = eof.TrySetResult(true)
        await finish.WaitAsync(TimeSpan.FromSeconds(15))
        clock.Advance(TimeSpan.FromMilliseconds(1))
        Assert.Equal(uint8(42), actual)
        Assert.Equal(1, input.Disposals)
        Assert.Equal(0, logger.Warnings)
    }

    @Theory
    @InlineData(true)
    @InlineData(false)
    public async func DeadlineRequestsCancellationAndTheDrainDisposesItsStream(blockRead bool) Task {
        let clock = ManualTimeProvider()
        let logger = PumpWarningLog()
        let releaseRead = TaskCompletionSource[bool](TaskCreationOptions.RunContinuationsAsynchronously)
        let input = PumpStream(blockRead, readExitGate: releaseRead.Task)
        let echoEntered = TaskCompletionSource[bool](TaskCreationOptions.RunContinuationsAsynchronously)
        let echoEnded = TaskCompletionSource[bool](TaskCreationOptions.RunContinuationsAsynchronously)
        let pump = SdkStderrPump(input, (_, token) -> ValueTask(WaitForCancellationAsync(token, echoEntered, echoEnded)), clock, logger)
        let entered = blockRead ? input.ReadEntered : echoEntered
        await entered.Task.WaitAsync(TimeSpan.FromSeconds(15))
        clock.Advance(TimeSpan.FromSeconds(20))
        Assert.Equal(0, input.Disposals)
        let finish = pump.FinishAtExitAsync()
        clock.Advance(TimeSpan.FromMilliseconds(4999))
        Assert.False(finish.IsCompleted)
        Assert.Equal(0, input.Disposals)
        try {
            clock.Advance(TimeSpan.FromMilliseconds(1))
            if blockRead {
                await input.Disposed.Task.WaitAsync(TimeSpan.FromSeconds(15))
                Assert.False(finish.IsCompleted)
            }
        } finally { let _ = releaseRead.TrySetResult(true) }
        await finish.WaitAsync(TimeSpan.FromSeconds(15))
        if blockRead {
            Assert.True(input.ReadEnded.Task.IsCompletedSuccessfully)
            Assert.Null(pump.BytesAtEof)
        }
        else { await echoEnded.Task.WaitAsync(TimeSpan.FromSeconds(15)) }
        await logger.Logged.Task.WaitAsync(TimeSpan.FromSeconds(15))
        Assert.True(input.Disposed.Task.IsCompletedSuccessfully)
        Assert.Equal(1, logger.Warnings)
        Assert.Equal(1, input.Disposals)
    }

    @Fact
    public async func DeadlineCancelsTheReadBeforeDisposingAStreamThatWaitsForIt() Task {
        let clock = ManualTimeProvider()
        let input = PumpStream(true, waitForReadOnDispose: true)
        let pump = SdkStderrPump(input, (_, _) -> ValueTask.CompletedTask, clock)
        await input.ReadEntered.Task.WaitAsync(TimeSpan.FromSeconds(15))
        let finish = pump.FinishAtExitAsync()
        let advancing = Task.Run(() -> clock.Advance(TimeSpan.FromSeconds(5)))
        await finish.WaitAsync(TimeSpan.FromSeconds(15))
        await advancing.WaitAsync(TimeSpan.FromSeconds(15))
        Assert.True(input.ReadEnded.Task.IsCompletedSuccessfully)
        Assert.True(input.Disposed.Task.IsCompletedSuccessfully)
        Assert.Equal(1, input.Disposals)
    }

    @Fact
    public async func DeadlineWaitsForTheCloseAlreadyStartedByEof() Task {
        let clock = ExpiringStderrClock()
        let logger = PumpWarningLog()
        let releaseClose = TaskCompletionSource[bool](TaskCreationOptions.RunContinuationsAsynchronously)
        let input = PumpStream(false, disposeGate: releaseClose.Task)
        let pump = SdkStderrPump(input, (_, _) -> ValueTask.CompletedTask, clock, logger)
        try {
            await input.DisposeEntered.Task.WaitAsync(TimeSpan.FromSeconds(15))
            let finish = pump.FinishAtExitAsync()
            Assert.False(finish.IsCompleted)
            Assert.False(input.Disposed.Task.IsCompleted)
            let _ = releaseClose.TrySetResult(true)
            await finish.WaitAsync(TimeSpan.FromSeconds(15))
            await logger.Logged.Task.WaitAsync(TimeSpan.FromSeconds(15))
            Assert.True(input.Disposed.Task.IsCompletedSuccessfully)
            Assert.Equal(1, input.Disposals)
        } finally { let _ = releaseClose.TrySetResult(true) }
    }

    @Fact
    public async func DeadlineShutdownDoesNotWaitForWarningLogger() Task {
        let clock = ManualTimeProvider()
        let released = TaskCompletionSource[bool](TaskCreationOptions.RunContinuationsAsynchronously)
        let logger = PumpWarningLog(released.Task)
        let input = PumpStream(true)
        let pump = SdkStderrPump(input, (_, _) -> ValueTask.CompletedTask, clock, logger)
        await input.ReadEntered.Task.WaitAsync(TimeSpan.FromSeconds(15))
        let finish = pump.FinishAtExitAsync()
        try {
            clock.Advance(TimeSpan.FromSeconds(5))
            await logger.Entered.Task.WaitAsync(TimeSpan.FromSeconds(15))
            await finish.WaitAsync(TimeSpan.FromSeconds(15))
            Assert.False(logger.Logged.Task.IsCompleted)
            await input.Disposed.Task.WaitAsync(TimeSpan.FromSeconds(15))
            Assert.Equal(1, input.Disposals)
        } finally {
            let _ = released.TrySetResult(true)
            await logger.Logged.Task.WaitAsync(TimeSpan.FromSeconds(15))
        }
        Assert.Equal(1, logger.Warnings)
    }

    @Fact
    public async func SynchronousEchoCannotBlockPumpConstruction() Task {
        let clock = ManualTimeProvider()
        let entered = TaskCompletionSource[bool](TaskCreationOptions.RunContinuationsAsynchronously)
        using let release = ManualResetEventSlim(false)
        let input = PumpStream(false)
        let constructing = Task.Run(() -> SdkStderrPump(input, (_, token) -> {
            using let registration = token.Register(() -> release.Set())
            let _ = entered.TrySetResult(true)
            if !release.Wait(TimeSpan.FromSeconds(30)) { throw TimeoutException() }
            token.ThrowIfCancellationRequested()
            return ValueTask.CompletedTask
        }, clock))
        try {
            await entered.Task.WaitAsync(TimeSpan.FromSeconds(15))
            let pump = await constructing.WaitAsync(TimeSpan.FromSeconds(15))
            let finish = pump.FinishAtExitAsync()
            Assert.False(finish.IsCompleted)
            clock.Advance(TimeSpan.FromSeconds(5))
            await finish.WaitAsync(TimeSpan.FromSeconds(15))
            await input.Disposed.Task.WaitAsync(TimeSpan.FromSeconds(15))
            Assert.Equal(1, input.Disposals)
        } finally { release.Set() }
    }

    @Fact
    public async func DeadlineClosesPipeAndDetachesEchoDespiteABlockedCancellationRegistration() Task {
        let clock = ManualTimeProvider()
        let logger = PumpWarningLog()
        let echoEntered = TaskCompletionSource[bool](TaskCreationOptions.RunContinuationsAsynchronously)
        let callbackEntered = TaskCompletionSource[bool](TaskCreationOptions.RunContinuationsAsynchronously)
        let releaseCallback = TaskCompletionSource[bool](TaskCreationOptions.RunContinuationsAsynchronously)
        let callbackCheckedSource = TaskCompletionSource[bool](TaskCreationOptions.RunContinuationsAsynchronously)
        let input = PumpStream(false)
        var echo Task? = nil
        let pump = SdkStderrPump(input, (_, token) -> {
            let interrupted = Task.Delay(Timeout.Infinite, token)
            echo = interrupted
            // Cancel invokes this later registration first, keeping the echo pending.
            let _ = token.Register(() -> {
                let _ = callbackEntered.TrySetResult(true)
                try {
                    let _ = releaseCallback.Task.GetAwaiter().GetResult()
                    let _ = callbackCheckedSource.TrySetResult(token.WaitHandle.WaitOne(0))
                } catch (error Exception) { let _ = callbackCheckedSource.TrySetException(error) }
            })
            let _ = echoEntered.TrySetResult(true)
            return ValueTask(interrupted)
        }, clock, logger)
        await echoEntered.Task.WaitAsync(TimeSpan.FromSeconds(15))
        let finish = pump.FinishAtExitAsync()
        let advancing = Task.Run(() -> clock.Advance(TimeSpan.FromSeconds(5)))
        try {
            await callbackEntered.Task.WaitAsync(TimeSpan.FromSeconds(15))
            await advancing.WaitAsync(TimeSpan.FromSeconds(15))
            await finish.WaitAsync(TimeSpan.FromSeconds(15))
            await logger.Logged.Task.WaitAsync(TimeSpan.FromSeconds(15))
            Assert.False(echo!!.IsCompleted)
            Assert.True(input.Disposed.Task.IsCompletedSuccessfully)
            Assert.Equal(1, input.Disposals)
            Assert.False(callbackCheckedSource.Task.IsCompleted)
        } finally {
            let _ = releaseCallback.TrySetResult(true)
            await advancing.WaitAsync(TimeSpan.FromSeconds(15))
        }
        Assert.True(await callbackCheckedSource.Task.WaitAsync(TimeSpan.FromSeconds(15)))
        await input.Disposed.Task.WaitAsync(TimeSpan.FromSeconds(15))
        Assert.Equal(1, input.Disposals)
    }

    private async func WaitForCancellationAsync(token CancellationToken, entered TaskCompletionSource[bool],
                                                ended TaskCompletionSource[bool]) Task {
        try {
            let waiting = Task.Delay(Timeout.Infinite, token)
            let _ = entered.TrySetResult(true)
            await waiting
        }
        finally { let _ = ended.TrySetResult(true) }
    }
}

internal class PumpStream : MemoryStream {
    internal var Disposals int32
    internal let ReadEntered TaskCompletionSource[bool] = TaskCompletionSource[bool](TaskCreationOptions.RunContinuationsAsynchronously)
    internal let ReadEnded TaskCompletionSource[bool] = TaskCompletionSource[bool](TaskCreationOptions.RunContinuationsAsynchronously)
    internal let DisposeEntered TaskCompletionSource[bool] = TaskCompletionSource[bool](TaskCreationOptions.RunContinuationsAsynchronously)
    internal let Disposed TaskCompletionSource[bool] = TaskCompletionSource[bool](TaskCreationOptions.RunContinuationsAsynchronously)
    private let blockRead bool
    private let eof Task?
    private let waitForReadOnDispose bool
    private let disposeGate Task?
    private let readExitGate Task?

    internal init(blockRead bool, eof Task? = nil, waitForReadOnDispose bool = false,
                  disposeGate Task? = nil, readExitGate Task? = nil) : base([]uint8{42}) {
        this.blockRead = blockRead
        this.eof = eof
        this.waitForReadOnDispose = waitForReadOnDispose
        this.disposeGate = disposeGate
        this.readExitGate = readExitGate
    }

    public override async func ReadAsync(buffer []uint8, offset int32, count int32, token CancellationToken) Task[int32] {
        if !blockRead {
            let _ = ReadEntered.TrySetResult(true)
            if Position == Length && eof != nil { await eof.WaitAsync(token) }
            return await base.ReadAsync(buffer, offset, count, token)
        }
        try {
            let waiting = Task.Delay(Timeout.Infinite, token)
            let _ = ReadEntered.TrySetResult(true)
            await waiting
            return 0
        } finally {
            if let gate = readExitGate { await gate }
            let _ = ReadEnded.TrySetResult(true)
        }
    }

    protected override func Dispose(disposing bool) {
        if disposing {
            Disposals += 1
            let _ = DisposeEntered.TrySetResult(true)
            if waitForReadOnDispose { let _ = ReadEnded.Task.WaitAsync(TimeSpan.FromSeconds(30)).GetAwaiter().GetResult() }
            if let gate = disposeGate { gate.WaitAsync(TimeSpan.FromSeconds(30)).GetAwaiter().GetResult() }
        }
        base.Dispose(disposing)
        if disposing { let _ = Disposed.TrySetResult(true) }
    }
}

internal class ExpiringStderrClock : TimeProvider {
    private let clock ManualTimeProvider = ManualTimeProvider()

    public override func CreateTimer(callback TimerCallback, state object?, dueTime TimeSpan, period TimeSpan) ITimer {
        let timer = clock.CreateTimer(callback, state, dueTime, period)
        // Make FinishAtExitAsync observe expiry before its first await.
        clock.Advance(dueTime)
        return timer
    }
}

internal class PumpWarningLog : ILogger {
    private let release Task?
    internal let Entered TaskCompletionSource[bool] = TaskCompletionSource[bool](TaskCreationOptions.RunContinuationsAsynchronously)
    internal let Logged TaskCompletionSource[bool] = TaskCompletionSource[bool](TaskCreationOptions.RunContinuationsAsynchronously)
    internal var Warnings int32
    internal init(release Task? = nil) { this.release = release }
    public func BeginScope[TState](state TState) IDisposable? -> nil
    public func IsEnabled(level LogLevel) bool -> level == LogLevel.Warning
    public func Log[TState](level LogLevel, id EventId, state TState, error Exception?, formatter Func[TState, Exception?, string]) {
        if level != LogLevel.Warning { return }
        let _ = Entered.TrySetResult(true)
        if let gate = release { gate.GetAwaiter().GetResult() }
        Warnings += 1
        let _ = Logged.TrySetResult(true)
    }
}
