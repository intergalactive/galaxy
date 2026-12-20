package Galaxy.Base.Tests.Protocol

import Galaxy.Base.Protocol
import System
import System.Collections.Generic
import System.IO
import System.IO.Pipelines
import System.Runtime.InteropServices
import System.Text
import System.Text.Json
import System.Threading
import System.Threading.Tasks
import Xunit

public class FramingCodecTests {
    @Fact
    public async func SharedDecodeVectorsPass() Task {
        using let vectors = ReadVectors()
        for vector in vectors.RootElement.GetProperty("decode").EnumerateArray() {
            let wire = ReadBytes(vector, "wire")
            let kind = ReadFraming(vector)
            using let stream = MemoryStream(wire)
            let pipe = PipeReader.Create(stream)
            let codec IFrameCodec = kind == FramingKind.ContentLength ?
                ContentLengthCodec(pipe, Limits.MaxContentLengthBodyBytes) : FramingSelector.Create(kind, pipe)
            try {
                for expected in vector.GetProperty("frames").EnumerateArray() {
                    let result = await codec.ReadNextAsync(CancellationToken.None)
                    let frame = Assert.IsType[Frame](result)
                    Assert.Equal(ReadBytes(expected, "body"), frame.Body.ToArray())
                    let encoding = expected.GetProperty("encoding").GetString() == "json" ? FrameEncoding.Json : FrameEncoding.MessagePack
                    Assert.Equal(encoding, frame.Encoding)
                }
                let result = await codec.ReadNextAsync(CancellationToken.None)
                if vector.GetProperty("terminal").GetString() == "fatal" {
                    let error = Assert.IsType[FatalError](result)
                    if vector.TryGetProperty("message", out let message) { Assert.Equal(message.GetString(), error.Message) }
                    Assert.IsType[Faulted](await codec.ReadNextAsync(CancellationToken.None))
                    Assert.IsType[Faulted](await codec.ReadNextAsync(CancellationToken.None))
                } else {
                    Assert.IsType[EndOfStream](result)
                }
            } finally { pipe.Complete() }
        }
    }

    @Fact
    public async func SharedEncodeVectorsAndSelectorPass() Task {
        using let vectors = ReadVectors()
        for vector in vectors.RootElement.GetProperty("encode").EnumerateArray() {
            let kind = ReadFraming(vector)
            Assert.Equal(vector.GetProperty("framing").GetString(), FramingSelector.Format(kind))
            let pipe = Pipe()
            let codec = FramingSelector.Create(kind, pipe.Reader)
            try {
                let body = ReadOnlyMemory[uint8](ReadBytes(vector, "body"))
                let encoding = vector.TryGetProperty("encoding", out let label) &&
                    label.GetString() == "msgpack" ? FrameEncoding.MessagePack : FrameEncoding.Json
                let framed = encoding == FrameEncoding.Json ? codec.Encode(body) : codec.Encode(body, encoding)
                Assert.Equal(ReadBytes(vector, "wire"), framed.ToArray())
                let _ = await pipe.Writer.WriteAsync(framed)
                let frame = Assert.IsType[Frame](await codec.ReadNextAsync(CancellationToken.None))
                Assert.Equal(encoding, frame.Encoding)
                let expected = kind == FramingKind.ContentLength ? body.ToArray() : framed.Slice(0, framed.Length - 1).ToArray()
                Assert.Equal(expected, frame.Body.ToArray())
            } finally {
                pipe.Reader.Complete()
                pipe.Writer.Complete()
            }
        }
        Assert.False(FramingSelector.TryParse("NDJSON", out _))
        Assert.False(FramingSelector.TryParse(nil, out _))
    }

    @Fact
    public func NdjsonRejectsMessagePackEncoding() {
        let pipe = Pipe()
        try {
            let codec = FramingSelector.Create(FramingKind.Ndjson, pipe.Reader)
            let _ = Assert.Throws[ArgumentOutOfRangeException](() -> codec.Encode(ReadOnlyMemory[uint8].Empty, FrameEncoding.MessagePack))
        } finally {
            pipe.Reader.Complete()
            pipe.Writer.Complete()
        }
    }

