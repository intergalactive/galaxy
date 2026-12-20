package Galaxy.Base.Protocol

import System
import System.Buffers
import System.IO
import System.IO.Pipelines
import System.Text
import System.Threading
import System.Threading.Tasks

public class NdjsonCodec : IFrameCodec {
    private let reader PipeFrameReader
    private let line FrameBuffer = FrameBuffer()
    private let maxLineBytes int32
    private let maxEncodedLineBytes int32
    private let admission IFrameScanAdmission?
    private var lineLength int64
    private var lastCr bool
    private var blank bool = true
    private var bomPrefix int32
    private var atStart bool = true
    shared {
        private let bom []uint8 = []uint8{0xef, 0xbb, 0xbf}
        private let escapedCr []uint8 = Encoding.ASCII.GetBytes("\\r")
        private let escapedLf []uint8 = Encoding.ASCII.GetBytes("\\n")
        private let escapedLineSeparator []uint8 = Encoding.ASCII.GetBytes("\\u2028")
        private let escapedParagraphSeparator []uint8 = Encoding.ASCII.GetBytes("\\u2029")
    }

    public convenience init(input PipeReader, maxLineBytes int32 = Limits.MaxNdjsonLineBytes) {
        init(input, nil, maxLineBytes)
    }

    internal init(input PipeReader, admission IFrameScanAdmission?, maxLineBytes int32,
                  maxEncodedLineBytes int32 = Limits.MaxNdjsonLineBytes) {
        if maxLineBytes < 0 || maxLineBytes == int32.MaxValue {
            throw ArgumentOutOfRangeException(nameof(maxLineBytes))
        }
        if maxEncodedLineBytes < 0 || maxEncodedLineBytes == int32.MaxValue {
            throw ArgumentOutOfRangeException(nameof(maxEncodedLineBytes))
        }
        this.maxLineBytes = maxLineBytes
        this.maxEncodedLineBytes = maxEncodedLineBytes
        this.admission = admission
        reader = PipeFrameReader(input, Read)
    }

    public func ReadNextAsync(cancellationToken CancellationToken) ValueTask[FrameReadResult] ->
        reader.ReadNextAsync(cancellationToken)

    public func Encode(body ReadOnlyMemory[uint8], encoding FrameEncoding) ReadOnlyMemory[uint8] {
        if encoding != FrameEncoding.Json { throw ArgumentOutOfRangeException(nameof(encoding)) }
        return Encode(body)
    }

    public func Encode(body ReadOnlyMemory[uint8]) ReadOnlyMemory[uint8] {
        // Make byte-level edits only: numeric lexemes, member order and existing
        // escapes (including surrogate escapes) belong to the supplied JSON.
        let json = body.Span
        let output = FrameBuffer()
        var insideString = false
        var escaped = false
        var run = 0
        var i = 0
        while i < json.Length {
            let value = json[i]
            var replacement ReadOnlyMemory[uint8]? = nil
            var length = 1
            if !insideString && IsWhitespace(value) {
                replacement = ReadOnlyMemory[uint8].Empty
            } else if value == 13 {
                replacement = ReadOnlyMemory[uint8](escapedCr)
            } else if value == 10 {
                replacement = ReadOnlyMemory[uint8](escapedLf)
            } else if value == 0xe2 && i <= json.Length - 3 && json[i + 1] == 0x80 &&
                      (json[i + 2] == 0xa8 || json[i + 2] == 0xa9) {
                replacement = ReadOnlyMemory[uint8](json[i + 2] == 0xa8 ? escapedLineSeparator : escapedParagraphSeparator)
                length = 3
            } else if !escaped && value == 34 {
                insideString = !insideString
            }
            if let bytes = replacement {
                AppendEncoded(output, json.Slice(run, i - run))
                AppendEncoded(output, bytes.Span)
                run = i + length
            }
            escaped = insideString && !escaped && value == 92
            i += length
        }
        AppendEncoded(output, json.Slice(run))
        output.AppendByte(10, maxEncodedLineBytes + 1)
        return output.Take(output.Length)
    }

    private func AppendEncoded(output FrameBuffer, bytes ReadOnlySpan[uint8]) {
        if bytes.Length > maxEncodedLineBytes - output.Length {
            throw InvalidDataException("NDJSON line exceeds the encoder's byte limit.")
        }
        output.AppendSpan(bytes, maxEncodedLineBytes + 1)
    }

