package Galaxy.Sdk

import System
import System.IO
import System.Text
import System.Threading
import System.Threading.Tasks

internal class SdkStderrDiagnostics {
    private let gate object = Object()
    private var startup MemoryStream?
    private let tail []uint8 = [8192]uint8
    private var tailLength int32
    private let sink Func[ReadOnlyMemory[uint8], CancellationToken, ValueTask]
    private let tokenFilter SdkDiagnosticTokenFilter?
    private var atLineStart bool = true

    shared {
        private let prefix []uint8 = Encoding.UTF8.GetBytes("[galaxy-runtime] ")
        private let consoleError Lazy[Stream] = Lazy[Stream](() -> Console.OpenStandardError())

        private func WriteToConsoleAsync(bytes ReadOnlyMemory[uint8], token CancellationToken) ValueTask {
            let buffer = bytes.ToArray()
            return ValueTask(consoleError.Value.WriteAsync(buffer, 0, buffer.Length, token))
        }
    }

    internal init(sink Func[ReadOnlyMemory[uint8], CancellationToken, ValueTask]?, tailOnly bool = false,
                  connectionToken string? = nil) {
        this.sink = sink ?? WriteToConsoleAsync
        startup = tailOnly ? nil : MemoryStream()
        if connectionToken != nil && connectionToken.Length != 0 { tokenFilter = SdkDiagnosticTokenFilter(connectionToken) }
    }

    internal func Read(tailOnly bool = false) string {
        lock gate {
            let text = if let buffer = startup {
                let length = int32(buffer.Length)
                let start = tailOnly ? Math.Max(0, length - tail.Length) : 0
                Encoding.UTF8.GetString(buffer.GetBuffer(), start, length - start)
            } else {
                Encoding.UTF8.GetString(tail, 0, tailLength)
            }
            return text.TrimEnd('\r', '\n')
        }
    }

    internal func KeepTailOnly() {
        lock gate {
            if let buffer = startup {
                let length = int32(buffer.Length)
                tailLength = Math.Min(length, tail.Length)
                Array.Copy(buffer.GetBuffer(), length - tailLength, tail, 0, tailLength)
                startup = nil
                buffer.Dispose()
            }
        }
    }

    internal func Capture(chunk ReadOnlyMemory[uint8]) ReadOnlyMemory[uint8] ->
        Retain(tokenFilter?.Filter(chunk) ?? chunk.ToArray())

    internal func CompleteCapture() ReadOnlyMemory[uint8] ->
        tokenFilter == nil ? ReadOnlyMemory[uint8].Empty : Retain(tokenFilter.Finish())

    private func Retain(bytes []uint8) ReadOnlyMemory[uint8] {
        lock gate {
            if let buffer = startup { buffer.Write(bytes, 0, bytes.Length) }
            else {
                let count = Math.Min(bytes.Length, tail.Length)
                let keep = Math.Min(tailLength, tail.Length - count)
                Array.Copy(tail, tailLength - keep, tail, 0, keep)
                Array.Copy(bytes, bytes.Length - count, tail, keep, count)
                tailLength = keep + count
            }
        }
        return ReadOnlyMemory[uint8](bytes)
    }

    internal func EchoAsync(bytes ReadOnlyMemory[uint8], token CancellationToken) ValueTask ->
        sink.Invoke(PrefixLines(bytes), token)

    private func PrefixLines(bytes ReadOnlyMemory[uint8]) ReadOnlyMemory[uint8] {
        using let echo = MemoryStream()
        let chunk = bytes.Span
        for var i = 0; i < chunk.Length; i++ {
            let value = chunk[i]
            if atLineStart { echo.Write(prefix, 0, prefix.Length) }
            echo.WriteByte(value)
            atLineStart = value == 10
        }
        return ReadOnlyMemory[uint8](echo.ToArray())
    }
}
