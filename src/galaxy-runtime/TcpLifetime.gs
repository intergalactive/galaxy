package Galaxy.Runtime.Host

import Galaxy.Base.Concurrency
import Galaxy.Base.Protocol
import Galaxy.Base.Strings
import Galaxy.Runtime.Core
import System
import System.Collections.Concurrent
import System.Collections.Generic
import System.ComponentModel
import System.Globalization
import System.IO
import System.Net
import System.Net.Sockets
import System.Text
import System.Threading
import System.Threading.Tasks

internal sealed class TcpLifetime {
    private const MaxConnections int32 = 128
    private let workers List[TcpConnection] = List[TcpConnection]()
    private let stopping CancellationTokenSource = CancellationTokenSource()
    private let reply ShutdownReply = ShutdownReply()
    private let runtime StandaloneRuntime
    private let clock TimeProvider
    private let stderr TextWriter?
    private let signals ProcessSignals
    private let shutdown StandaloneShutdown
    private var nextId int64

    internal init(runtime StandaloneRuntime, clock TimeProvider, stderr TextWriter?, signals ProcessSignals) {
        this.runtime = runtime
        this.clock = clock
        this.stderr = stderr
        this.signals = signals
        shutdown = StandaloneShutdown(runtime, clock, reply, signals)
    }

    internal func Run(serverId uint32, plan WrapperLaunch, port int32) WrapperDiagnostic? {
        using let diagnostics = TcpPeerDiagnostics(stderr)
        let failure = Listen(serverId, plan, port, diagnostics)
        stopping.Cancel()
        for worker in workers {
            if WaitForWorker(worker) { worker.Join() }
            else { worker.Disconnect() }
        }
        stopping.Dispose()
        let (_, serverStopped, hostStopped, hostTimedOut) = shutdown.RunAsync(serverId, 0U).Result
        if hostTimedOut { WrapperDiagnostic.ShutdownFailure(serverStopped, false).ReportHostTimeoutAndExit(stderr) }
        if failure != nil && !reply.HasArrived { return failure }
        return if serverStopped && hostStopped { nil } else { WrapperDiagnostic.ShutdownFailure(serverStopped, hostStopped) }
    }

    private func WaitForWorker(worker TcpConnection) bool -> shutdown.WaitAsync(worker.Completion).Result

    internal func ReportFailure(failure WrapperDiagnostic) int32 {
        if !reply.HasArrived {
            // The exit status is decided. A full stderr pipe must not hold the process past the exit budget.
            if !failure.ReportWithin(stderr, clock, ShutdownReply.ExitBudget) { StandalonePlatform.ExitImmediately(1) }
            return 1
        }
        failure.ReportUntil(stderr, clock, reply.Timestamp, ShutdownReply.ExitBudget)
        StandalonePlatform.ExitImmediately(1)
        return 1
    }

    private func Listen(serverId uint32, plan WrapperLaunch, port int32, diagnostics TcpPeerDiagnostics) WrapperDiagnostic? {
        let (socket, bindError) = Bind(plan.Host, port)
        if socket == nil { return bindError }
        using let listener = socket
        var bound IPEndPoint
        try {
            WrapperProbe.TcpCheckpoint("tcp-inspect")
            bound = (listener.LocalEndPoint as IPEndPoint)!!
        } catch (error Exception) {
            return WrapperDiagnostic("S01-014", "error", error.Message)
        }
        try {
            WrapperProbe.TcpCheckpoint("tcp-configure")
            listener.Blocking = false
            listener.Listen(MaxConnections)
            runtime.ObserveTcpShutdownReply(serverId, timestamp -> {
                reply.Mark(timestamp)
                listener.Dispose()
                WrapperProbe.Stage("tcp-listener-closed")
            })
        } catch (error Exception) {
            return WrapperDiagnostic("S01-016", "error", error.Message)
        }
        WrapperProbe.BeforeTcpReadiness(bound.Port)
        try {
            using let stdout = StreamWriter(StandalonePlatform.OpenStdout(), UTF8Encoding(false, true))
            stdout.WriteLine(InterfaceStrings.Format(StringKeys.S01_001, 0,
                []StringSlot{StringSlot("port", bound.Port.ToString(CultureInfo.InvariantCulture))}))
        } catch (error Exception) when error is IOException or Win32Exception {
            return WrapperDiagnostic("S01-020", "error", error.Message)
        }
        runtime.NotifyTcpReady(serverId)
        WrapperProbe.Stage("tcp-ready")
        return Serve(listener, serverId, plan.Framing, diagnostics)
    }

