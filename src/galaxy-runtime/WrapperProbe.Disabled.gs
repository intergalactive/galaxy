package Galaxy.Runtime.Host

import Galaxy.Base.Configuration
import Galaxy.Base.Protocol
import Galaxy.Base.Time
import Galaxy.Runtime.Core
import System
import System.Net.Sockets
import System.Threading
import System.Threading.Tasks

internal shared class WrapperProbe {
    internal func RunCommand(args []string) int32 -> WrapperCommand.Run(args, Console.Out)
    internal func CreateClock() RuntimeClockScope -> RuntimeClock.CreateForProcess()
    internal func InstallSignals(clock TimeProvider, boundedClose bool) ProcessSignals -> ProcessSignals(clock, boundedClose)
    internal func CompleteShutdown(signals ProcessSignals) { signals.CompleteShutdown() }
    internal func ResolveStartupEnvironment(configuration LaunchConfiguration, tempDirectory string) StartupEnvironmentChanges? ->
        WrapperStartupEnvironment.Resolve(configuration, tempDirectory)
    internal func StartHost(runtime StandaloneRuntime, launch LaunchConfiguration, fileLogging bool) uint32 ->
        runtime.HostStartParsed(launch, fileLogging)
    internal func OpenConnection(runtime StandaloneRuntime, serverId uint32, framing FramingKind,
                                 deliver Action[ReadOnlyMemory[uint8]], replyFlushed Action[int64],
                                 inputEnded Action, completed Action, finalFrameLost Action) uint32 ->
        runtime.ConnectionOpenTracked(serverId, framing, deliver, replyFlushed, inputEnded, completed, finalFrameLost)
    internal func BeforeRead() { }
    internal func BeforeFirstRead() { }
    internal func BeforeWrite() { }
    internal func InputEnded() { }
    internal func WriteInputAsync(runtime StandaloneRuntime, connectionId uint32, bytes ReadOnlyMemory[uint8]) Task[bool] ->
        runtime.ConnectionWriteAsync(connectionId, bytes)
    internal func CloseConnectionAsync(runtime StandaloneRuntime, connectionId uint32, interval uint32, clock TimeProvider) Task[bool] ->
        runtime.ConnectionCloseAndWaitAsync(connectionId, interval)
    internal func ServerShutdownArmed() { }
    internal func CloseAndReplyArmed() { }
    internal func HostShutdownWaitStarted() { }
    internal func HostTimeoutDiagnosticWaitMilliseconds(bound int32) int32 -> bound
    internal func BeforeHostCompletionObservation() { }
    internal func FinalizeHostAsync(runtime StandaloneRuntime, serverId uint32, completed Action[bool]) Task[bool] ->
        runtime.HostShutdownAsync(serverId, completed)
    internal func Stage(stage string) { }
    internal func HostStarted(process ProcessScope, serverId uint32, signals ProcessSignals) { }
    internal func BeforeTcpReadiness(port int32) { }
    internal func TcpCheckpoint(stage string) { }
    internal func TcpConnectionCheckpoint(stage string, id int64) { }
    internal func TcpSendAsync(socket Socket, id int64, bytes ReadOnlyMemory[uint8], token CancellationToken) ValueTask[int32] ->
        socket.SendAsync(bytes, SocketFlags.None, token)
}