    private func Read(buffer ReadOnlySequence[uint8], completed bool) FrameProbe {
        let prologue = atStart ? ReadPrologue(buffer) : 0L
        let remaining = buffer.Slice(prologue)
        // A trailing CR may be the first byte of CRLF. Look one further for LF
        // without scanning an oversized buffer supplied in a single read.
        let window = Math.Min(remaining.Length, int64(maxLineBytes) - lineLength + 2L)
        let scan = remaining.Slice(0L, window)
        let lf = scan.PositionOf(uint8(10))
        if let position = lf {
            let chunk = scan.Slice(0L, position)
            let rawLength = lineLength + chunk.Length
            let trailingCr = EndsWithCr(chunk)
            let length = rawLength - (trailingCr ? 1L : 0L)
            if length > maxLineBytes { return TooLong() }
            let kept = trailingCr && !chunk.IsEmpty ? chunk.Slice(0L, chunk.Length - 1L) : chunk
            let consumed = prologue + chunk.Length + 1L
            let isBlank = blank && IsBlank(kept)
            if isBlank {
                admission?.SkipFrame()
                ResetLine()
                return FrameProbe(consumed, nil)
            }
            var result FrameReadResult
            if admission != nil && !admission.KeepChunk(kept, length, true) {
                result = DrainedFrame{}
            } else {
                line.Append(kept, maxLineBytes + 1)
                result = Frame(line.Take(int32(length)), FrameEncoding.Json, length)
            }
            ResetLine()
            return FrameProbe(consumed, result)
        }

        let rawLength = lineLength + remaining.Length
        if rawLength > int64(maxLineBytes) + 1L || (rawLength > maxLineBytes && !EndsWithCr(remaining)) {
            return TooLong()
        }
        if completed {
            if rawLength > maxLineBytes { return TooLong() }
            if (!atStart || bomPrefix == 0) && blank && IsBlank(remaining) {
                admission?.SkipFrame()
                ResetLine()
                return FrameProbe(buffer.Length, EndOfStream{})
            }
            ResetLine()
            return FrameProbe(0L, FatalError("Unexpected end of stream in an NDJSON line."))
        }
        lastCr = EndsWithCr(remaining)
        lineLength = rawLength
        blank = blank && IsBlank(remaining)
        if admission != nil && !admission.KeepChunk(remaining, rawLength - (lastCr ? 1L : 0L), false) {
            line.Reset()
        } else {
            line.Append(remaining, maxLineBytes + 1)
        }
        return FrameProbe(buffer.Length, nil)
    }

    private func ReadPrologue(buffer ReadOnlySequence[uint8]) int64 {
        var consumed = 0L
        for segment in buffer {
            let bytes = segment.Span
            for i in 0 ... bytes.Length {
                if bytes[i] != bom[bomPrefix] {
                    atStart = false
                    for j in 0 ... bomPrefix { line.AppendByte(bom[j], Math.Max(2, maxLineBytes + 1)) }
                    if bomPrefix != 0 {
                        let prefix = ReadOnlySequence[uint8](ReadOnlyMemory[uint8](bom, 0, bomPrefix))
                        let _ = admission?.KeepChunk(prefix, bomPrefix, false)
                    }
                    lineLength = bomPrefix
                    blank = bomPrefix == 0
                    return consumed
                }
                consumed += 1L
                bomPrefix += 1
                if bomPrefix == bom.Length {
                    atStart = false
                    return consumed
                }
            }
        }
        return consumed
    }

    private func EndsWithCr(chunk ReadOnlySequence[uint8]) bool {
        if chunk.IsEmpty { return lastCr }
        for segment in chunk.Slice(chunk.Length - 1L) {
            if !segment.IsEmpty { return segment.Span[0] == 13 }
        }
        return false
    }

    private func IsBlank(bytes ReadOnlySequence[uint8]) bool {
        for segment in bytes {
            let span = segment.Span
            for i in 0 ... span.Length {
                if !IsWhitespace(span[i]) { return false }
            }
        }
        return true
    }

    private func IsWhitespace(value uint8) bool -> value == 32 || value == 9 || value == 13 || value == 10

    private func ResetLine() {
        line.Reset()
        lineLength = 0L
        lastCr = false
        blank = true
    }

    private func TooLong() FrameProbe {
        ResetLine()
        return FrameProbe(0L, FatalError("NDJSON line exceeds the decoder's byte limit."))
    }
}
