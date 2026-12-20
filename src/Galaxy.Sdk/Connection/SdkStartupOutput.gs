package Galaxy.Sdk

import System
import System.IO
import System.Threading
import System.Threading.Tasks

// Tee the owned stdio reader without consuming bytes ahead of the RPC engine.
internal class SdkStartupOutput : Stream {
    private let input Stream
    private var capture SdkStderrDiagnostics?

    internal init(input Stream, connectionToken string?) {
        this.input = input
        capture = SdkStderrDiagnostics(nil, tailOnly: true, connectionToken: connectionToken)
    }

    internal func ReadTail() string -> CaptureBuffer()?.Read() ?? ""
    internal func StopCapture() { let _ = Interlocked.Exchange(ref capture, nil) }
    private func CaptureBuffer() SdkStderrDiagnostics? -> Interlocked.CompareExchange(ref capture, nil, nil)

    public override prop CanRead bool -> true
    public override prop CanSeek bool -> false
    public override prop CanWrite bool -> false
    public override prop Length int64 -> throw NotSupportedException()
    public override prop Position int64 {
        get { throw NotSupportedException() }
        set { throw NotSupportedException() }
    }

    public override func Read(buffer []uint8, offset int32, count int32) int32 {
        let length = input.Read(buffer, offset, count)
        if count != 0 { Record(ReadOnlyMemory[uint8](buffer, offset, length)) }
        return length
    }

    public override async func ReadAsync(buffer []uint8, offset int32, count int32, cancellationToken CancellationToken) Task[int32] {
        let length = await input.ReadAsync(buffer, offset, count, cancellationToken).ConfigureAwait(false)
        if count != 0 { Record(ReadOnlyMemory[uint8](buffer, offset, length)) }
        return length
    }

    private func Record(bytes ReadOnlyMemory[uint8]) {
        let output = CaptureBuffer()
        if bytes.IsEmpty { let _ = output?.CompleteCapture() }
        else { let _ = output?.Capture(bytes) }
    }

    public override func Flush() { throw NotSupportedException() }
    public override func SetLength(value int64) { throw NotSupportedException() }
    public override func Seek(offset int64, origin SeekOrigin) int64 -> throw NotSupportedException()
    public override func Write(buffer []uint8, offset int32, count int32) { throw NotSupportedException() }
}