    private func Bind(host string, port int32) (Socket?, WrapperDiagnostic?) {
        var socket Socket?
        try {
            if !IPAddress.TryParse(host, out let parsed) { throw FormatException("Expected an IP address.") }
            let address = CanonicalAddress(parsed)
            if !IPAddress.IsLoopback(address) { return (nil, WrapperDiagnostic("S01-015", "host", host)) }
            let listener = Socket(address.AddressFamily, SocketType.Stream, ProtocolType.Tcp)
            socket = listener
            if address.AddressFamily == AddressFamily.InterNetworkV6 { listener.DualMode = false }
            if OperatingSystem.IsWindows() { listener.ExclusiveAddressUse = true }
            listener.Bind(IPEndPoint(address, port))
            return (listener, nil)
        } catch (error Exception) {
            socket?.Dispose()
            return (nil, WrapperDiagnostic.TcpBindFailure(host, port.ToString(CultureInfo.InvariantCulture), error.Message))
        }
    }

    private func CanonicalAddress(address IPAddress) IPAddress ->
        if address.IsIPv4MappedToIPv6 { address.MapToIPv4() } else { address }

    private func Serve(listener Socket, serverId uint32, framing FramingKind, diagnostics TcpPeerDiagnostics) WrapperDiagnostic? {
        while !StopRequested() {
            Reap()
            var client Socket?
            try {
                WrapperProbe.TcpCheckpoint("tcp-accept")
                client = listener.Accept()
            } catch (error SocketException) {
                if StopRequested() { break }
                if error.SocketErrorCode == SocketError.WouldBlock { Thread.Sleep(20) }
                else if !IsTransient(error.SocketErrorCode) { return AcceptFailure(error) }
                continue
            } catch (error Exception) {
                if StopRequested() { break }
                return AcceptFailure(error)
            }
            if StopRequested() || workers.Count == MaxConnections {
                client.Dispose()
            } else {
                nextId++
                let worker = TcpConnection(client, nextId, serverId, framing, runtime, clock, shutdown, stopping.Token, StopRequested, diagnostics)
                try {
                    worker.Start()
                    workers.Add(worker)
                } catch (error Exception) {
                    client.Dispose()
                    diagnostics.Offer(WrapperDiagnostic("S01-023", "error", error.Message))
                }
            }
        }
        return nil
    }

    private func Reap() {
        for var i = workers.Count - 1; i >= 0; i-- {
            let worker = workers[i]
            if !worker.IsAlive {
                worker.Join()
                workers.RemoveAt(i)
            }
        }
    }

    private func StopRequested() bool -> signals.Requested || reply.HasArrived

    private func IsTransient(code SocketError) bool ->
        code is SocketError.Interrupted or SocketError.ConnectionAborted or SocketError.ConnectionReset or SocketError.TimedOut

    private func AcceptFailure(error Exception) WrapperDiagnostic -> WrapperDiagnostic("S01-020", "error", error.Message)
}

