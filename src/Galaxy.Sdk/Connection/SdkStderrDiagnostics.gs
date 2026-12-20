package Galaxy.Sdk

import System
import System.IO
import System.Text
import System.Threading
import System.Threading.Tasks

internal class SdkStderrDiagnostics {
    private let captured MemoryStream = MemoryStream()
    private let sink Func[ReadOnlyMemory[uint8], CancellationToken, ValueTask]
    private var echoFailed bool
    private var atLineStart bool = true

    shared {
        private let prefix []uint8 = Encoding.UTF8.GetBytes("[galaxy-runtime] ")
        private let consoleError Lazy[Stream] = Lazy[Stream](() -> Console.OpenStandardError())

        private func WriteToConsoleAsync(bytes ReadOnlyMemory[uint8], token CancellationToken) ValueTask {
            let buffer = bytes.ToArray()
            return ValueTask(consoleError.Value.WriteAsync(buffer, 0, buffer.Length, token))
        }
    }

    internal init(sink Func[ReadOnlyMemory[uint8], CancellationToken, ValueTask]?) {
        this.sink = sink ?? WriteToConsoleAsync
    }

    internal func Read() string {
        lock captured {
            return Encoding.UTF8.GetString(captured.ToArray()).TrimEnd('\r', '\n')
        }
    }

    internal async func CaptureAndEchoAsync(chunk ReadOnlyMemory[uint8], token CancellationToken) ValueTask {
        let bytes = chunk.ToArray()
        lock captured { captured.Write(bytes, 0, bytes.Length) }
        if echoFailed { return }
        let failure = await SdkClientConnection.CaptureFailureAsync(
            EchoAsync(PrefixLines(bytes), token)).ConfigureAwait(false)
        echoFailed = failure != nil
    }

    private async func EchoAsync(bytes ReadOnlyMemory[uint8], token CancellationToken) Task {
        await sink.Invoke(bytes, token).ConfigureAwait(false)
    }

    private func PrefixLines(bytes []uint8) ReadOnlyMemory[uint8] {
        using let echo = MemoryStream()
        for value in bytes {
            if atLineStart { echo.Write(prefix, 0, prefix.Length) }
            echo.WriteByte(value)
            atLineStart = value == 10
        }
        return ReadOnlyMemory[uint8](echo.ToArray())
    }
}
