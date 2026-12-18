package Galaxy.Conformance

import System
import System.IO
import System.Text
import System.Text.Json
import System.Threading
import System.Threading.Tasks

public shared class SuiteJson {
    // The framing scenarios can contain 1,000 nested payload levels plus the harness envelope.
    public const MaxDepth int32 = 1100

    public func Parse(text string) JsonElement {
        let value = JsonElement.Parse(text, JsonDocumentOptions{MaxDepth: MaxDepth, AllowDuplicateProperties: false})
        // Escaped strings are normally decoded lazily, including unpaired surrogates.
        if text.Contains("\\u", StringComparison.Ordinal) {
            using let writer = Utf8JsonWriter(Stream.Null, JsonWriterOptions{MaxDepth: MaxDepth})
            value.WriteTo(writer)
        }
        return value
    }

    public func Read(path string) JsonElement {
        try {
            return Parse(UTF8Encoding(false, true).GetString(File.ReadAllBytes(path)))
        } catch (e JsonException) {
            throw InvalidDataException("$path: ${e.Message}", e)
        }
    }

    public func Text(value JsonElement, field string) string -> value.GetProperty(field).GetString()!!
}

// One reader per endpoint. Each write, including its flush, owns the line until
// complete, even when callbacks race step outcomes. The caller owns the streams.
public class NdjsonCodec {
    private let input TextReader
    private let output TextWriter
    private let gate SemaphoreSlim = SemaphoreSlim(1, 1)

    public init(input TextReader, output TextWriter) {
        this.input = input
        this.output = output
    }

    shared {
        public func OpenReader(stream Stream, leaveOpen bool = false) StreamReader ->
            StreamReader(stream, UTF8Encoding(false, true), detectEncodingFromByteOrderMarks: false, leaveOpen: leaveOpen)

        public func ReadLineAsync(input TextReader, token CancellationToken) Task[string?] ->
            input.ReadLineAsync(token).AsTask()

        public func EncodeLine(write Action[Utf8JsonWriter]) []uint8 {
            using let stream = MemoryStream()
            using let writer = Utf8JsonWriter(stream, JsonWriterOptions{MaxDepth: SuiteJson.MaxDepth})
            write(writer)
            writer.Flush()
            stream.WriteByte(10)
            return stream.ToArray()
        }
    }

    public func ReadLineAsync(token CancellationToken) Task[string?] -> NdjsonCodec.ReadLineAsync(input, token)

    public async func WriteAsync(write Action[Utf8JsonWriter], token CancellationToken) Task {
        let line = Encoding.UTF8.GetString(EncodeLine(write))
        await gate.WaitAsync(token)
        try {
            await WriteLineAsync(line, token)
        } finally {
            let _ = gate.Release()
        }
    }

    private async func WriteLineAsync(line string, token CancellationToken) Task {
        await output.WriteAsync(line.AsMemory(), token)
        await output.FlushAsync(token)
    }
}

public shared class ErrorKinds {
    public func IsMatchable(kind string) bool {
        return switch kind {
            case "optionsError" or "startupFailed" or "protocolMismatch" or "rpcError" or
                 "cancelled" or "timeout" or "aborted" or "runtimeRestarted" or "recoveryFailed" or
                 "disconnected" or "featureUnavailable" or "structuredOutput": true
            default: false
        }
    }
}