internal sealed class TcpConnection(
    socket Socket, id int64, serverId uint32, framing FramingKind, runtime StandaloneRuntime, clock TimeProvider,
    shutdown StandaloneShutdown, stopToken CancellationToken, stopRequested Func[bool], diagnostics TcpPeerDiagnostics
) : IOutboundFrameSink {
    private let completion TaskCompletionSource[bool] = TaskCompletionSource[bool](TaskCreationOptions.RunContinuationsAsynchronously)
    private var thread Thread?
    private var inputEnded int32
    private var outputError IOException?
    private var finalFrameReport int32 // 0: no loss, 1: lost, 2: reporting sealed.

    internal prop Completion Task[bool] -> completion.Task
    internal prop IsAlive bool -> thread!!.IsAlive

    internal func Start() { thread = DedicatedThreadFactory.Start(DedicatedThreadNames.RuntimeTcp(id), ThreadStart(Run)) }
    internal func Join() { thread!!.Join() }
    internal func Disconnect() { socket.Dispose() }

    private func Run() {
        var connectionId = 0U
        var drained = false
        var failure WrapperDiagnostic?
        try {
            if !MayRead() { return }
            WrapperProbe.TcpConnectionCheckpoint("tcp-open", id)
            socket.Blocking = true
            socket.ReceiveTimeout = 100
            socket.NoDelay = true
            connectionId = runtime.TcpConnectionOpenTracked(serverId, framing, this, OnInputEnded, OnFinalFrameLost)
            if connectionId == 0U { throw IOException("The runtime refused the connection.") }
            WrapperProbe.Stage("tcp-opened")
            Read(connectionId)
        } catch (error Exception) {
            if connectionId == 0U { failure = WrapperDiagnostic("S01-023", "error", error.Message) }
            else if MayRead() {
                failure = if error is SocketException or IOException { ConnectionFailure(error.Message) }
                    else { WrapperDiagnostic("S01-022") }
            }
        } finally {
            try {
                if connectionId != 0U {
                    runtime.ConnectionCompleteInput(connectionId)
                    drained = shutdown.DrainAsync(connectionId).Result
                    if !drained {
                        failure ??= ConnectionFailure("The connection did not drain before its deadline.")
                    }
                    if let error = Volatile.Read(in outputError) { failure ??= ConnectionFailure(error.Message) }
                }
            } catch (Exception) {
                failure ??= WrapperDiagnostic("S01-022")
            } finally {
                Disconnect()
                if connectionId != 0U && !drained { runtime.RetireTcpConnection(connectionId) }
                // Quiescence follows the loss callback. After a drain failure, seal out late callbacks.
                if Interlocked.Exchange(ref finalFrameReport, 2) == 1 {
                    failure ??= ConnectionFailure("The final framing error frame was not flushed.")
                }
                if failure != nil { diagnostics.Offer(failure) }
                WrapperProbe.TcpConnectionCheckpoint("tcp-disconnected", id)
                completion.SetResult(true)
            }
        }
    }

    private func Read(connectionId uint32) {
        WrapperProbe.TcpConnectionCheckpoint("tcp-read", id)
        let buffer = [64 * 1024]uint8
        while MayRead() {
            if !socket.Poll(100000, SelectMode.SelectRead) || !MayRead() { continue }
            let count = Receive(buffer)
            if count == 0 { break }
            if count < 0 { continue }
            if !runtime.ConnectionWriteAsync(connectionId, ReadOnlyMemory[uint8](buffer, 0, count), stopToken).Result {
                if MayRead() { throw IOException("The runtime rejected inbound bytes.") }
                break
            }
        }
    }

    private func Receive(buffer []uint8) int32 {
        try { return socket.Receive(buffer) }
        catch (error SocketException) when error.SocketErrorCode == SocketError.ConnectionReset { return 0 }
        catch (error SocketException) when error.SocketErrorCode is SocketError.WouldBlock or SocketError.TimedOut or SocketError.Interrupted {
            return -1
        }
    }

    private func OnInputEnded() {
        Volatile.Write(ref inputEnded, 1)
        WrapperProbe.InputEnded()
    }

    private func OnFinalFrameLost() {
        let _ = Interlocked.CompareExchange(ref finalFrameReport, 1, 0)
    }

    private func MayRead() bool -> Volatile.Read(in inputEnded) == 0 && !stopToken.IsCancellationRequested && !stopRequested()

    public async func WriteFrameAsync(frame ReadOnlyMemory[uint8], cancellationToken CancellationToken) ValueTask {
        using let expired = CancellationTokenSource(TimeSpan.FromSeconds(15), clock)
        using let linked = CancellationTokenSource.CreateLinkedTokenSource(expired.Token, cancellationToken)
        try {
            await WriteAsync(frame, linked.Token).ConfigureAwait(false)
        } catch (error Exception) {
            Volatile.Write(ref inputEnded, 1)
            if error is OperationCanceledException && !expired.IsCancellationRequested && cancellationToken.IsCancellationRequested {
                Disconnect()
                rethrow
            }
            let failure = if error is OperationCanceledException { IOException("The write exceeded its 15-second deadline.", error) }
                else { IOException(error.Message, error) }
            Volatile.Write(ref outputError, failure)
            Disconnect()
            throw failure
        }
    }

    public func FlushAsync(cancellationToken CancellationToken) ValueTask -> ValueTask.CompletedTask

    private async func WriteAsync(bytes ReadOnlyMemory[uint8], token CancellationToken) Task {
        var offset = 0
        while offset < bytes.Length {
            token.ThrowIfCancellationRequested()
            let sent = await SendAsync(bytes.Slice(offset), token).ConfigureAwait(false)
            if sent == 0 { throw IOException("The socket accepted zero bytes.") }
            if sent > 0 { offset += sent }
            else { await Task.Delay(TimeSpan.FromMilliseconds(5), clock, token).ConfigureAwait(false) }
        }
    }

    private async func SendAsync(bytes ReadOnlyMemory[uint8], token CancellationToken) Task[int32] {
        try { return await WrapperProbe.TcpSendAsync(socket, id, bytes, token).ConfigureAwait(false) }
        catch (error SocketException) {
            token.ThrowIfCancellationRequested()
            if error.SocketErrorCode is SocketError.WouldBlock or SocketError.TimedOut { return -1 }
            rethrow
        }
    }

    private func ConnectionFailure(reason string) WrapperDiagnostic -> WrapperDiagnostic("S01-024", "error", reason)
}

internal sealed class TcpPeerDiagnostics : IDisposable {
    private let queue BlockingCollection[WrapperDiagnostic] = BlockingCollection[WrapperDiagnostic](32)
    private let stderr TextWriter?

    internal init(stderr TextWriter?) {
        this.stderr = stderr
        try { let _ = DedicatedThreadFactory.Start("runtime-tcp-diagnostics", ThreadStart(Report)) }
        catch (Exception) { queue.CompleteAdding() }
    }

    internal func Offer(failure WrapperDiagnostic) {
        try { let _ = queue.TryAdd(failure) }
        catch (InvalidOperationException) { }
    }

    public func Dispose() { queue.CompleteAdding() }

    private func Report() {
        for failure in queue.GetConsumingEnumerable() {
            try { let _ = failure.ReportTo(stderr) }
            catch (Exception) { }
        }
    }
}
