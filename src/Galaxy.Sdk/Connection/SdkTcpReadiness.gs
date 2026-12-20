package Galaxy.Sdk

import System
import System.IO
import System.Threading
import System.Threading.Tasks

internal class SdkTcpReadiness {
    private const Marker string = "listening on port "
    private let ready TaskCompletionSource[(int32, int64)] =
        TaskCompletionSource[(int32, int64)](TaskCreationOptions.RunContinuationsAsynchronously)
    private let clock TimeProvider
    private let stdout SdkStderrDiagnostics = SdkStderrDiagnostics(nil, tailOnly: true)
    private let pump Task
    private var announced bool
    private var matched int32
    private var port int32
    private var digits bool
    private var trailing bool

    internal let Ready Task[(int32, int64)]
    internal func ReadTail() string -> stdout.Read()

    internal init(input Stream, clock TimeProvider) {
        this.clock = clock
        Ready = ready.Task
        pump = Task.Run(() -> ReadAsync(input))
        SdkClientConnection.Observe(pump)
    }

    private async func ReadAsync(input Stream) Task {
        let bytes = [8192]uint8
        while true {
            let count = await input.ReadAsync(bytes, 0, bytes.Length).ConfigureAwait(false)
            if count == 0 { return }
            if !announced {
                let _ = stdout.Capture(ReadOnlyMemory[uint8](bytes, 0, count))
                for var i = 0; i < count; i++ { Scan(char(bytes[i])) }
            }
        }
    }

    private func Scan(value char) {
        if matched == Marker.Length {
            if !trailing && value >= '0' && value <= '9' {
                digits = true
                port = port * 10 + int32(value) - int32('0')
                if port <= 65535 { return }
            } else if digits && (value == '\r' || value == '\t' || value == ' ') {
                trailing = true
                return
            } else if value == '\n' && port > 0 {
                announced = true
                let _ = ready.TrySetResult((port, clock.GetTimestamp()))
            }
            port = 0
            digits = false
            trailing = false
            matched = 0
        }
        let lower = char.ToLowerInvariant(value)
        if lower == Marker[matched] { matched += 1 }
        else { matched = lower == Marker[0] ? 1 : 0 }
    }
}
