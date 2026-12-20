package Galaxy.Sdk

import Galaxy.Base.Protocol
import Microsoft.Extensions.Logging
import System
import System.IO
import System.IO.Pipelines
import System.Runtime.ExceptionServices
import System.Text
import System.Text.Json
import System.Threading
import System.Threading.Tasks

internal class SdkClientConnection {
    private let child ISdkStdioChild
    private let clock TimeProvider
    private let stop CancellationTokenSource = CancellationTokenSource()
    private let stderr SdkStderrPump
    private let stderrTail []uint8 = [8192]uint8
    private var stderrLength int32
    private let drain Lazy[Task]
    private let cleanup Lazy[Task]
    private let engine Task
    internal prop Rpc SdkRpcRequests { get; }
    internal let Exit Task[int32]
    internal prop StartupInterrupted bool -> Exit.IsCompleted || Rpc.Termination.IsCompleted

    internal init(child ISdkStdioChild, framing RuntimeFraming, clock TimeProvider, logger ILogger?,
                  dispatch Func[string, JsonElement?, CancellationToken, Task[JsonElement]?],
                  notify Action[string, JsonElement?]) {
        this.child = child
        this.clock = clock
        let input = PipeReader.Create(child.Output, StreamPipeReaderOptions(leaveOpen: true))
        let output = PipeWriter.Create(child.Input, StreamPipeWriterOptions(leaveOpen: true))
        Rpc = SdkRpcRequests(SdkJsonTransport(input, output,
            framing == RuntimeFraming.Ndjson ? FramingKind.Ndjson : FramingKind.ContentLength),
            dispatch, logger: logger, notify: notify)
        Exit = child.WatchExit()
        stderr = SdkStderrPump(child.Error, CaptureStderr, clock, logger)
        drain = Lazy[Task](stderr.FinishAtExitAsync)
        cleanup = Lazy[Task](StopCoreAsync)
        engine = RunEngineAsync(input, output)
    }

    internal async func StartupCallAsync(method string, parameters JsonElement?, token CancellationToken) Task[JsonElement] {
        token.ThrowIfCancellationRequested()
        let call = Rpc.CallAsync(method, parameters, CancellationToken.None)
        Observe(call)
        await WaitForStartupSignalAsync(call, token).ConfigureAwait(false)
        await CheckStartupAsync(token).ConfigureAwait(false)
        return await call.ConfigureAwait(false)
    }

    private func WaitForStartupSignalAsync(call Task, token CancellationToken) Task {
        let cancelled = TaskCompletionSource[bool](TaskCreationOptions.RunContinuationsAsynchronously)
        let registration = token.Register(() -> { let _ = cancelled.TrySetResult(true) })
        return AwaitSignalAsync(Task.WhenAny(call, Exit, Rpc.Termination, cancelled.Task), registration)
    }

    private async func AwaitSignalAsync(signal Task, registration CancellationTokenRegistration) Task {
        using let owned = registration
        await signal.ConfigureAwait(false)
    }

    internal async func CheckStartupAsync(token CancellationToken) Task {
        token.ThrowIfCancellationRequested()
        // The child's stdio EOF and native process exit are independent signals.
        // Briefly arbitrate a transport failure so a launch refusal can report stderr.
        if Rpc.Termination.IsCompleted && !Exit.IsCompleted {
            await ArbitrateExitAsync(token).ConfigureAwait(false)
        }
        if Exit.IsCompleted {
            let code = await Exit.ConfigureAwait(false)
            let _ = await CaptureFailureAsync(drain.Value).ConfigureAwait(false)
            let message = SdkErrorMessages.RuntimeExited(code)
            var diagnostics string
            lock stderrTail { diagnostics = Encoding.UTF8.GetString(stderrTail, 0, stderrLength).TrimEnd('\r', '\n') }
            throw GalaxyStartupException(diagnostics.Length == 0 ? message : message + "\n" + diagnostics)
        }
        if Rpc.Termination.IsCompleted { throw SdkErrorMessages.StartupClosed() }
    }

    internal func StopAsync() Task -> cleanup.Value

    private async func ArbitrateExitAsync(token CancellationToken) Task {
        let failure = await CaptureFailureAsync(Exit.WaitAsync(TimeSpan.FromMilliseconds(SdkTimeouts.StartupExitObservationMilliseconds),
            clock, token)).ConfigureAwait(false)
        if failure != nil && !(failure.SourceException is TimeoutException) { failure.Throw() }
    }

    private async func KillAndWaitAsync() Task {
        stop.Cancel()
        if !Exit.IsCompleted { child.Kill() }
        let _ = await Exit.WaitAsync(TimeSpan.FromMilliseconds(SdkTimeouts.KilledProcessExitMilliseconds),
            clock).ConfigureAwait(false)
    }

    private async func StopCoreAsync() Task {
        var failure = await CaptureFailureAsync(KillAndWaitAsync()).ConfigureAwait(false)
        let drainFailure = await CaptureFailureAsync(drain.Value).ConfigureAwait(false)
        failure ??= drainFailure
        try { child.Dispose() }
        catch (error Exception) { failure ??= ExceptionDispatchInfo.Capture(error) }
        finally {
            stop.Dispose()
            Observe(Exit)
        }
        if failure == nil { await engine.ConfigureAwait(false) }
        else { Observe(engine) }
        failure?.Throw()
    }

    private async func RunEngineAsync(input PipeReader, output PipeWriter) Task {
        // The RPC engine publishes termination before completing its loops.
        let _ = await CaptureFailureAsync(Rpc.RunAsync(stop.Token)).ConfigureAwait(false)
        let readFailure = await CaptureFailureAsync(input.CompleteAsync().AsTask()).ConfigureAwait(false)
        let writeFailure = await CaptureFailureAsync(output.CompleteAsync().AsTask()).ConfigureAwait(false)
        (readFailure ?? writeFailure)?.Throw()
    }

    private func CaptureStderr(chunk ReadOnlyMemory[uint8], _ CancellationToken) ValueTask {
        lock stderrTail {
            let count = Math.Min(chunk.Length, stderrTail.Length)
            let keep = Math.Min(stderrLength, stderrTail.Length - count)
            Array.Copy(stderrTail, stderrLength - keep, stderrTail, 0, keep)
            chunk.Slice(chunk.Length - count).CopyTo(Memory[uint8](stderrTail, keep, count))
            stderrLength = keep + count
        }
        return default(ValueTask)
    }

    shared {
        internal async func CaptureFailureAsync(task Task) Task[ExceptionDispatchInfo?] {
            try { await task.ConfigureAwait(false) }
            catch (error Exception) { return ExceptionDispatchInfo.Capture(error) }
            return nil
        }

        private func Observe(task Task) {
            if task.IsCompleted { let _ = task.Exception }
            else { task.ConfigureAwait(false).GetAwaiter().UnsafeOnCompleted(() -> { let _ = task.Exception }) }
        }
    }
}
