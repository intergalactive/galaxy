package Galaxy.Runtime.Core

import Galaxy.Base.Configuration
import Galaxy.Base.Protocol
import Galaxy.Runtime.Core.Hosting
import System
import System.Collections.Generic
import System.IO
import System.Threading
import System.Threading.Tasks

public sealed class StandaloneRuntime {
    private const ProcessOptions uint32 = 1U | 8U
    private let process ProcessScope
    private let clock TimeProvider
    private let stderr TextWriter
    private let connectionToken ConnectionToken?
    private let executionLaunchers ExecutionLaunchers?

    public convenience init(process ProcessScope, clock TimeProvider, stderr TextWriter) {
        init(process, clock, stderr, nil)
    }

    public convenience init(process ProcessScope, clock TimeProvider, stderr TextWriter, connectionToken string?) {
        init(process, clock, stderr, connectionToken, nil)
    }

    public init(process ProcessScope, clock TimeProvider, stderr TextWriter, connectionToken string?,
                executionLaunchers ExecutionLaunchers?) {
        this.process = process
        this.clock = clock
        this.stderr = stderr
        this.connectionToken = ConnectionToken.From(connectionToken)
        this.executionLaunchers = executionLaunchers
    }

    public func HostStartWithOptions(argv ReadOnlyMemory[uint8], fileLogging bool) uint32 ->
        EmbeddedHostStart.Start(process, argv, nil,
            ProcessOptions | (if fileLogging { EmbeddedHostStart.FileLoggingOption } else { 0U }),
            stderr, EnvironmentKnobRegistry.Process, clock, standalone: true, connectionToken: connectionToken,
            executionLaunchers: executionLaunchers)

    public func HostStartParsed(launch LaunchConfiguration, fileLogging bool) uint32 ->
        EmbeddedHostStart.StartParsed(process, launch, Dictionary[string, string](StringComparer.Ordinal),
            ProcessOptions | (if fileLogging { EmbeddedHostStart.FileLoggingOption } else { 0U }),
            stderr, EnvironmentKnobRegistry.Process, clock, OperatingSystem.IsWindows(), true, connectionToken, executionLaunchers)

    public prop HasConnectionToken bool -> connectionToken != nil

    public func NotifyTcpReady(serverId uint32) {
        process.FindServer(serverId)?.StartPowerShellPrewarm()
    }

    public func ObserveTcpShutdownReply(serverId uint32, replyFlushed Action[int64]) {
        process.FindServer(serverId)!!.Shutdown.ObserveStandaloneReply(replyFlushed)
    }

    public func TcpConnectionOpenTracked(serverId uint32, framing FramingKind, sink IOutboundFrameSink,
                                         inputEnded Action, finalFrameLost Action? = nil) uint32 ->
        process.TcpConnectionOpenTracked(serverId, sink, framing, inputEnded, finalFrameLost)

    // finalFrameLost runs before quiescence when a fatal framing error's final frame was never flushed.
    public func ConnectionOpenTracked(serverId uint32, framing FramingKind, deliver Action[ReadOnlyMemory[uint8]],
                                      replyFlushed Action[int64], inputEnded Action, completed Action,
                                      finalFrameLost Action? = nil) uint32 {
        guard let engine = process.FindServer(serverId) else { return 0U }
        try {
            engine.Shutdown.ObserveStandaloneReply(replyFlushed)
            let connection = process.ConnectionOpenTracked(serverId, deliver, ConnectionTransport.Stdio, framing, inputEnded, completed,
                finalFrameLost: finalFrameLost)
            if connection != 0U { engine.StartPowerShellPrewarm() }
            return connection
        } catch (Exception) {
            return 0U
        }
    }

    public func ConnectionWriteAsync(connectionId uint32, bytes ReadOnlyMemory[uint8],
                                     cancellationToken CancellationToken = default(CancellationToken)) Task[bool] ->
        process.ConnectionWriteAsync(connectionId, bytes, cancellationToken)

    public func ConnectionCompleteInput(connectionId uint32) { process.ConnectionCompleteInput(connectionId) }

    public func ConnectionCloseAndWaitAsync(connectionId uint32, timeoutMs uint32) Task[bool] ->
        process.ConnectionCloseAndWaitAsync(connectionId, timeoutMs)

    public func RetireTcpConnection(connectionId uint32) { process.RetireTcpConnection(connectionId) }

    public func ServerShutdownAsync(serverId uint32) Task[bool] -> process.ServerShutdownAsync(serverId)

    public func ServerBeginShutdown(serverId uint32) bool -> process.ServerBeginShutdown(serverId)

    public func HostShutdownAsync(serverId uint32) Task[bool] -> process.HostShutdownAsync(serverId)

    public func HostShutdownAsync(serverId uint32, completed Action[bool]) Task[bool] ->
        process.HostShutdownAsync(serverId, completed)
}
