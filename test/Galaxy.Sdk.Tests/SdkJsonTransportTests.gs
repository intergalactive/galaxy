package Galaxy.Sdk.Tests

import Galaxy.Base.Protocol
import Galaxy.Sdk
import System
import System.Globalization
import System.IO
import System.IO.Pipelines
import System.Reflection
import System.Text
import System.Text.Json
import System.Threading
import System.Threading.Tasks
import Xunit

public class SdkJsonTransportTests {
    @Fact
    public func Utf8ValidationHonorsScalarBoundariesAndTheSlice() {
        let bytes = ReadOnlyMemory[uint8](Encoding.UTF8.GetBytes("Aéλ€漢🌍"))
        SdkJsonTransport.ValidateUtf8(bytes.Slice(1))
        // A text encoding component test, not a malformed protocol frame.
        let _ = Assert.Throws[JsonException](() -> SdkJsonTransport.ValidateUtf8(bytes.Slice(1, 1)))
        SdkJsonTransport.ValidateUtf8(bytes.Slice(1, 2))
    }

    @Theory
    @InlineData(FramingKind.ContentLength)
    @InlineData(FramingKind.Ndjson)
    public async func ReadsMultibyteJsonAndFollowingRow(framing FramingKind) Task {
        let text = "café, e\u0301, 漢字, 🌍"
        let body = "{\"result\":\"" + text + "\"}"
        using let input = MemoryStream(Encoding.UTF8.GetBytes(Wire(framing, body) + Wire(framing, "{\"result\":true}")))
        let reader = PipeReader.Create(input)
        let output = PipeWriter.Create(Stream.Null)
        let transport = SdkJsonTransport(reader, output, framing)
        try {
            let first = await transport.ReadAsync(CancellationToken.None) ?? throw InvalidOperationException()
            let second = await transport.ReadAsync(CancellationToken.None) ?? throw InvalidOperationException()
            Assert.Equal(text, first.GetProperty("result").GetString())
            Assert.True(second.GetProperty("result").GetBoolean())
            Assert.False((await transport.ReadAsync(CancellationToken.None)).HasValue)
        } finally {
            reader.Complete()
            output.Complete()
        }
    }

    @Theory
    @InlineData(FramingKind.ContentLength)
    @InlineData(FramingKind.Ndjson)
    public async func IncomingDepthAndToolArguments(framing FramingKind) Task {
        let tool = "{\"jsonrpc\":\"2.0\",\"method\":\"tool.invoke\",\"params\":{\"args\":" + Nested(900) + "}}"
        using let input = MemoryStream(Encoding.UTF8.GetBytes(Wire(framing, Nested(1000)) +
            Wire(framing, tool) + Wire(framing, Nested(1001))))
        let reader = PipeReader.Create(input)
        let output = PipeWriter.Create(Stream.Null)
        let transport = SdkJsonTransport(reader, output, framing)
        try {
            let maximum = await transport.ReadAsync(CancellationToken.None) ?? throw InvalidOperationException()
            Assert.Equal(JsonValueKind.Array, maximum.ValueKind)
            let callback = await transport.ReadAsync(CancellationToken.None) ?? throw InvalidOperationException()
            var value = callback.GetProperty("params").GetProperty("args")
            for i in 0 ... 900 { value = value[0] }
            Assert.Equal(7, value.GetInt32())
            let _ = await Assert.ThrowsAsync[JsonException](() -> transport.ReadAsync(CancellationToken.None).AsTask())
        } finally {
            reader.Complete()
            output.Complete()
        }
    }

    @Theory
    @InlineData(FramingKind.ContentLength)
    @InlineData(FramingKind.Ndjson)
    public async func OutgoingDepthAndLosslessRoundTrip(framing FramingKind) Task {
        let payload = "{\"jsonrpc\":\"2.0\",\"id\":1,\"result\":[1152921504606846976,1152921504606846977]}"
        using let input = MemoryStream(Encoding.UTF8.GetBytes(Wire(framing, payload)))
        using let output = MemoryStream()
        let reader = PipeReader.Create(input)
        let writer = PipeWriter.Create(output, StreamPipeWriterOptions(leaveOpen: true))
        let transport = SdkJsonTransport(reader, writer, framing)
        try {
            let value = await transport.ReadAsync(CancellationToken.None) ?? throw InvalidOperationException()
            Assert.Equal(1152921504606846976L, value.GetProperty("result")[0].GetInt64())
            Assert.Equal(1152921504606846977L, value.GetProperty("result")[1].GetInt64())
            Assert.False((await transport.ReadAsync(CancellationToken.None)).HasValue)

            var depthOptions = JsonDocumentOptions()
            depthOptions.MaxDepth = 65
            using let valid = JsonDocument.Parse(Nested(64), depthOptions)
            using let invalid = JsonDocument.Parse(Nested(65), depthOptions)
            let _ = await transport.WriteAsync(valid.RootElement, CancellationToken.None)
            let _ = await Assert.ThrowsAsync[JsonException](() ->
                transport.WriteAsync(invalid.RootElement, CancellationToken.None).AsTask())
            let _ = await transport.WriteAsync(value, CancellationToken.None)
            Assert.Equal(Wire(framing, Nested(64)) + Wire(framing, payload), Encoding.UTF8.GetString(output.ToArray()))
        } finally {
            reader.Complete()
            writer.Complete()
        }
    }

