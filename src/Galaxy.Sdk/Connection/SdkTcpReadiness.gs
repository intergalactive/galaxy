package Galaxy.Sdk

import System
import System.IO
import System.Threading
import System.Threading.Tasks

internal class SdkTcpReadiness {
    private const Marker string = "listening on port "
    private let reportPort Action[int32]
    private var stdout SdkStderrDiagnostics?
    internal let Completion Task
    private var announced bool
    private var rejected bool
    private var marker string = Marker
    private var matched int32
    private var port int32
    private var carriageReturn bool

    internal func ReadTail() string -> CaptureBuffer()?.Read() ?? ""
    internal func StopCapture() { let _ = Interlocked.Exchange(ref stdout, nil) }
    private func CaptureBuffer() SdkStderrDiagnostics? -> Interlocked.CompareExchange(ref stdout, nil, nil)

    internal init(input Stream, connectionToken string?, reportPort Action[int32]) {
        this.reportPort = reportPort
        stdout = SdkStderrDiagnostics(nil, tailOnly: true, connectionToken: connectionToken)
        Completion = Task.Run(() -> ReadAsync(input))
        SdkClientConnection.Observe(Completion)
    }

    private async func ReadAsync(input Stream) Task {
        let bytes = [8192]uint8
        while true {
            let count = await input.ReadAsync(bytes, 0, bytes.Length).ConfigureAwait(false)
            if count == 0 {
                let _ = CaptureBuffer()?.CompleteCapture()
                return
            }
            let _ = CaptureBuffer()?.Capture(ReadOnlyMemory[uint8](bytes, 0, count))
            if !announced {
                for var i = 0; i < count && !announced; i++ { Scan(char(bytes[i])) }
            }
        }
    }

    private func Scan(value char) {
        if value == '\n' {
            if !rejected && matched == marker.Length && port > 0 {
                announced = true
                reportPort.Invoke(port)
            }
            marker = Marker
            matched = 0
            port = 0
            carriageReturn = false
            rejected = false
            return
        }
        if rejected { return }
        let lower = char.ToLowerInvariant(value)
        if matched == 0 && lower == 'r' { marker = "runtime " + Marker }
        if matched < marker.Length {
            if lower == marker[matched] { matched += 1 }
            else { rejected = true }
        } else if !carriageReturn && value >= '0' && value <= '9' {
            port = port * 10 + int32(value) - int32('0')
            rejected = port > 65535
        } else if !carriageReturn && value == '\r' && port > 0 {
            carriageReturn = true
        } else { rejected = true }
    }
}
