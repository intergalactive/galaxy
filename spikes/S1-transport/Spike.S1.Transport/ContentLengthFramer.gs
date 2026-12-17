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

public class ContentLengthFrameReader {
    private var pendingBodyLength int32 = -1
    private var headerScannedBytes int64 = 0L
    private var headerSearchBytes int64 = 0L
    private var headerParseCount int64 = 0L

    public prop HasPendingBody bool -> pendingBodyLength >= 0
    public prop PendingBodyLength int32 -> pendingBodyLength
    public prop HeaderSearchBytes int64 -> headerSearchBytes
    public prop HeaderParseCount int64 -> headerParseCount

    public func Reset() {
        pendingBodyLength = -1
        headerScannedBytes = 0L
    }

    // Synchronous stateful framing helper: consumes and parses each frame header once so
    // subsequent incomplete-body reads only wait for the remaining body bytes without
    // re-scanning or re-decoding the header, and SequenceReader[uint8] never crosses await.
    public func TryReadFrame(buffer ReadOnlySequence[uint8]) FrameReadOutcome {
        var current = buffer

        if pendingBodyLength < 0 {
            // The retained prefix may end with up to three bytes of CRLFCRLF.
            let scanOffset = Math.Max(0L, headerScannedBytes - 3L)
            let headerStatus = ContentLengthFramer.TryParseHeader(
                current,
                scanOffset,
                ref headerSearchBytes,
                out let contentLength,
                out let afterHeader,
                out let errorMessage,
                out let parsedHeader
            )
            headerScannedBytes = if headerStatus == FrameReadStatus.NeedMoreData { current.Length } else { 0L }
            if parsedHeader {
                headerParseCount += 1L
            }
            if headerStatus != FrameReadStatus.FrameReady {
                return FrameReadOutcome(headerStatus, current, nil, errorMessage)
            }

            pendingBodyLength = contentLength
            current = afterHeader
        }

        let needed = pendingBodyLength
        if current.Length < int64(needed) {
            return FrameReadOutcome(FrameReadStatus.NeedMoreData, current, nil, nil)
        }

        let payload = [needed]uint8
        if needed > 0 {
            current.Slice(0L, int64(needed)).CopyTo(Span[uint8](payload))
        }

        let remaining = current.Slice(int64(needed))
        pendingBodyLength = -1
        return FrameReadOutcome(FrameReadStatus.FrameReady, remaining, payload, nil)
    }
}

public shared class ContentLengthFramer {
    public const MaxHeaderBytes int32 = 65536
    public const MaxBodyBytes int32 = 16 * 1024 * 1024

    private const ContentLengthPrefix string = "Content-Length: "
    private const HeaderTerminator string = "\r\n\r\n"
    private let maxEncodedHeaderBytes int32 =
        ContentLengthPrefix.Length + MaxBodyBytes.ToString(CultureInfo.InvariantCulture).Length + HeaderTerminator.Length

    private let headerDelimiter []uint8 = []uint8{0x0D, 0x0A, 0x0D, 0x0A}
    private let crLfDelimiter []uint8 = []uint8{0x0D, 0x0A}

    internal prop MaxEncodedHeaderBytes int32 -> maxEncodedHeaderBytes

    // Stateless single-buffer framing helper for complete-frame callers; streaming PipeReader loops
    // should use ContentLengthFrameReader so headers are parsed only once across partial-body reads.
    public func TryReadFrame(buffer ReadOnlySequence[uint8]) FrameReadOutcome {
        let reader = ContentLengthFrameReader()
        let outcome = reader.TryReadFrame(buffer)
        if outcome.Status == FrameReadStatus.NeedMoreData {
            return FrameReadOutcome(FrameReadStatus.NeedMoreData, buffer, nil, nil)
        }
        return outcome
    }

    internal func TryParseHeader(
        buffer ReadOnlySequence[uint8],
        scanOffset int64,
        ref searchBytes int64,
        out contentLength int32,
        out afterHeader ReadOnlySequence[uint8],
        out errorMessage string?,
        out parsedHeader bool
    ) FrameReadStatus {
        contentLength = 0
        afterHeader = buffer
        errorMessage = nil
        parsedHeader = false

        let searchBuffer = buffer.Slice(scanOffset)
        var reader = SequenceReader[uint8](searchBuffer)
        var headerTail ReadOnlySequence[uint8]
        if !reader.TryReadTo(out headerTail, ReadOnlySpan[uint8](headerDelimiter), true) {
            searchBytes += searchBuffer.Length
            if buffer.Length >= int64(MaxHeaderBytes) {
                errorMessage = "Header block exceeds $MaxHeaderBytes-byte limit without CRLFCRLF terminator."
                return FrameReadStatus.ProtocolError
            }
            return FrameReadStatus.NeedMoreData
        }

        searchBytes += reader.Consumed
        let totalHeaderBytes = scanOffset + reader.Consumed
        if totalHeaderBytes > int64(MaxHeaderBytes) {
            errorMessage = "Header block ($totalHeaderBytes bytes) exceeds $MaxHeaderBytes-byte limit."
            return FrameReadStatus.ProtocolError
        }

        parsedHeader = true
        let headerBlock = buffer.Slice(0L, scanOffset + headerTail.Length)
        if !TryParseContentLength(headerBlock, out contentLength, out errorMessage) {
            return FrameReadStatus.ProtocolError
        }

        afterHeader = buffer.Slice(reader.Position)
        return FrameReadStatus.FrameReady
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
        let headerText = ContentLengthPrefix + body.Length.ToString(CultureInfo.InvariantCulture) + HeaderTerminator
        let headerBytes = Encoding.ASCII.GetBytes(headerText)
        let frame = [headerBytes.Length + body.Length]uint8
        Buffer.BlockCopy(headerBytes, 0, frame, 0, headerBytes.Length)
        if body.Length > 0 {
            Buffer.BlockCopy(body, 0, frame, headerBytes.Length, body.Length)
        }
        return frame
    }
}
