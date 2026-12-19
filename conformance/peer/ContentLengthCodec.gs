package Galaxy.Conformance.Peer

import Galaxy.Conformance.Patterns
import System
import System.Globalization
import System.IO
import System.Text
import System.Text.Json
import System.Threading
import System.Threading.Tasks

// Minimal test-only Content-Length JSON-RPC codec until P02.02 shared framing replaces it.
public shared class PeerJson {
    public const MaxJsonDepth int32 = 1100

    public func Parse(text string) JsonElement {
        return ConformanceJson.Parse(text, MaxJsonDepth)
    }

    public func ParseBytes(bytes []uint8) JsonElement {
        return ConformanceJson.ParseBytes(bytes, MaxJsonDepth)
    }

    public func SerializeBytes(value JsonElement) []uint8 -> SerializeFrameBytes(value, nil)

    internal func SerializeFrameBytes(value JsonElement, rawId string?) []uint8 {
        using let stream = MemoryStream()
        using let writer = Utf8JsonWriter(stream, JsonWriterOptions{MaxDepth: MaxJsonDepth})
        if let originalId = rawId {
            writer.WriteStartObject()
            for property in value.EnumerateObject() {
                if property.NameEquals("id") {
                    writer.WritePropertyName("id")
                    // This token came from a parsed and validated inbound request.
                    writer.WriteRawValue(originalId, skipInputValidation: true)
                } else {
                    property.WriteTo(writer)
                }
            }
            writer.WriteEndObject()
        } else {
            value.WriteTo(writer)
        }
        writer.Flush()
        return stream.ToArray()
    }
}

// Minimal test-only Content-Length frame reader until P02.02 shared framing replaces it.
public class ContentLengthReader {
    public const MaxHeaderBytes int32 = 65536
    // Test-only body cap until P02.02 shared framing replaces this codec; prevents multi-GB allocations from bogus headers.
    public const MaxBodyBytes int32 = 16 * 1024 * 1024
    private let read Func[[]uint8, int32, int32, CancellationToken, Task[int32]]
    private let buffer []uint8 = [8192]uint8
    private var offset int32 = 0
    private var count int32 = 0

    public init(stream Stream) {
        this.read = (bytes, start, size, token) -> stream.ReadAsync(bytes, start, size, token)
    }

    internal init(read Func[[]uint8, int32, int32, CancellationToken, Task[int32]]) {
        this.read = read
    }

    // Returns Undefined on clean EOF at a frame boundary; throws InvalidDataException on framing errors.
    public async func ReadFrameAsync(token CancellationToken) Task[JsonElement] {
        let (frame, _) = await ReadWireFrameAsync(token)
        return frame
    }

    internal async func ReadWireFrameAsync(token CancellationToken) Task[(JsonElement, string?)] {
        let headerStream = MemoryStream()
        var crlfState = 0
        while true {
            let b = await ReadByteAsync(token)
            if b < 0 {
                if headerStream.Length == 0 {
                    return (JsonElement(), nil)
                }
                throw InvalidDataException("unexpected EOF in Content-Length header block")
            }
            if headerStream.Length >= MaxHeaderBytes {
                throw InvalidDataException("Content-Length header block exceeded $MaxHeaderBytes bytes")
            }
            let value = uint8(b)
            headerStream.WriteByte(value)
            if crlfState == 0 && value == 13 {
                crlfState = 1
            } else if crlfState == 1 && value == 10 {
                crlfState = 2
            } else if crlfState == 2 && value == 13 {
                crlfState = 3
            } else if crlfState == 3 && value == 10 {
                break
            } else if value == 13 {
                crlfState = 1
            } else {
                crlfState = 0
            }
        }

        let headerBytes = headerStream.ToArray()
        let headerText = Encoding.ASCII.GetString(headerBytes, 0, headerBytes.Length - 4)
        let contentLength = ParseHeaders(headerText)
        if contentLength > MaxBodyBytes {
            throw InvalidDataException("Content-Length $contentLength exceeds test-only maximum body size of $MaxBodyBytes bytes")
        }
        // Read incrementally in bounded chunks so a large declared length on a truncated stream never pre-allocates huge memory.
        let bodyStream = MemoryStream(Math.Min(contentLength, 8192))
        let chunk = [Math.Min(contentLength, 8192)]uint8
        var filled = 0
        while filled < contentLength {
            let toRead = Math.Min(chunk.Length, contentLength - filled)
            let read = await ReadChunkAsync(chunk, 0, toRead, token)
            if read == 0 {
                throw InvalidDataException("unexpected EOF in Content-Length body (expected $contentLength bytes, got $filled)")
            }
            bodyStream.Write(chunk, 0, read)
            filled += read
        }
        try {
            return ConformanceJson.ParseWire(bodyStream.ToArray(), PeerJson.MaxJsonDepth)
        } catch (e Exception) {
            throw InvalidDataException("invalid JSON frame body: ${e.Message}", e)
        }
    }

