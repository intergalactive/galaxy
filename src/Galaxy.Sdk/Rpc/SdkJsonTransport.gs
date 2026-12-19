package Galaxy.Sdk

import Galaxy.Base.Protocol
import System
import System.IO
import System.IO.Pipelines
import System.Runtime.InteropServices
import System.Text
import System.Text.Json
import System.Text.Json.Serialization
import System.Threading
import System.Threading.Tasks

// The caller owns pipe completion and serializes calls on each side.
internal class SdkJsonTransport {
    private let codec IFrameCodec
    private let output PipeWriter
    private let framing FramingKind
    private let decodeBody Func[ReadOnlyMemory[uint8], JsonElement]?
    private let maxOutboundBodyBytes int32

    internal init(input PipeReader, output PipeWriter, framing FramingKind,
                  decodeBody Func[ReadOnlyMemory[uint8], JsonElement]? = nil,
                  maxOutboundBodyBytes int32 = Limits.MaxContentLengthBodyBytes) {
        codec = FramingSelector.Create(framing, input)
        this.output = output ?? throw ArgumentNullException(nameof(output))
        this.framing = framing
        this.decodeBody = decodeBody
        this.maxOutboundBodyBytes = maxOutboundBodyBytes
    }

    internal async func ReadAsync(cancellationToken CancellationToken,
                                  onConsumedNdjsonError Action? = nil) ValueTask[JsonElement?] {
        for {
            let frame = await codec.ReadNextAsync(cancellationToken).ConfigureAwait(false)
            switch frame {
                case message is Frame {
                    if message.Encoding != FrameEncoding.Json {
                        throw GalaxyProtocolException("The SDK only accepts JSON frames.")
                    }
                    try { return Decode(message.Body) }
                    catch (JsonException) {
                        if framing != FramingKind.Ndjson || onConsumedNdjsonError == nil { rethrow }
                        onConsumedNdjsonError.Invoke()
                    }
                }
                case _ is EndOfStream { return nil }
                default {
                    var inner Exception? = nil
                    if let fatal = frame as FatalError { inner = InvalidDataException(SafeFramingReason(fatal.Message)) }
                    throw GalaxyProtocolException("The SDK could not read a complete JSON frame.", inner)
                }
            }
        }
    }

    internal func WriteAsync(value JsonElement, cancellationToken CancellationToken) ValueTask[FlushResult] {
        let bytes = JsonSerializer.SerializeToUtf8Bytes(value, SdkJsonContext.Outgoing.JsonElement)
        return WriteJsonAsync(bytes, cancellationToken)
    }

    // The ordered writer serializes under the outgoing depth policy before committing bytes.
    internal func WriteJsonAsync(bytes []uint8, cancellationToken CancellationToken) ValueTask[FlushResult] ->
        WriteFrameAsync(PrepareFrame(bytes), cancellationToken)

    internal func PrepareFrame(bytes []uint8) ReadOnlyMemory[uint8] {
        if framing == FramingKind.ContentLength && bytes.Length > maxOutboundBodyBytes {
            throw JsonException("The SDK JSON message exceeds the body byte limit.")
        }
        return codec.Encode(ReadOnlyMemory[uint8](bytes))
    }

    internal func WriteFrameAsync(frame ReadOnlyMemory[uint8], cancellationToken CancellationToken) ValueTask[FlushResult] ->
        output.WriteAsync(frame, cancellationToken)

    private func Decode(body ReadOnlyMemory[uint8]) JsonElement {
        ValidateUtf8(body)
        if let decoder = decodeBody { return decoder.Invoke(body) }
        return JsonSerializer.Deserialize(body.Span, SdkJsonContext.Incoming.JsonElement)
    }

    shared {
        private let strictUtf8 UTF8Encoding = UTF8Encoding(false, true)
        private let safeFramingReasons []string = []string{
            "Content-Length header block exceeds 64 KiB.",
            "Expected CRLF in the header block.",
            "Unexpected end of stream in the Content-Length header block.",
            "Content-Length exceeds the decoder's body limit.",
            "Unexpected end of stream in the Content-Length body.",
            "Expected a header name and ':' in the Content-Length header block.",
            "Duplicate Content-Length header.",
            "Invalid Content-Length header.",
            "Duplicate Content-Type header.",
            "Missing Content-Length header.",
            "Unexpected end of stream in an NDJSON line.",
            "NDJSON line exceeds the decoder's byte limit."
        }

        private func SafeFramingReason(message string) string {
            // The codec has no structured fault kind; never return its diagnostic verbatim.
            if message.StartsWith("Unsupported Content-Type '", StringComparison.Ordinal) {
                return "Unsupported Content-Type."
            }
            for reason in safeFramingReasons {
                if string.Equals(message, reason, StringComparison.Ordinal) { return reason }
            }
            return "Invalid framing."
        }

        internal func ValidateUtf8(body ReadOnlyMemory[uint8]) {
            // Both codecs return arrays. The portable overload validates without decoding a string.
            let bytes = MemoryMarshal.TryGetArray[uint8](body, out let segment) ?
                segment : ArraySegment[uint8](body.ToArray())
            try {
                let _ = strictUtf8.GetCharCount(bytes.Array!!, bytes.Offset, bytes.Count)
            } catch (DecoderFallbackException) {
                throw JsonException("The SDK JSON frame is not valid UTF-8.")
            }
        }
    }
}

@JsonSerializable(typeof(JsonElement))
@JsonSerializable(typeof(SdkOutboundRequest))
@JsonSerializable(typeof(SdkOutboundCancellation))
@JsonSerializable(typeof(SdkCallbackReply))
internal partial class SdkJsonContext : JsonSerializerContext {
    shared {
        internal let Incoming SdkJsonContext = Create(Limits.MaxJsonNestingDepth)
        internal let Outgoing SdkJsonContext = Create(64)

        private func Create(maxDepth int32) SdkJsonContext {
            let options = JsonSerializerOptions()
            options.MaxDepth = maxDepth
            return SdkJsonContext(options)
        }
    }
}
