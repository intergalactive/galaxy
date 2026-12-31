package Galaxy.Sdk

import Galaxy.Base.Protocol
import Microsoft.Extensions.Logging
import System
import System.Collections.Generic
import System.IO
import System.IO.Pipelines
import System.Net.Sockets
import System.Runtime.ExceptionServices
import System.Text.Json
import System.Threading
import System.Threading.Tasks

internal class SdkClientConnection {
    internal let Models SdkModelsList = SdkModelsList()
    private let child ISdkStdioChild?
    private let connectionToken string?
    private let clock TimeProvider
    private let exitSignal SdkChildExitSignal?
    private let stop CancellationTokenSource = CancellationTokenSource()
    private let diagnostics SdkStderrDiagnostics
    private let stderr SdkStderrPump?
    private var tcpOutput SdkTcpReadiness?
    private var stdioOutput SdkStartupOutput?
    private let drain Lazy[Task]
    private let cleanup Lazy[Task]
    private var engine Task = Task.CompletedTask
    private var socket Socket?
    private var rpc SdkRpcRequests?
    private let stopGate object = Object()
    private var stopAttempt SdkConnectionStop?
    private var rpcStopped bool
    private var startupProbeFailure Exception?
    internal prop Rpc SdkRpcRequests -> rpc!!
    internal prop RpcClosed bool -> rpc?.Termination.IsCompleted != false
    internal let Exit Task[SdkObservedExit]
    internal prop StderrBytesAtEof int64? -> stderr?.BytesAtEof
    // Use the claimed close, not Termination: a write loss publishes Termination only after the
    // lifecycle recorder, which waits for a readiness fence that holds the lifecycle lock.
    internal prop StartupInterrupted bool -> ProbeStartupExit() != nil || startupProbeFailure != nil || Exit.IsCompleted || Rpc.ClosedError != nil
    internal prop HasLiveChild bool -> child != nil && !HasExited
    internal prop HasExited bool {
        get {
            if Exit.Status == TaskStatus.RanToCompletion { return true }
            try { return child?.ProbeExit() != nil }
            catch (Exception) { return false }
        }
    }

    internal init(child ISdkStdioChild?, kind RuntimeConnectionKind, clock TimeProvider, logger ILogger?,
                  echo Func[ReadOnlyMemory[uint8], CancellationToken, ValueTask]?, connectionToken string? = nil) {
        this.child = child
        this.clock = clock
        this.connectionToken = connectionToken
        diagnostics = SdkStderrDiagnostics(echo, tailOnly: child == nil, connectionToken: connectionToken)
        if child != nil {
            let pump = SdkStderrPump(child.TakeError(), diagnostics.EchoAsync, clock, logger, diagnostics.Capture,
                diagnostics.CompleteCapture, diagnostics.EchoDroppedAsync, diagnostics.CompleteEchoAsync)
            stderr = pump
            drain = Lazy[Task](pump.FinishAtExitAsync)
            exitSignal = SdkChildExitSignal(clock)
            Exit = child.WatchExit(exitSignal)
            Exit.ConfigureAwait(false).GetAwaiter().UnsafeOnCompleted(() -> {
                if Exit.Status == TaskStatus.RanToCompletion {
                    Interlocked.CompareExchange(ref rpc, nil, nil)?.SuppressWrites()
                    if kind == RuntimeConnectionKind.Tcp { Observe(drain.Value) }
                }
            })
        } else {
            drain = Lazy[Task](() -> Task.CompletedTask)
            Exit = neverExited
        }
        cleanup = Lazy[Task](DisposeConnectionAsync)
    }

    internal init(child ISdkStdioChild, clock TimeProvider) {
        this.child = child
        this.clock = clock
        diagnostics = SdkStderrDiagnostics(nil, tailOnly: true)
        Exit = child.WatchExit()
        Observe(Exit)
        // Failed launch rollback already closed the pipes; only the child remains owned.
        drain = Lazy[Task](() -> Task.FromResult(true))
        cleanup = drain
        rpcStopped = true
        stop.Dispose()
    }