    private func ParseHeaders(headerText string) int32 {
        var contentLength int32 = -1
        let lines = headerText.Split("\r\n")
        for line in lines {
            if line.Length == 0 {
                throw InvalidDataException("empty header line in Content-Length block")
            }
            let colon = line.IndexOf(':')
            if colon <= 0 {
                throw InvalidDataException("malformed header line without colon")
            }
            let name = line.Substring(0, colon).Trim()
            let rawValue = line.Substring(colon + 1).Trim()
            if string.Equals(name, "Content-Length", StringComparison.OrdinalIgnoreCase) {
                let parsed = ParseContentLengthValue(rawValue)
                if contentLength >= 0 && contentLength != parsed {
                    throw InvalidDataException("conflicting duplicate Content-Length headers")
                }
                contentLength = parsed
            } else if string.Equals(name, "Content-Type", StringComparison.OrdinalIgnoreCase) {
                ValidateContentType(rawValue)
            }
        }
        if contentLength < 0 {
            throw InvalidDataException("missing Content-Length header")
        }
        return contentLength
    }

    private func ParseContentLengthValue(raw string) int32 {
        if raw.Length == 0 {
            throw InvalidDataException("empty Content-Length value")
        }
        var start = 0
        if raw[0] == '+' {
            start = 1
        } else if raw[0] == '-' {
            throw InvalidDataException("negative Content-Length value")
        }
        var end = start
        while end < raw.Length && raw[end] >= '0' && raw[end] <= '9' {
            end++
        }
        if end == start {
            throw InvalidDataException("non-numeric Content-Length value '$raw'")
        }
        let digits = raw.Substring(start, end - start)
        if !int32.TryParse(digits, NumberStyles.None, CultureInfo.InvariantCulture, out let value) || value < 0 {
            throw InvalidDataException("Content-Length out of range '$raw'")
        }
        return value
    }

    private func ValidateContentType(raw string) {
        if string.Equals(raw, "application/json", StringComparison.OrdinalIgnoreCase) ||
           string.Equals(raw, "application/vscode-jsonrpc; charset=utf-8", StringComparison.OrdinalIgnoreCase) ||
           string.Equals(raw, "application/vscode-jsonrpc; charset=utf8", StringComparison.OrdinalIgnoreCase) {
            return
        }
        throw InvalidDataException("unsupported Content-Type '$raw'")
    }

    private async func ReadByteAsync(token CancellationToken) Task[int32] {
        if offset >= count {
            count = await read(buffer, 0, buffer.Length, token)
            offset = 0
            if count == 0 {
                return -1
            }
        }
        let value = int32(buffer[offset])
        offset++
        return value
    }

    private async func ReadChunkAsync(dest []uint8, destOffset int32, needed int32, token CancellationToken) Task[int32] {
        if offset < count {
            let take = Math.Min(needed, count - offset)
            Buffer.BlockCopy(buffer, offset, dest, destOffset, take)
            offset += take
            return take
        }
        return await read(dest, destOffset, needed, token)
    }
}

// Minimal test-only Content-Length frame writer until P02.02 shared framing replaces it.
public class ContentLengthWriter {
    private let stream Stream
    private let gate SemaphoreSlim = SemaphoreSlim(1, 1)

    public init(stream Stream) {
        this.stream = stream
    }

    public func WriteFrameAsync(frame JsonElement, token CancellationToken) Task {
        return WriteWireFrameAsync(frame, nil, token)
    }

    internal func WriteWireFrameAsync(frame JsonElement, rawId string?, token CancellationToken) Task {
        let body = PeerJson.SerializeFrameBytes(frame, rawId)
        let header = Encoding.ASCII.GetBytes("Content-Length: ${body.Length.ToString(CultureInfo.InvariantCulture)}\r\n\r\n")
        return WriteUnderGateAsync(header, body, token)
    }

    public func WriteRawLineAsync(text string, token CancellationToken) Task {
        let bytes = UTF8Encoding(false, true).GetBytes(text + "\n")
        return WriteUnderGateAsync(bytes, Array.Empty[uint8](), token)
    }

    public func FlushAsync(token CancellationToken) Task {
        return WriteUnderGateAsync(Array.Empty[uint8](), Array.Empty[uint8](), token)
    }

    private async func WriteUnderGateAsync(first []uint8, second []uint8, token CancellationToken) Task {
        await gate.WaitAsync(token)
        try {
            await WriteBuffersAsync(first, second, token)
        } finally {
            let _ = gate.Release()
        }
    }

    private async func WriteBuffersAsync(first []uint8, second []uint8, token CancellationToken) Task {
        if first.Length > 0 {
            await stream.WriteAsync(first, 0, first.Length, token)
        }
        if second.Length > 0 {
            await stream.WriteAsync(second, 0, second.Length, token)
        }
        await stream.FlushAsync(token)
    }
}
