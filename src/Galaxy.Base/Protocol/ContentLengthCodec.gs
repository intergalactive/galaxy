package Galaxy.Base.Protocol

import System
import System.Buffers
import System.Globalization
import System.IO.Pipelines
import System.Text
import System.Threading
import System.Threading.Tasks
import Galaxy.Base.Strings

public class ContentLengthCodec : IFrameCodec {
    private let reader PipeFrameReader
    private let header FrameBuffer = FrameBuffer()
    private let body FrameBuffer = FrameBuffer()
    private let maxBodyBytes int64
    private let admission IFrameAdmission?
    private var lineLength int32
    private var sawCr bool
    private var bodyLength int64 = -1L
    private var remainingBody int64
    private var bufferBody bool
    private var headerLength int32
    private var bodyEncoding FrameEncoding

    public convenience init(input PipeReader, maxBodyBytes int32 = int32.MaxValue) {
        init(input, nil, maxBodyBytes)
    }

    public init(input PipeReader, admission IFrameAdmission?, maxBodyBytes int64 = int64.MaxValue) {
        if maxBodyBytes < 0 { throw ArgumentOutOfRangeException(nameof(maxBodyBytes)) }
        this.maxBodyBytes = maxBodyBytes
        this.admission = admission
        reader = PipeFrameReader(input, Read)
    }

    public func ReadNextAsync(cancellationToken CancellationToken) ValueTask[FrameReadResult] ->
        reader.ReadNextAsync(cancellationToken)

    public func Encode(body ReadOnlyMemory[uint8]) ReadOnlyMemory[uint8] -> Encode(body, FrameEncoding.Json)

    public func Encode(body ReadOnlyMemory[uint8], encoding FrameEncoding) ReadOnlyMemory[uint8] {
        let suffix = switch encoding {
            case FrameEncoding.Json: "\r\n\r\n"
            case FrameEncoding.MessagePack: "\r\nContent-Type: application/msgpack\r\n\r\n"
            default: throw ArgumentOutOfRangeException(nameof(encoding))
        }
        let prefix = Encoding.ASCII.GetBytes("Content-Length: " + body.Length.ToString(CultureInfo.InvariantCulture) + suffix)
        let length = prefix.Length + body.Length
        let frame = [length]uint8
        prefix.CopyTo(frame, 0)
        body.Span.CopyTo(frame.AsSpan(prefix.Length))
        return ReadOnlyMemory[uint8](frame)
    }

    private func Read(buffer ReadOnlySequence[uint8], completed bool) FrameProbe {
        let scan = admission as IFrameScanAdmission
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
            bufferBody = if scan != nil { scan.StartBody(bodyEncoding, bodyLength) } else {
                admission?.TryBuffer(bodyEncoding, int64(headerLength) + bodyLength) ?? true
            }
            if bufferBody && bodyLength > int32.MaxValue {
                return Fail("Content-Length exceeds the decoder's body limit.")
            }
        }

        let unread = buffer.Length - scanned
        if completed && unread < remainingBody { return Fail("Unexpected end of stream in the Content-Length body.") }
        let available = Math.Min(Math.Min(remainingBody, unread),
            bufferBody && scan == nil ? int64.MaxValue : int64(Limits.StdioReadChunkBytes))
        let chunk = buffer.Slice(scanned, available)
        remainingBody -= available
        let wireLength = int64(headerLength) + bodyLength
        if scan != nil {
            bufferBody = scan.KeepChunk(chunk, wireLength, remainingBody == 0)
            if !bufferBody { body.Reset() }
        } else if !bufferBody {
            admission!!.OnDrainedChunk(chunk, remainingBody == 0)
        }
        if bufferBody {
            let maximum = Math.Min(bodyLength, int64(int32.MaxValue))
            if available > maximum - body.Length { return Fail("Content-Length exceeds the decoder's body limit.") }
            body.Append(chunk, int32(maximum))
        }
        if remainingBody == 0 {
            let result FrameReadResult = bufferBody ?
                Frame(body.Take(int32(bodyLength)), bodyEncoding, wireLength) : DrainedFrame{}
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
                if bodyLength < 0 || bodyLength > int64.MaxValue - int64(headerLength) { return "Invalid Content-Length header." }
                if bodyLength > maxBodyBytes { return "Content-Length exceeds the decoder's body limit." }
            } else if string.Equals(name, "Content-Type", StringComparison.OrdinalIgnoreCase) {
                if value == "application/msgpack" {
                    bodyEncoding = FrameEncoding.MessagePack
                } else if value != "application/json" && value != "application/vscode-jsonrpc; charset=utf-8" {
                    return InterfaceStrings.Format(StringKeys.S02_008, []StringSlot{StringSlot("value", value)})
                }
                if seenType { return "Duplicate Content-Type header." }
                seenType = true
            }
        }
        if bodyLength < 0 { return "Missing Content-Length header." }
        return nil
    }

    private func ParseLength(value string) int64 {
        var index = 0
        if value.Length > 0 && value[0] == '+' { index = 1 }
        let first = index
        var length = 0L
        while index < value.Length && value[index] >= '0' && value[index] <= '9' {
            let digit = int64(value[index]) - int64('0')
            if length > (int64.MaxValue - digit) / 10L { return -1L }
            length = length * 10 + digit
            index += 1
        }
        return index == first ? -1L : length
    }

    private func Fail(message string) FrameProbe {
        header.Reset()
        body.Reset()
        return FrameProbe(0L, FatalError(message))
    }
}
