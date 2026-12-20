package Galaxy.Sdk

import System
import System.Net.Sockets
import System.Threading
import System.Threading.Tasks

internal shared class SdkTcpSocket {
    internal func Connect(socket Socket, host string, port int32) Task ->
        SocketTaskExtensions.ConnectAsync(socket, host, port)

    internal async func CloseAsync(socket Socket, engine Task, exit Task, clock TimeProvider, escalation CancellationToken) Task {
        let failure = await SdkClientConnection.CaptureFailureAsync(
            WaitForCloseAsync(socket, engine, exit, clock, escalation)).ConfigureAwait(false)
        socket.Dispose()
        let error = failure?.SourceException
        if !IsPeerReset(error) && !SdkClientConnection.IsStopEscalation(error, escalation) { failure?.Throw() }
    }

    internal func IsPeerReset(error Exception?) bool {
        var cause = error
        while cause != nil {
            if let socketError = cause as SocketException {
                return socketError.SocketErrorCode == SocketError.ConnectionReset
            }
            cause = cause.InnerException
        }
        return false
    }

    private async func WaitForCloseAsync(socket Socket, engine Task, exit Task, clock TimeProvider, escalation CancellationToken) Task {
        if escalation.IsCancellationRequested || exit.IsCompleted || !HalfClose(socket) { return }
        let drain = DrainAsync(socket, engine)
        SdkClientConnection.Observe(drain)
        await WaitForSignalAsync(Task.WhenAny(drain, exit),
            TimeSpan.FromMilliseconds(SdkTimeouts.SocketCloseMilliseconds), clock, escalation).ConfigureAwait(false)
        if drain.IsCompleted { await drain.ConfigureAwait(false) }
    }

    private func HalfClose(socket Socket) bool {
        try { socket.Shutdown(SocketShutdown.Send) }
        catch (error SocketException) {
            if error.SocketErrorCode == SocketError.NotConnected || error.SocketErrorCode == SocketError.ConnectionReset { return false }
            rethrow
        }
        return true
    }

    internal async func WaitForSignalAsync(signal Task, budget TimeSpan, clock TimeProvider, token CancellationToken) Task {
        let failure = await SdkClientConnection.CaptureFailureAsync(signal.WaitAsync(budget, clock, token)).ConfigureAwait(false)
        if !(failure?.SourceException is TimeoutException) { failure?.Throw() }
    }

    private async func DrainAsync(socket Socket, engine Task) Task {
        // The RPC reader owns socket reads until it has stopped.
        await engine.ConfigureAwait(false)
        let buffer = ArraySegment[uint8]([8192]uint8)
        for {
            let count = await SocketTaskExtensions.ReceiveAsync(socket, buffer, SocketFlags.None).ConfigureAwait(false)
            if count == 0 { return }
        }
    }
}