    internal func AttachRpc(framing RuntimeFraming, logger ILogger?,
                            resolveCallback Func[string, JsonElement?, Func[CancellationToken, Task[JsonElement]]?],
                            notify Action[string, JsonElement?], recordWriteLoss Action[Exception],
                            initialization SdkSessionInitialization? = nil) {
        let network = socket == nil ? nil : NetworkStream(socket, ownsSocket: false)
        if network == nil { stdioOutput = SdkStartupOutput(child!!.Output, connectionToken) }
        let source Stream = network == nil ? stdioOutput!! : network
        let input = PipeReader.Create(source, StreamPipeReaderOptions(leaveOpen: network == nil))
        let output = PipeWriter.Create(network ?? child!!.Input, StreamPipeWriterOptions(leaveOpen: true))
        let requests = SdkRpcRequests(SdkJsonTransport(input, output,
            framing == RuntimeFraming.Ndjson ? FramingKind.Ndjson : FramingKind.ContentLength),
            resolveCallback, logger: logger, notify: notify, childExited: () -> HasExited, clock: clock,
            describeWriteLoss: DescribeWriteLoss, recordWriteLoss: recordWriteLoss, initialization: initialization,
            connectionExit: Exit)
        let _ = Interlocked.Exchange(ref rpc, requests)
        if Exit.Status == TaskStatus.RanToCompletion { requests.SuppressWrites() }
        engine = RunEngineAsync(input, output)
    }

    internal async func OpenTcpAsync(address RuntimeAddress?, bindHost string?, connect Func[Socket, string, int32, Task],
                                    token CancellationToken) Task {
        var target = address
        if target == nil {
            let port = await WaitForReadinessAsync(token).ConfigureAwait(false)
            target = RuntimeAddress.OwnedTcp(port, bindHost)
        }
        await OpenSocketAsync(target, connect, token).ConfigureAwait(false)
    }

    private async func OpenSocketAsync(target RuntimeAddress, connect Func[Socket, string, int32, Task],
                                      token CancellationToken) Task {
        token.ThrowIfCancellationRequested()
        let connection = Socket(SocketType.Stream, ProtocolType.Tcp)
        socket = connection
        let race = SdkTcpStartupRace(clock, SdkTimeouts.TransportConnectMilliseconds, token, exitSignal)
        let connecting = ConnectAsync(connect, connection, target, race)
        Observe(connecting)
        let result = await race.WaitAsync().ConfigureAwait(false)
        if result.Signal == SdkTcpStartupSignal.Deadline { throw SdkErrorMessages.ConnectTimedOut() }
        await CheckTcpStartupSignalAsync(result.Signal, token).ConfigureAwait(false)
        if let error = result.Failure?.SourceException as SocketException {
            throw SdkErrorMessages.CannotConnect(error)
        }
        result.Failure?.Throw()
    }

    private async func ConnectAsync(connect Func[Socket, string, int32, Task],
                                   connection Socket, address RuntimeAddress, race SdkTcpStartupRace) Task {
        let failure = await CaptureFailureAsync(InvokeDial(connect, connection, address)).ConfigureAwait(false)
        race.Connected(failure)
    }

    private func InvokeDial(connect Func[Socket, string, int32, Task], connection Socket, address RuntimeAddress) Task {
        try { return connect.Invoke(connection, address.Host, address.Port) }
        catch (error Exception) { return Task.FromException(error) }
    }

    private async func WaitForReadinessAsync(token CancellationToken) Task[int32] {
        let race = SdkTcpStartupRace(clock, SdkTimeouts.ReadinessLineMilliseconds, token, exitSignal)
        tcpOutput = SdkTcpReadiness(child!!.Output, connectionToken, race.Ready)
        let result = await race.WaitAsync().ConfigureAwait(false)
        if result.Signal == SdkTcpStartupSignal.Deadline {
            throw StartupTimedOut()
        }
        await CheckTcpStartupSignalAsync(result.Signal, token).ConfigureAwait(false)
        return result.Port
    }

