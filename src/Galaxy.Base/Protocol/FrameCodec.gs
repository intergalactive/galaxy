package Galaxy.Base.Protocol

import System
import System.Buffers
import System.IO.Pipelines
import System.Threading
import System.Threading.Tasks

public enum FramingKind { ContentLength, Ndjson }
public enum FrameEncoding { Json, MessagePack }

public enum FrameReadResult {
    Frame(Body ReadOnlyMemory[uint8], Encoding FrameEncoding, WireLength int64);
    DrainedFrame;
    FatalError(Message string);
    EndOfStream;
    Faulted
}

public interface IFrameEncoder {
    func Encode(body ReadOnlyMemory[uint8]) ReadOnlyMemory[uint8];
}

public interface IFrameCodec : IFrameEncoder {
    func Encode(body ReadOnlyMemory[uint8], encoding FrameEncoding) ReadOnlyMemory[uint8];
    // One consumer owns reads. The transport owner completes the PipeReader.
    func ReadNextAsync(cancellationToken CancellationToken) ValueTask[FrameReadResult];
}

public interface IFrameAdmission {
    func TryBuffer(encoding FrameEncoding, wireLength int64) bool;
    // Chunks borrow pipe memory and must not be retained by the consumer.
    func OnDrainedChunk(chunk ReadOnlySequence[uint8], isFinal bool);
}

internal interface IFrameScanAdmission : IFrameAdmission {
    func StartBody(encoding FrameEncoding, bodyLength int64) bool;
    // Scan the borrowed chunk before staging it. A false result drops the staged prefix.
    func KeepChunk(chunk ReadOnlySequence[uint8], wireLength int64, isFinal bool) bool;
    func SkipFrame();
}

public shared class FramingSelector {
    public func TryParse(value string?, out framing FramingKind) bool {
        framing = FramingKind.ContentLength
        if value == "ndjson" {
            framing = FramingKind.Ndjson
            return true
        }
        return value == "content-length"
    }

    public func Format(framing FramingKind) string {
        return switch framing {
            case FramingKind.ContentLength: "content-length"
            case FramingKind.Ndjson: "ndjson"
            default: throw ArgumentOutOfRangeException(nameof(framing))
        }
    }

    public func Create(framing FramingKind, input PipeReader) IFrameCodec {
        return switch framing {
            case FramingKind.ContentLength: ContentLengthCodec(input)
            case FramingKind.Ndjson: NdjsonCodec(input)
            default: throw ArgumentOutOfRangeException(nameof(framing))
        }
    }
}

internal data class FrameProbe(Consumed int64, Result FrameReadResult?)

internal class PipeFrameReader {
    private let input PipeReader
    private let probe Func[ReadOnlySequence[uint8], bool, FrameProbe]
    private var terminal FrameReadResult?

    internal init(input PipeReader, probe Func[ReadOnlySequence[uint8], bool, FrameProbe]) {
        if input == nil { throw ArgumentNullException(nameof(input)) }
        this.input = input
        this.probe = probe
    }

    internal async func ReadNextAsync(cancellationToken CancellationToken) ValueTask[FrameReadResult] {
        if let result = terminal { return result }
        for {
            let read = await input.ReadAsync(cancellationToken).ConfigureAwait(false)
            let buffer = read.Buffer
            var consumed = buffer.Start
            try {
                if read.IsCanceled { throw OperationCanceledException(cancellationToken) }
                let parsed = probe(buffer, read.IsCompleted)
                consumed = buffer.GetPosition(parsed.Consumed)
                if let result = parsed.Result {
                    switch result {
                        case _ is FatalError {
                            terminal = Faulted{}
                            consumed = buffer.End
                        }
                        case _ is EndOfStream { terminal = result }
                        default { }
                    }
                    return result
                }
            } finally {
                input.AdvanceTo(consumed)
            }
        }
    }
}

// Consuming the scanned prefix lets a producer under Pipe backpressure keep
// feeding a frame larger than the pipe's pause threshold.
internal class FrameBuffer {
    private var bytes []uint8 = Array.Empty[uint8]()
    private var count int32
    internal prop Length int32 -> count

    internal func Append(chunk ReadOnlySequence[uint8], maximum int32) {
        let length = int32(chunk.Length)
        if length == 0 { return }
        EnsureCapacity(count + length, maximum)
        chunk.CopyTo(bytes.AsSpan(count, length))
        count += length
    }

    internal func AppendByte(value uint8, maximum int32) {
        EnsureCapacity(count + 1, maximum)
        bytes[count] = value
        count += 1
    }

    internal func AppendSpan(chunk ReadOnlySpan[uint8], maximum int32) {
        if chunk.IsEmpty { return }
        EnsureCapacity(count + chunk.Length, maximum)
        chunk.CopyTo(bytes.AsSpan(count, chunk.Length))
        count += chunk.Length
    }

    internal func Take(length int32) ReadOnlyMemory[uint8] {
        if bytes.Length != length { Array.Resize(ref bytes, length) }
        let memory = ReadOnlyMemory[uint8](bytes)
        Reset()
        return memory
    }

    internal func Reset() {
        bytes = Array.Empty[uint8]()
        count = 0
    }

    private func EnsureCapacity(required int32, maximum int32) {
        if required <= bytes.Length { return }
        let capacity = int32(Math.Min(int64(maximum), Math.Max(int64(required), Math.Max(256L, 2L * int64(bytes.Length)))))
        Array.Resize(ref bytes, capacity)
    }
}
