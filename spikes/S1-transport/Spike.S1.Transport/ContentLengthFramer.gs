package Spike.S1.Transport

import System
import System.Buffers
import System.Globalization
import System.Text

public enum FrameReadStatus {
    NeedMoreData,
    FrameReady,
    ProtocolError
}

public data class FrameReadOutcome(
    Status FrameReadStatus,
    Remaining ReadOnlySequence[uint8],
    Payload ([]uint8)?,
    ErrorMessage string?
)

public shared class ContentLengthFramer {
    public const MaxHeaderBytes int32 = 65536
    public const MaxBodyBytes int32 = 16 * 1024 * 1024

    private let headerDelimiter []uint8 = []uint8{0x0D, 0x0A, 0x0D, 0x0A}
    private let crLfDelimiter []uint8 = []uint8{0x0D, 0x0A}

    // Synchronous framing helper so SequenceReader[uint8] (a ref struct) never crosses an await boundary.
    public func TryReadFrame(buffer ReadOnlySequence[uint8]) FrameReadOutcome {
        var reader = SequenceReader[uint8](buffer)
        var headerBlock ReadOnlySequence[uint8]
        if !reader.TryReadTo(out headerBlock, ReadOnlySpan[uint8](headerDelimiter), true) {
            if buffer.Length >= int64(MaxHeaderBytes) {
                return FrameReadOutcome(
                    FrameReadStatus.ProtocolError,
                    buffer,
                    nil,
                    "Header block exceeds $MaxHeaderBytes-byte limit without CRLFCRLF terminator."
                )
            }
            return FrameReadOutcome(FrameReadStatus.NeedMoreData, buffer, nil, nil)
        }

        let totalHeaderBytes = headerBlock.Length + int64(headerDelimiter.Length)
        if totalHeaderBytes > int64(MaxHeaderBytes) {
            return FrameReadOutcome(
                FrameReadStatus.ProtocolError,
                buffer,
                nil,
                "Header block ($totalHeaderBytes bytes) exceeds $MaxHeaderBytes-byte limit."
            )
        }

        if !TryParseContentLength(headerBlock, out let contentLength, out let parseError) {
            return FrameReadOutcome(FrameReadStatus.ProtocolError, buffer, nil, parseError)
        }

        if reader.Remaining < int64(contentLength) {
            return FrameReadOutcome(FrameReadStatus.NeedMoreData, buffer, nil, nil)
        }

        let payload = [contentLength]uint8
        if contentLength > 0 {
            let copied = reader.TryCopyTo(Span[uint8](payload))
            if !copied {
                return FrameReadOutcome(
                    FrameReadStatus.ProtocolError,
                    buffer,
                    nil,
                    "Failed to copy $contentLength-byte frame body from SequenceReader."
                )
            }
            reader.Advance(int64(contentLength))
        }

        let remaining = buffer.Slice(reader.Position)
        return FrameReadOutcome(FrameReadStatus.FrameReady, remaining, payload, nil)
    }

    private func TryParseContentLength(
        headerBlock ReadOnlySequence[uint8],
        out contentLength int32,
        out errorMessage string?
    ) bool {
        contentLength = 0
        errorMessage = nil

        var headerReader = SequenceReader[uint8](headerBlock)
        var foundContentLength = false
        var parsedLength int32 = 0

        while !headerReader.End {
            var lineSeq ReadOnlySequence[uint8]
            if !headerReader.TryReadTo(out lineSeq, ReadOnlySpan[uint8](crLfDelimiter), true) {
                lineSeq = headerReader.UnreadSequence
                headerReader.Advance(lineSeq.Length)
            }

            let lineText = DecodeAsciiOrUtf8(lineSeq)
            let colonIdx = lineText.IndexOf(':')
            if colonIdx <= 0 {
                errorMessage = "Malformed header line (missing header name or colon): '$lineText'."
                return false
            }

            let headerName = lineText.Substring(0, colonIdx).Trim()
            if headerName.Length == 0 {
                errorMessage = "Malformed header line with empty header name."
                return false
            }

            if string.Equals(headerName, "Content-Length", StringComparison.OrdinalIgnoreCase) {
                let valueText = lineText.Substring(colonIdx + 1).Trim()
                if !int32.TryParse(
                    valueText,
                    NumberStyles.None,
                    CultureInfo.InvariantCulture,
                    out let value
                ) {
                    errorMessage = "Invalid Content-Length value: '$valueText'."
                    return false
                }
                if value > MaxBodyBytes {
                    errorMessage = "Content-Length ($value) exceeds maximum body size ($MaxBodyBytes)."
                    return false
                }
                if foundContentLength && parsedLength != value {
                    errorMessage = "Conflicting duplicate Content-Length headers ($parsedLength vs $value)."
                    return false
                }
                foundContentLength = true
                parsedLength = value
            }
        }

        if !foundContentLength {
            errorMessage = "Missing required Content-Length header."
            return false
        }

        contentLength = parsedLength
        return true
    }

    private func DecodeAsciiOrUtf8(seq ReadOnlySequence[uint8]) string {
        if seq.Length == 0L {
            return ""
        }
        if seq.IsSingleSegment {
            return Encoding.UTF8.GetString(seq.FirstSpan)
        }
        let bytes = [int32(seq.Length)]uint8
        seq.CopyTo(Span[uint8](bytes))
        return Encoding.UTF8.GetString(bytes)
    }

    public func EncodeFrame(body []uint8) []uint8 {
        let headerText = "Content-Length: ${body.Length.ToString(CultureInfo.InvariantCulture)}\r\n\r\n"
        let headerBytes = Encoding.ASCII.GetBytes(headerText)
        let frame = [headerBytes.Length + body.Length]uint8
        Buffer.BlockCopy(headerBytes, 0, frame, 0, headerBytes.Length)
        if body.Length > 0 {
            Buffer.BlockCopy(body, 0, frame, headerBytes.Length, body.Length)
        }
        return frame
    }
}
