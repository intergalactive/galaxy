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
        output.NewLine = "\n"
    }

    public func ReadLineAsync(token CancellationToken) Task[string?] -> input.ReadLineAsync(token).AsTask()

    public async func ReadAsync(token CancellationToken) Task[JsonElement] {
        let line = await ReadLineAsync(token)
        return if let text = line { SuiteJson.Parse(text) } else { JsonElement() }
    }

    public async func WriteAsync(write Action[Utf8JsonWriter], token CancellationToken) Task {
        using let stream = MemoryStream()
        using let writer = Utf8JsonWriter(stream, JsonWriterOptions{MaxDepth: SuiteJson.MaxDepth})
        write(writer)
        writer.Flush()
        let line = Encoding.UTF8.GetString(stream.GetBuffer(), 0, int32(stream.Length))
        await gate.WaitAsync(token)
        try {
            await output.WriteLineAsync(line.AsMemory(), token)
            await output.FlushAsync(token)
        } finally {
            let _ = gate.Release()
        }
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