    @Theory
    @InlineData(FramingKind.ContentLength, "Content-Length: +2\r\n\r\n{}Content-Length: 2suffix\r\n\r\n[]")
    @InlineData(FramingKind.Ndjson, "\ufeff\r\n{}\r\n \t\n[]\n \t\r  ")
    public async func ByteAtATimeWithPipeBackpressure(framing FramingKind, wire string) Task {
        let pipe = Pipe(PipeOptions(pauseWriterThreshold: 1L, resumeWriterThreshold: 1L))
        let codec = FramingSelector.Create(framing, pipe.Reader)
        let pending = ReadFrames(codec)
        try {
            for value in Encoding.UTF8.GetBytes(wire) {
                let _ = await pipe.Writer.WriteAsync(ReadOnlyMemory[uint8]([]uint8{value}))
            }
            pipe.Writer.Complete()
            let frames = await pending
            Assert.Equal(2, frames.Count)
            Assert.Equal("{}", Encoding.UTF8.GetString(frames[0].Body.ToArray()))
            Assert.Equal("[]", Encoding.UTF8.GetString(frames[1].Body.ToArray()))
            Assert.True(MemoryMarshal.TryGetArray[uint8](frames[0].Body, out let backing))
            Assert.Equal(frames[0].Body.Length, backing.Array!!.Length)
            let firstWireLength = framing == FramingKind.ContentLength ? int64("Content-Length: +2\r\n\r\n{}".Length) : 2L
            Assert.Equal(firstWireLength, frames[0].WireLength)
        } finally {
            pipe.Writer.Complete()
            pipe.Reader.Complete()
        }
    }

    @Theory
    @InlineData(" \r", false)
    @InlineData("  \r", true)
    public async func CompletedNdjsonWhitespaceTailHonorsTheLineLimit(tail string, overCap bool) Task {
        let pipe = Pipe()
        try {
            let _ = await pipe.Writer.WriteAsync(ReadOnlyMemory[uint8](Encoding.UTF8.GetBytes(tail)))
            pipe.Writer.Complete()
            let result = await NdjsonCodec(pipe.Reader, 2).ReadNextAsync(CancellationToken.None)
            if overCap {
                Assert.Contains("byte limit", Assert.IsType[FatalError](result).Message)
            } else {
                Assert.IsType[EndOfStream](result)
            }
        } finally {
            pipe.Reader.Complete()
            pipe.Writer.Complete()
        }
    }

    @Fact
    public async func LimitsAndEofPreserveFrameBoundaries() Task {
        Assert.Equal(256 * 1024 * 1024, Limits.MaxNdjsonLineBytes)
        let prefix = "Content-Length: 2\r\nX: "
        let exactHeader = prefix + String('x', Limits.MaxHeaderBlockBytes - prefix.Length - 4) + "\r\n\r\n"
        using let valid = MemoryStream(Encoding.ASCII.GetBytes(exactHeader + "{}"))
        using let over = MemoryStream(Encoding.ASCII.GetBytes(prefix + String('x', 65 * 1024 - prefix.Length)))
        let goodReader = PipeReader.Create(valid)
        let badReader = PipeReader.Create(over)
        let rowReader = PipeReader.Create(MemoryStream(Encoding.UTF8.GetBytes("{}\r\nxxx")))
        try {
            Assert.IsType[Frame](await ContentLengthCodec(goodReader).ReadNextAsync(CancellationToken.None))
            let invalid = ContentLengthCodec(badReader)
            Assert.Contains("64 KiB", Assert.IsType[FatalError](await invalid.ReadNextAsync(CancellationToken.None)).Message)
            Assert.IsType[Faulted](await invalid.ReadNextAsync(CancellationToken.None))

            let ndjson = NdjsonCodec(rowReader, 2)
            Assert.Equal(2L, Assert.IsType[Frame](await ndjson.ReadNextAsync(CancellationToken.None)).WireLength)
            Assert.IsType[FatalError](await ndjson.ReadNextAsync(CancellationToken.None))
            Assert.IsType[Faulted](await ndjson.ReadNextAsync(CancellationToken.None))
        } finally {
            goodReader.Complete()
            badReader.Complete()
            rowReader.Complete()
        }
    }

