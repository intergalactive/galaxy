package Galaxy.Sdk

import Galaxy.Base.Protocol
import Microsoft.Extensions.Logging
import System
import System.Collections.Generic
import System.IO.Pipelines
import System.Runtime.ExceptionServices
import System.Text.Json
import System.Threading
import System.Threading.Tasks

internal class SdkClientConnection {
    private let child ISdkStdioChild
    private let clock TimeProvider
    private let stop CancellationTokenSource = CancellationTokenSource()
    private let stderr SdkStderrPump
    private let diagnostics SdkStderrDiagnostics
    private let drain Lazy[Task]
    private let cleanup Lazy[Task]
    private let engine Task
    private let stopGate object = Object()
    private var stopAttempt SdkConnectionStop?
    private var rpcStopped bool
    internal prop Rpc SdkRpcRequests { get; }
    internal let Exit Task[int32]
    internal prop StartupInterrupted bool -> child.TryGetExitCode() != nil || Exit.IsCompleted || Rpc.ClosedError != nil
    internal prop HasExited bool {
        get {
            try { return child.TryGetExitCode() != nil }
            catch (Exception) { return false }
        }
    }

    internal init(child ISdkStdioChild, framing RuntimeFraming, clock TimeProvider, logger ILogger?,
                  dispatch Func[string, JsonElement?, CancellationToken, Task[JsonElement]?],
                  notify Action[string, JsonElement?],
                  echo Func[ReadOnlyMemory[uint8], CancellationToken, ValueTask]?,
                  recordWriteLoss Action[Exception]) {
        this.child = child
        this.clock = clock
        let input = PipeReader.Create(child.Output, StreamPipeReaderOptions(leaveOpen: true))
        let output = PipeWriter.Create(child.Input, StreamPipeWriterOptions(leaveOpen: true))
        diagnostics = SdkStderrDiagnostics(echo)
        Rpc = SdkRpcRequests(SdkJsonTransport(input, output,
            framing == RuntimeFraming.Ndjson ? FramingKind.Ndjson : FramingKind.ContentLength),
            dispatch, logger: logger, notify: notify, childExited: () -> HasExited, clock: clock,
            describeWriteLoss: DescribeWriteLoss, recordWriteLoss: recordWriteLoss)
        stderr = SdkStderrPump(child.TakeError(), diagnostics.EchoAsync, clock, logger, diagnostics.Capture)
        drain = Lazy[Task](stderr.FinishAtExitAsync)
        cleanup = Lazy[Task](DisposeConnectionAsync)
        Exit = child.WatchExit()
        Exit.ConfigureAwait(false).GetAwaiter().UnsafeOnCompleted(() -> {
            if Exit.Status == TaskStatus.RanToCompletion { Rpc.SuppressWrites() }
        })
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
        var exited = child.TryGetExitCode()
        if exited == nil && Rpc.ClosedError != nil && !Exit.IsCompleted {
            await ArbitrateExitAsync(token).ConfigureAwait(false)
            exited = child.TryGetExitCode()
        }
        let closed = Rpc.ClosedError != nil
        if exited == nil && (closed || Exit.IsCompleted) { exited = child.TryGetExitCode() }
        if let code = exited {
            let _ = await CaptureFailureAsync(drain.Value).ConfigureAwait(false)
            let message = SdkErrorMessages.RuntimeExited(code)
            let captured = diagnostics.Read()
            throw GalaxyStartupException(captured.Length == 0 ? message : message + "\n" + captured)
        }
        if closed { throw SdkErrorMessages.StartupClosed() }
        if Exit.IsFaulted { let _ = await Exit.ConfigureAwait(false) }
    }

    internal func ActiveStop() SdkConnectionStop? {
        lock stopGate {
            let current = stopAttempt
            return current != nil && !current.Completion.IsCompleted ? current : nil
        }
    }

    internal func ClaimStop(graceful bool = false) SdkConnectionStop {
        lock stopGate {
            let current = stopAttempt
            if current != nil && !current.Completion.IsCompleted { return current }
            let next = SdkConnectionStop(() -> StopAttemptAsync(graceful))
            stopAttempt = next
            return next
        }
    }

    internal async func DrainOutputAtExitAsync() Task {
        Observe(drain.Value)
        Rpc.SuppressWrites()
        let termination Task = Rpc.Termination
        let _ = await CaptureFailureAsync(termination.WaitAsync(
            TimeSpan.FromMilliseconds(SdkTimeouts.StdoutExitDrainMilliseconds), clock)).ConfigureAwait(false)
    }

    internal class SdkConnectionStop {
        internal let Completion Task[IReadOnlyList[Exception]]

        internal init(stop Func[Task[IReadOnlyList[Exception]]]) { Completion = Task.Run(stop) }
    }

    internal func CompleteStartup() { diagnostics.KeepTailOnly() }

    internal func DescribeLoss(cause Exception?) Exception {
        if cause is SdkStdioTransportException { return cause }
        let captured = diagnostics.Read()
        let message = cause?.Message ?? "The runtime connection closed."
        if captured.Length == 0 && cause != nil { return cause }
        return GalaxyProtocolException(captured.Length == 0 ? message : message + "\n" + captured, cause)
    }