    private async func CheckTcpStartupSignalAsync(signal SdkTcpStartupSignal, token CancellationToken) Task {
        if signal == SdkTcpStartupSignal.Cancelled { throw OperationCanceledException(token) }
        if signal != SdkTcpStartupSignal.Exited { return }
        let failure = await CaptureFailureAsync(Exit).ConfigureAwait(false)
        if failure != nil { throw SdkErrorMessages.CannotStart(failure.SourceException) }
        await ThrowRuntimeExitAsync(await Exit.ConfigureAwait(false)).ConfigureAwait(false)
    }

    internal async func StartupCallAsync(method string, parameters JsonElement?, token CancellationToken,
                                         handshake bool = false) Task[JsonElement] {
        token.ThrowIfCancellationRequested()
        let deadline = handshake ? SdkConnectDeadline(clock, exitSignal) : nil
        let call = Rpc.CallAsync(method, parameters, CancellationToken.None, handshake: deadline)
        Observe(call)
        await WaitForStartupSignalAsync(call, token, handshake).ConfigureAwait(false)
        if call.Exception?.InnerException is SdkHandshakeTimeoutException { throw StartupTimedOut() }
        await CheckStartupAsync(token, deadline).ConfigureAwait(false)
        return await call.ConfigureAwait(false)
    }

    private func StartupTimedOut() GalaxyStartupException ->
        SdkErrorMessages.StartupTimedOut(tcpOutput?.ReadTail() ?? stdioOutput?.ReadTail() ?? "", diagnostics.Read(tailOnly: true))

    private func WaitForStartupSignalAsync(call Task, token CancellationToken, handshake bool) Task {
        let cancelled = TaskCompletionSource[bool](TaskCreationOptions.RunContinuationsAsynchronously)
        let registration = token.Register(() -> { let _ = cancelled.TrySetResult(true) })
        // A transport close settles the handshake too; let the request engine classify its deadline.
        let signal = handshake ? Task.WhenAny(call, Exit, cancelled.Task) : Task.WhenAny(call, Exit, Rpc.Termination, cancelled.Task)
        return AwaitSignalAsync(signal, registration)
    }

    private async func AwaitSignalAsync(signal Task, registration CancellationTokenRegistration) Task {
        using let owned = registration
        await signal.ConfigureAwait(false)
    }

    internal async func CheckStartupAsync(token CancellationToken, deadline SdkConnectDeadline? = nil) Task {
        token.ThrowIfCancellationRequested()
        await CheckChildStartupAsync(Rpc.ClosedError != nil, token, deadline).ConfigureAwait(false)
        if Rpc.ClosedError != nil { throw SdkErrorMessages.StartupClosed() }
    }

    private func ProbeStartupExit() SdkObservedExit? {
        try { return child?.ProbeExit() }
        catch (error Exception) {
            // The readiness fence only reports interruption; keep the cause for the async startup check.
            startupProbeFailure = error
            return nil
        }
    }

    private async func CheckChildStartupAsync(closed bool, token CancellationToken, deadline SdkConnectDeadline?) Task {
        if child == nil { return }
        // The child's stdio EOF and native process exit are independent signals.
        // Briefly arbitrate a transport failure so a launch refusal can report stderr.
        var exited = ProbeStartupExit()
        if exited == nil && startupProbeFailure == nil && closed && !Exit.IsCompleted {
            await ArbitrateExitAsync(token).ConfigureAwait(false)
            exited = ProbeStartupExit()
        }
        if exited == nil && startupProbeFailure == nil && (closed || Exit.IsCompleted) { exited = ProbeStartupExit() }
        var cause = startupProbeFailure
        if Exit.Status == TaskStatus.RanToCompletion {
            exited ??= await Exit.ConfigureAwait(false)
        } else if exited == nil && Exit.IsFaulted {
            let failure = await CaptureFailureAsync(Exit).ConfigureAwait(false)
            cause = failure?.SourceException
        }
        token.ThrowIfCancellationRequested()
        if (exited != nil || cause != nil) && deadline?.MissedCutoff() == true { throw StartupTimedOut() }
        if exited != nil { await ThrowRuntimeExitAsync(exited).ConfigureAwait(false) }
        if cause != nil { throw SdkErrorMessages.CannotStart(cause) }
    }

