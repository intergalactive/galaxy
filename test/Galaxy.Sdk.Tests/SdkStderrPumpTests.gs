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
        let input = PumpStream(false, eof.Task)
        var actual uint8 = 0
        let pump = SdkStderrPump(input, (chunk, _) -> {
            actual = chunk.Span[0]
            return ValueTask.CompletedTask
        }, clock, logger)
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
        let echoEnded = TaskCompletionSource[bool](TaskCreationOptions.RunContinuationsAsynchronously)
        let pump = SdkStderrPump(input, (_, token) -> ValueTask(WaitForCancellationAsync(token, echoEnded)), clock, logger)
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

    private async func WaitForCancellationAsync(token CancellationToken, ended TaskCompletionSource[bool]) Task {
        try { await Task.Delay(Timeout.Infinite, token) }
        finally { let _ = ended.TrySetResult(true) }
    }
}

internal class PumpStream : MemoryStream {
    internal var Disposals int32
    internal let ReadEnded TaskCompletionSource[bool] = TaskCompletionSource[bool](TaskCreationOptions.RunContinuationsAsynchronously)
    private let blockRead bool
    private let eof Task?

    internal init(blockRead bool, eof Task? = nil) : base([]uint8{42}) {
        this.blockRead = blockRead
        this.eof = eof
    }

    public override async func ReadAsync(buffer []uint8, offset int32, count int32, token CancellationToken) Task[int32] {
        if !blockRead {
            if Position == Length && eof != nil { await eof.WaitAsync(token) }
            return await base.ReadAsync(buffer, offset, count, token)
        }
        try {
            await Task.Delay(Timeout.Infinite, token)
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