    private func DescribeWriteLoss(cause Exception) Exception {
        let captured = diagnostics.Read()
        let message = "Writing to runtime stdin failed: " + cause.Message
        return SdkStdioTransportException(captured.Length == 0 ? message : message + "\n" + captured, cause)
    }

    private async func ArbitrateExitAsync(token CancellationToken) Task {
        let _ = await CaptureFailureAsync(Exit.WaitAsync(TimeSpan.FromMilliseconds(SdkTimeouts.StartupExitObservationMilliseconds),
            clock, token)).ConfigureAwait(false)
        token.ThrowIfCancellationRequested()
    }

    private func CloseRpc() {
        if !rpcStopped {
            rpcStopped = true
            Rpc.SuppressWrites()
            stop.Cancel()
        }
    }

    private async func KillAndWaitAsync(force bool, errors List[Exception]) Task {
        if HasExited { return }
        try { child.Kill(force) }
        catch (error Exception) { errors.Add(error) }
        let failure = await WaitForExitAsync(SdkTimeouts.KilledProcessExitMilliseconds).ConfigureAwait(false)
        if failure is TimeoutException {
            errors.Add(TimeoutException("The runtime did not exit after termination was requested.", failure))
        } else if failure != nil { errors.Add(failure) }
    }

    private async func WaitForExitAsync(milliseconds int32) Task[Exception?] {
        let failure = await CaptureFailureAsync(Exit.WaitAsync(TimeSpan.FromMilliseconds(milliseconds), clock)).ConfigureAwait(false)
        return failure == nil || HasExited ? nil : failure.SourceException
    }

    private async func StopAttemptAsync(graceful bool) Task[IReadOnlyList[Exception]] {
        let errors = List[Exception]()
        if graceful {
            if !HasExited && !Rpc.Termination.IsCompleted {
                AddFailure(errors, await CaptureFailureAsync(
                    Rpc.CallAsync("runtime.shutdown", nil, CancellationToken.None, SdkTimeouts.RuntimeShutdownMilliseconds))
                    .ConfigureAwait(false))
            }
            TryCloseRpc(errors)
            try { child.Input.Dispose() }
            catch (error Exception) { errors.Add(error) }
            if !HasExited {
                let failure = await WaitForExitAsync(SdkTimeouts.ProcessExitMilliseconds).ConfigureAwait(false)
                if failure != nil && !(failure is TimeoutException) { errors.Add(failure) }
            }
        } else {
            TryCloseRpc(errors)
        }
        await KillAndWaitAsync(!graceful, errors).ConfigureAwait(false)
        AddFailure(errors, await CaptureFailureAsync(cleanup.Value).ConfigureAwait(false))
        // A claimed write loss publishes termination only after recording the error.
        if Rpc.ClosedError is SdkStdioTransportException { let _ = await Rpc.Termination.ConfigureAwait(false) }
        return errors.AsReadOnly()
    }

    private func AddFailure(errors List[Exception], failure ExceptionDispatchInfo?) {
        if let captured = failure { errors.Add(captured.SourceException) }
    }

    private func TryCloseRpc(errors List[Exception]) {
        try { CloseRpc() }
        catch (error Exception) { errors.Add(error) }
    }

    private async func DisposeConnectionAsync() Task {
        var failure = await CaptureFailureAsync(drain.Value).ConfigureAwait(false)
        try { child.Dispose() }
        catch (error Exception) { failure ??= ExceptionDispatchInfo.Capture(error) }
        finally {
            stop.Dispose()
            Observe(Exit)
        }
        Observe(engine)
        failure?.Throw()
    }

    private async func RunEngineAsync(input PipeReader, output PipeWriter) Task {
        // The RPC engine publishes termination before completing its loops.
        let _ = await CaptureFailureAsync(Rpc.RunAsync(stop.Token)).ConfigureAwait(false)
        let readFailure = await CaptureFailureAsync(input.CompleteAsync().AsTask()).ConfigureAwait(false)
        // A graceful or failed close must not flush buffered bytes back into stdin.
        let writeFailure = await CaptureFailureAsync(output.CompleteAsync(OperationCanceledException()).AsTask()).ConfigureAwait(false)
        (readFailure ?? writeFailure)?.Throw()
    }

    shared {
        internal async func CaptureFailureAsync(task Task) Task[ExceptionDispatchInfo?] {
            try { await task.ConfigureAwait(false) }
            catch (error Exception) { return ExceptionDispatchInfo.Capture(error) }
            return nil
        }

        internal func Observe(task Task) {
            if task.IsCompleted { let _ = task.Exception }
            else { task.ConfigureAwait(false).GetAwaiter().UnsafeOnCompleted(() -> { let _ = task.Exception }) }
        }
    }
}

internal class SdkStdioTransportException : GalaxyError {
    internal init(message string, cause Exception) : base(message, cause) { }
}