    private async func ThrowRuntimeExitAsync(exit SdkObservedExit) Task {
        let _ = await CaptureFailureAsync(drain.Value).ConfigureAwait(false)
        let message = SdkErrorMessages.RuntimeExited(exit.Code)
        let captured = diagnostics.Read()
        throw GalaxyStartupException(captured.Length == 0 ? message : message + "\n" + captured, exit.Cause)
    }

    internal func ActiveStop() SdkConnectionStop? {
        lock stopGate {
            let current = stopAttempt
            return current != nil && !current.Completion.IsCompleted ? current : nil
        }
    }

    internal func ClaimStop(graceful bool = false, escalation SdkStopEscalation? = nil) SdkConnectionStop {
        lock stopGate {
            let current = stopAttempt
            if current != nil && !current.Completion.IsCompleted { return current }
            let next = SdkConnectionStop(() -> StopAttemptAsync(graceful, escalation))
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

    internal func CompleteStartup() {
        diagnostics.KeepTailOnly()
        stdioOutput?.StopCapture()
        tcpOutput?.StopCapture()
    }

    internal func DescribeLoss(cause Exception?) Exception {
        if cause is SdkTransportWriteException { return cause }
        let captured = diagnostics.Read()
        let message = cause?.Message ?? "The runtime connection closed."
        if captured.Length == 0 && cause != nil { return cause }
        return GalaxyProtocolException(captured.Length == 0 ? message : message + "\n" + captured, cause)
    }

    private func DescribeWriteLoss(cause Exception) Exception {
        let captured = diagnostics.Read()
        let message = (socket == nil ? "Writing to runtime stdin failed: " : "Writing to the runtime socket failed: ") + cause.Message
        return SdkTransportWriteException(captured.Length == 0 ? message : message + "\n" + captured, cause)
    }

    private async func ArbitrateExitAsync(token CancellationToken) Task {
        let _ = await CaptureFailureAsync(Exit.WaitAsync(TimeSpan.FromMilliseconds(SdkTimeouts.StartupExitObservationMilliseconds),
            clock, token)).ConfigureAwait(false)
        token.ThrowIfCancellationRequested()
    }

    private func CloseRpc() {
        if !rpcStopped {
            rpcStopped = true
            rpc?.SuppressWrites()
            stop.Cancel()
        }
    }

    internal func HardTerminateChildAsync(errors List[Exception]) Task -> KillAndWaitAsync(true, errors)

    private async func KillAndWaitAsync(force bool, errors List[Exception], escalation CancellationToken = default(CancellationToken)) Task {
        if !HasLiveChild { return }
        try { child!!.Kill(force) }
        catch (error Exception) { errors.Add(error) }
        let failure = await WaitForExitAsync(SdkTimeouts.KilledProcessExitMilliseconds, escalation).ConfigureAwait(false)
        if failure is TimeoutException {
            errors.Add(TimeoutException("The runtime did not exit after termination was requested.", failure))
        } else if failure != nil { errors.Add(failure) }
    }

    private async func WaitForExitAsync(milliseconds int32, escalation CancellationToken) Task[Exception?] {
        let failure = await CaptureFailureAsync(Exit.WaitAsync(TimeSpan.FromMilliseconds(milliseconds), clock, escalation)).ConfigureAwait(false)
        let error = failure?.SourceException
        return error == nil || IsStopEscalation(error, escalation) || HasExited ? nil : error
    }

    private async func StopAttemptAsync(graceful bool, escalation SdkStopEscalation?) Task[IReadOnlyList[Exception]] {
        let errors = List[Exception]()
        let closeTransport = !rpcStopped
        if closeTransport {
            if graceful && escalation?.Requested != true { await CloseGracefullyAsync(errors, escalation).ConfigureAwait(false) }
            else {
                TryCloseRpc(errors)
                socket?.Dispose()
            }
        }
        let force = !graceful || escalation?.TryClaim() == true
        await KillAndWaitAsync(force, errors, force ? CancellationToken.None : escalation?.Token ?? CancellationToken.None).ConfigureAwait(false)
        await FinishStopAsync(closeTransport ? cleanup.Value : Task.CompletedTask, force, errors, escalation).ConfigureAwait(false)
        return errors.AsReadOnly()
    }

    private async func FinishStopAsync(transportCleanup Task, force bool, errors List[Exception], escalation SdkStopEscalation?) Task {
        // A surviving child must still be force-stoppable while the stderr drain is active.
        if !force && HasLiveChild && escalation?.Requested != true {
            let _ = await CaptureFailureAsync(transportCleanup.WaitAsync(
                Timeout.InfiniteTimeSpan, clock, escalation?.Token ?? CancellationToken.None)).ConfigureAwait(false)
        }
        if !force && escalation?.TryClaim() == true { await KillAndWaitAsync(true, errors).ConfigureAwait(false) }
        AddFailure(errors, await CaptureFailureAsync(transportCleanup).ConfigureAwait(false))
    }

    private async func CloseGracefullyAsync(errors List[Exception], escalation SdkStopEscalation?) Task {
        let signal = escalation?.Token ?? CancellationToken.None
        if escalation?.Requested != true && HasLiveChild && rpc?.Termination.IsCompleted == false {
            let failure = await WaitForShutdownAsync(escalation).ConfigureAwait(false)
            let error = failure?.SourceException
            if !IsStopEscalation(error, signal) && (socket == nil || !SdkTcpSocket.IsPeerReset(error)) {
                AddFailure(errors, failure)
            }
        }
        TryCloseRpc(errors)
        if escalation?.Requested == true {
            socket?.Dispose()
            return
        }
        try { if socket == nil { child?.Input.Dispose() } }
        catch (error Exception) { errors.Add(error) }
        if let connection = socket {
            if !HasExited {
                AddFailure(errors, await CaptureFailureAsync(
                    SdkTcpSocket.CloseAsync(connection, engine, Exit, clock, signal)).ConfigureAwait(false))
            } else { connection.Dispose() }
        }
        if escalation?.Requested != true && HasLiveChild {
            let failure = await WaitForExitAsync(SdkTimeouts.ProcessExitMilliseconds, signal).ConfigureAwait(false)
            if failure != nil && !(failure is TimeoutException) { errors.Add(failure) }
        }
    }

    private func WaitForShutdownAsync(escalation SdkStopEscalation?) Task[ExceptionDispatchInfo?] {
        let call = Rpc.CallAsync("runtime.shutdown", nil, CancellationToken.None, SdkTimeouts.RuntimeShutdownMilliseconds,
            escalation: escalation)
        Observe(call)
        // Drop the request before admission or stop waiting for its reply; never send a cancellation frame.
        return CaptureFailureAsync(call.WaitAsync(Timeout.InfiniteTimeSpan, clock, escalation?.Token ?? CancellationToken.None))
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
        try { child?.Dispose() }
        catch (error Exception) { failure ??= ExceptionDispatchInfo.Capture(error) }
        finally {
            stop.Dispose()
            Observe(Exit)
        }
        Observe(engine)
        // A claimed write loss publishes termination only after recording the error.
        if rpc?.ClosedError is SdkTransportWriteException { let _ = await Rpc.Termination.ConfigureAwait(false) }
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
        private let neverExited Task[SdkObservedExit] = TaskCompletionSource[SdkObservedExit]().Task

        internal func IsStopEscalation(error Exception?, token CancellationToken) bool {
            return token.CanBeCanceled && error is OperationCanceledException cancelled && cancelled.CancellationToken == token
        }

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

internal class SdkTransportWriteException : GalaxyError {
    internal init(message string, cause Exception) : base(message, cause) { }
}