    @Theory
    @InlineData(FramingKind.ContentLength)
    @InlineData(FramingKind.Ndjson)
    public async func LargeFrameDoesNotLeaveAReadBuffer(framing FramingKind) Task {
        let text = String('x', 1024 * 1024 + 128)
        using let input = MemoryStream(Encoding.UTF8.GetBytes(Wire(framing, "{\"result\":\"" + text + "\"}") +
            Wire(framing, "{\"id\":2}")))
        let reader = PipeReader.Create(input)
        let output = PipeWriter.Create(Stream.Null)
        let transport = SdkJsonTransport(reader, output, framing)
        try {
            let large = await transport.ReadAsync(CancellationToken.None) ?? throw InvalidOperationException()
            Assert.Equal(text, large.GetProperty("result").GetString())
            Assert.InRange(RetainedCodecCapacity(transport, framing), 0, 1024 * 1024)
            let small = await transport.ReadAsync(CancellationToken.None) ?? throw InvalidOperationException()
            Assert.Equal(2, small.GetProperty("id").GetInt32())
            Assert.InRange(RetainedCodecCapacity(transport, framing), 0, 1024 * 1024)
        } finally {
            reader.Complete()
            output.Complete()
        }
    }

    @Fact
    public async func MessagePackIsNotTreatedAsJson() Task {
        using let input = MemoryStream(Encoding.ASCII.GetBytes("Content-Length: 2\r\nContent-Type: application/msgpack\r\n\r\n{}"))
        let reader = PipeReader.Create(input)
        let output = PipeWriter.Create(Stream.Null)
        let transport = SdkJsonTransport(reader, output, FramingKind.ContentLength)
        try {
            let ex = await Assert.ThrowsAsync[GalaxyProtocolException](() -> transport.ReadAsync(CancellationToken.None).AsTask())
            Assert.Contains("only accepts JSON", ex.Message)
        } finally {
            reader.Complete()
            output.Complete()
        }
    }

    @Fact
    public async func FatalFramingErrorsPreserveDistinctInnerDiagnostics() Task {
        let invalidLength = await ReadFramingFailureAsync("Content-Length: invalid\r\n\r\n")
        let truncatedBody = await ReadFramingFailureAsync("Content-Length: 3\r\n\r\n{}")
        Assert.Equal("The SDK could not read a complete JSON frame.", invalidLength.Message)
        Assert.Equal(invalidLength.Message, truncatedBody.Message)
        Assert.Equal("Invalid Content-Length header.", Assert.IsType[InvalidDataException](invalidLength.InnerException).Message)
        Assert.Equal("Unexpected end of stream in the Content-Length body.",
            Assert.IsType[InvalidDataException](truncatedBody.InnerException).Message)
    }

    @Fact
    public async func UnsupportedContentTypeDoesNotExposeThePeerValueInExceptionText() Task {
        let value = "application/x-peer-token-'secret-canary"
        let error = await ReadFramingFailureAsync("Content-Length: 2\r\nContent-Type: $value\r\n\r\n{}")
        Assert.Equal("Unsupported Content-Type.", Assert.IsType[InvalidDataException](error.InnerException).Message)
        Assert.DoesNotContain("secret-canary", error.ToString(), StringComparison.Ordinal)
    }

    private async func ReadFramingFailureAsync(wire string) Task[GalaxyProtocolException] {
        using let input = MemoryStream(Encoding.ASCII.GetBytes(wire))
        let reader = PipeReader.Create(input)
        let output = PipeWriter.Create(Stream.Null)
        let transport = SdkJsonTransport(reader, output, FramingKind.ContentLength)
        try {
            return await Assert.ThrowsAsync[GalaxyProtocolException](() -> transport.ReadAsync(CancellationToken.None).AsTask())
        } finally {
            reader.Complete()
            output.Complete()
        }
    }

    private func RetainedCodecCapacity(transport SdkJsonTransport, framing FramingKind) int32 {
        // Inspect the shared codec's actual backing arrays, not their logical lengths.
        let fields = BindingFlags.Instance | BindingFlags.NonPublic
        let codec = typeof(SdkJsonTransport).GetField("codec", fields)!!.GetValue(transport)!!
        let buffers = framing == FramingKind.ContentLength ? []string{"header", "body"} : []string{"line"}
        var total = 0
        for name in buffers {
            let buffer = codec.GetType().GetField(name, fields)!!.GetValue(codec)!!
            let bytes = Assert.IsType[[]uint8](buffer.GetType().GetField("bytes", fields)!!.GetValue(buffer))
            total += bytes.Length
        }
        return total
    }

    private func Nested(depth int32) string -> String('[', depth) + "7" + String(']', depth)

    private func Wire(framing FramingKind, body string) string {
        if framing == FramingKind.Ndjson { return body + "\n" }
        return "Content-Length: " + Encoding.UTF8.GetByteCount(body).ToString(CultureInfo.InvariantCulture) + "\r\n\r\n" + body
    }
}
