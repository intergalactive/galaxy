package Galaxy.Base.Protocol

import System
import System.Buffers
import System.Globalization
import System.IO.Pipelines
import System.Text
import System.Threading
import System.Threading.Tasks

public class ContentLengthCodec : IFrameCodec {
    private let reader PipeFrameReader
    private let header FrameBuffer = FrameBuffer()
    private let body FrameBuffer = FrameBuffer()
    private let maxBodyBytes int32
    private let admission IContentLengthAdmission?
    private var lineLength int32
    private var sawCr bool
    private var bodyLength int32 = -1
    private var remainingBody int32
    private var bufferBody bool
    private var headerLength int32
    private var bodyEncoding FrameEncoding

    public convenience init(input PipeReader, maxBodyBytes int32 = int32.MaxValue) {
        init(input, nil, maxBodyBytes)
    }

    public init(input PipeReader, admission IContentLengthAdmission?, maxBodyBytes int32 = int32.MaxValue) {
        if maxBodyBytes < 0 { throw ArgumentOutOfRangeException(nameof(maxBodyBytes)) }
        this.maxBodyBytes = maxBodyBytes
        this.admission = admission
        reader = PipeFrameReader(input, Read)
    }

    public func ReadNextAsync(cancellationToken CancellationToken) ValueTask[FrameReadResult] ->
        reader.ReadNextAsync(cancellationToken)

    public func Encode(body ReadOnlyMemory[uint8]) ReadOnlyMemory[uint8] {
        let prefix = Encoding.ASCII.GetBytes("Content-Length: " + body.Length.ToString(CultureInfo.InvariantCulture) + "\r\n\r\n")
        let length = prefix.Length + body.Length
        let frame = [length]uint8
        prefix.CopyTo(frame, 0)
        body.Span.CopyTo(frame.AsSpan(prefix.Length))
        return ReadOnlyMemory[uint8](frame)
    }

    private func Read(buffer ReadOnlySequence[uint8], completed bool) FrameProbe {
        var scanned int64 = 0L
        if bodyLength < 0 {
            var found = false
            for segment in buffer {
                let bytes = segment.Span
                for i in 0 ... bytes.Length {
                    let value = bytes[i]
                    scanned += 1L
                    if header.Length + scanned > Limits.MaxHeaderBlockBytes {
                        return Fail("Content-Length header block exceeds 64 KiB.")
                    }
                    if sawCr {
                        if value != 10 { return Fail("Expected CRLF in the header block.") }
                        sawCr = false
                        if lineLength == 0 {
                            found = true
                            break
                        }
                        lineLength = 0
                    } else if value == 13 {
                        sawCr = true
                    } else if value == 10 {
                        return Fail("Expected CRLF in the header block.")
                    } else {
                        lineLength += 1
                    }
                }
                if found { break }
            }
            if !found {
                if completed {
                    if header.Length == 0 && buffer.IsEmpty { return FrameProbe(0L, EndOfStream{}) }
                    return Fail("Unexpected end of stream in the Content-Length header block.")
                }
                header.Append(buffer, Limits.MaxHeaderBlockBytes)
                return FrameProbe(buffer.Length, nil)
            }
            header.Append(buffer.Slice(0L, scanned), Limits.MaxHeaderBlockBytes)
            let error = ParseHeader()
            if let message = error { return Fail(message) }
            remainingBody = bodyLength
            bufferBody = admission?.TryBuffer(bodyEncoding, int64(headerLength) + bodyLength) ?? true
        }

        let unread = buffer.Length - scanned
        if completed && unread < remainingBody { return Fail("Unexpected end of stream in the Content-Length body.") }
        let available = Math.Min(Math.Min(int64(remainingBody), unread),
            bufferBody ? int64.MaxValue : int64(Limits.StdioReadChunkBytes))
        let chunk = buffer.Slice(scanned, available)
        remainingBody -= int32(available)
        if bufferBody {
            body.Append(chunk, bodyLength)
        } else {
            admission!!.OnDrainedChunk(chunk, remainingBody == 0)
        }
        if remainingBody == 0 {
            let wireLength = int64(headerLength) + bodyLength
            let result FrameReadResult = bufferBody ?
                Frame(body.Take(bodyLength), bodyEncoding, wireLength) : DrainedFrame{}
            bodyLength = -1
            return FrameProbe(scanned + available, result)
        }
        return FrameProbe(scanned + available, nil)
    }

    private func ParseHeader() string? {
        headerLength = header.Length
        let text = Encoding.UTF8.GetString(header.Take(headerLength).ToArray())
        let lines = text.Split([]string{"\r\n"}, StringSplitOptions.None)
        var seenType = false
        bodyEncoding = FrameEncoding.Json
        for i in 0 ... lines.Length - 2 {
            let line = lines[i]
            let colon = line.IndexOf(':')
            if colon <= 0 { return "Expected a header name and ':' in the Content-Length header block." }
            let name = line.Substring(0, colon)
            let value = line.Substring(colon + 1).Trim()
            if string.Equals(name, "Content-Length", StringComparison.OrdinalIgnoreCase) {
                if bodyLength >= 0 { return "Duplicate Content-Length header." }
                bodyLength = ParseLength(value)
                if bodyLength < 0 { return "Invalid Content-Length header." }
                if bodyLength > maxBodyBytes { return "Content-Length exceeds the decoder's body limit." }
            } else if string.Equals(name, "Content-Type", StringComparison.OrdinalIgnoreCase) {
                if value == "application/msgpack" {
                    bodyEncoding = FrameEncoding.MessagePack
                } else if value != "application/json" && value != "application/vscode-jsonrpc; charset=utf-8" {
                    return "Unsupported Content-Type '$value'; expected application/json, application/vscode-jsonrpc; charset=utf-8 or application/msgpack"
                }
                if seenType { return "Duplicate Content-Type header." }
                seenType = true
            }
        }
        if bodyLength < 0 { return "Missing Content-Length header." }
        return nil
    }

    private func ParseLength(value string) int32 {
        var index = 0
        if value.Length > 0 && value[0] == '+' { index = 1 }
        let first = index
        var length = 0
        while index < value.Length && value[index] >= '0' && value[index] <= '9' {
            let digit = int32(value[index]) - int32('0')
            if length > (int32.MaxValue - digit) / 10 { return -1 }
            length = length * 10 + digit
            index += 1
        }
        return index == first ? -1 : length
    }

    private func Fail(message string) FrameProbe {
        header.Reset()
        body.Reset()
        return FrameProbe(0L, FatalError(message))
    }
}