    @Fact
    public func NdjsonWriterPreservesUnicodeAndExactNumbersWithoutRawLineSeparators() {
        let pipe = Pipe()
        let codec = NdjsonCodec(pipe.Reader)
        let random = Random(20261217)
        let separator = char(0x2028).ToString()
        let paragraph = char(0x2029).ToString()
        try {
            for attempt in 0 ... 256 {
                let text = StringBuilder()
                for index in 0 ... random.Next(1, 100) {
                    switch random.Next(4) {
                        case 0 { let _ = text.Append(char(random.Next(32))) }
                        case 1 { let _ = text.Append(char(random.Next(32, 127))) }
                        case 2 { let _ = text.Append(char(random.Next(0x4e00, 0x4fff))) }
                        default { let _ = text.Append(char.ConvertFromUtf32(random.Next(0x1f300, 0x1f64f))) }
                    }
                }
                let suffix = text.ToString()
                let input = "{\r\n \"s\" : \"" + separator + paragraph + JsonEncodedText.Encode(suffix).ToString() +
                            "\", \n \"n\" : 1152921504606846976 }"
                let output = Encoding.UTF8.GetString(codec.Encode(ReadOnlyMemory[uint8](Encoding.UTF8.GetBytes(input))).ToArray())
                Assert.EndsWith("\n", output)
                let row = output.Substring(0, output.Length - 1)
                Assert.DoesNotContain("\r", row)
                Assert.DoesNotContain("\n", row)
                Assert.DoesNotContain(separator, row)
                Assert.DoesNotContain(paragraph, row)
                Assert.Contains("\\u2028\\u2029", row)
                using let json = JsonDocument.Parse(row)
                Assert.Equal(separator + paragraph + suffix, json.RootElement.GetProperty("s").GetString())
                Assert.Equal(1152921504606846976L, json.RootElement.GetProperty("n").GetInt64())
            }
        } finally {
            pipe.Reader.Complete()
            pipe.Writer.Complete()
        }
    }

    @Fact
    public func RetainedBudgetChargesOnceAndReleaseIsIdempotent() {
        let budget = RetainedBytesBudget(Limits.RetainedRequestOverheadBytes + 42)
        let lease = budget.TryReserve(42L)!!
        Assert.Null(budget.TryReserve(0L))
        Assert.Null(budget.TryReserve(int64.MaxValue))
        lease.Dispose()
        using let next = budget.TryReserve(3L)!!
        lease.Dispose()
        Assert.Equal(int64(Limits.RetainedRequestOverheadBytes + 3), budget.RetainedBytes)
    }

    private async func ReadFrames(codec IFrameCodec) Task[List[Frame]] {
        let frames = List[Frame]()
        for {
            let result = await codec.ReadNextAsync(CancellationToken.None)
            if result is EndOfStream { return frames }
            frames.Add(Assert.IsType[Frame](result))
        }
    }

    private func ReadVectors() JsonDocument ->
        JsonDocument.Parse(File.ReadAllText(Path.Combine(AppContext.BaseDirectory, "framing-vectors.json")))

    private func ReadBytes(value JsonElement, property string) []uint8 {
        if value.TryGetProperty(property + "Hex", out let hex) { return Convert.FromHexString(hex.GetString()!!) }
        return Encoding.UTF8.GetBytes(value.GetProperty(property).GetString()!!)
    }

    private func ReadFraming(value JsonElement) FramingKind {
        Assert.True(FramingSelector.TryParse(value.GetProperty("framing").GetString(), out let kind))
        return kind
    }
}
