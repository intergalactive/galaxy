package Galaxy.Sdk.Tests

import Galaxy.Base.Time
import Galaxy.Sdk
import Microsoft.Extensions.Logging
import System
import System.IO
import System.Threading
import System.Threading.Tasks
import Xunit

public class SdkStderrPumpTests {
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
    public async func DeadlineInterruptsReadOrEchoAndJoinsThePump(blockRead bool) Task {
        let clock = ManualTimeProvider()
        let logger = PumpWarningLog()
        let input = PumpStream(blockRead)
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
        clock.Advance(TimeSpan.FromMilliseconds(1))
        await finish.WaitAsync(TimeSpan.FromSeconds(15))
        Assert.True(blockRead ? input.ReadEnded.Task.IsCompletedSuccessfully : echoEnded.Task.IsCompletedSuccessfully)
        await logger.Logged.Task.WaitAsync(TimeSpan.FromSeconds(15))
        Assert.Equal(1, logger.Warnings)
        Assert.Equal(1, input.Disposals)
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
            Assert.True(input.ReadEnded.Task.IsCompletedSuccessfully)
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
            Assert.Equal(1, input.Disposals)
        } finally { release.Set() }
    }

    @Fact
    public async func BlockedCancellationRegistrationDoesNotDelayDisposalOrShutdown() Task {
        let clock = ManualTimeProvider()
        let echoEntered = TaskCompletionSource[bool](TaskCreationOptions.RunContinuationsAsynchronously)
        let callbackEntered = TaskCompletionSource[bool](TaskCreationOptions.RunContinuationsAsynchronously)
        let releaseCallback = TaskCompletionSource[bool](TaskCreationOptions.RunContinuationsAsynchronously)
        let callbackCheckedSource = TaskCompletionSource[bool](TaskCreationOptions.RunContinuationsAsynchronously)
        let input = PumpStream(false)
        let pump = SdkStderrPump(input, (_, token) -> {
            let _ = token.Register(() -> {
                let _ = callbackEntered.TrySetResult(true)
                try {
                    let _ = releaseCallback.Task.GetAwaiter().GetResult()
                    let _ = callbackCheckedSource.TrySetResult(token.WaitHandle.WaitOne(0))
                } catch (error Exception) { let _ = callbackCheckedSource.TrySetException(error) }
            })
            // This later registration interrupts the echo before the held callback runs.
            let interrupted = Task.Delay(Timeout.Infinite, token)
            let _ = echoEntered.TrySetResult(true)
            return ValueTask(interrupted)
        }, clock)
        await echoEntered.Task.WaitAsync(TimeSpan.FromSeconds(15))
        let finish = pump.FinishAtExitAsync()
        let advancing = Task.Run(() -> clock.Advance(TimeSpan.FromSeconds(5)))
        try {
            await callbackEntered.Task.WaitAsync(TimeSpan.FromSeconds(15))
            await advancing.WaitAsync(TimeSpan.FromSeconds(15))
            await finish.WaitAsync(TimeSpan.FromSeconds(15))
            Assert.Equal(1, input.Disposals)
            Assert.False(callbackCheckedSource.Task.IsCompleted)
        } finally {
            let _ = releaseCallback.TrySetResult(true)
            await advancing.WaitAsync(TimeSpan.FromSeconds(15))
        }
        Assert.True(await callbackCheckedSource.Task.WaitAsync(TimeSpan.FromSeconds(15)))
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
    private let blockRead bool
    private let eof Task?

    internal init(blockRead bool, eof Task? = nil) : base([]uint8{42}) {
        this.blockRead = blockRead
        this.eof = eof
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
        } finally { let _ = ReadEnded.TrySetResult(true) }
    }

    protected override func Dispose(disposing bool) {
        if disposing { Disposals += 1 }
        base.Dispose(disposing)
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
