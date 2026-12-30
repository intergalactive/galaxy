package Galaxy.Runtime.Core

import Galaxy.Base.Protocol
import Galaxy.Base.Strings
import System
import System.Buffers
import System.IO
import System.Text
import System.Text.Encodings.Web
import System.Text.Json

internal data class PreparedSession(Scope SessionScope, Parameters JsonElement, WrappedResponseSchema bool = false)
internal data class SessionPreparationResult(Session PreparedSession?, Error RequestErrorEnvelope?)

internal shared class SessionPreparation {
    private let sendModes []string = []string{"enqueue", "immediate", "interrupt"}

    internal func ValidateBinding(method string, parameters JsonElement) (string?, RequestErrorEnvelope?) {
        if parameters.ValueKind != JsonValueKind.Object ||
            !parameters.TryGetProperty("sessionId", out let binding) || binding.ValueKind != JsonValueKind.String {
            let detail = InterfaceStrings.Format("SX-006", []StringSlot{StringSlot("method", method)})
            return (nil, RequestErrorFinalization.FromPlain(method, detail).Error)
        }
        let id = SessionId.ReadString(binding)
        return if SessionId.IsValid(id) { (id, nil) } else { (nil, InvalidId(method, DisplayLiteral(id))) }
    }

    // Owner-only requests carry the exact session that passed the ownership gate.
    internal func Prepare(request Request, publicId string, resolveSession Func[string, SessionScope?],
                          ownedSession SessionScope?, onPrepare Action?) SessionPreparationResult {
        onPrepare?.Invoke()
        let parameters = request.Message.Parameters ?? default(JsonElement)
        if (request.Method is "session.send" or "session.sendAndWait" or "session.sendMessages") &&
           parameters.TryGetProperty("mode", out let mode) && mode.ValueKind != JsonValueKind.Null {
            if mode.ValueKind != JsonValueKind.String || Array.IndexOf(sendModes, mode.GetString()!!) < 0 {
                return SessionPreparationResult(nil, RequestErrorFinalization.InvalidEnumValue("send mode", mode, sendModes))
            }
        }

        let session = ownedSession ?? resolveSession(publicId)
        if session == nil {
            return SessionPreparationResult(nil, UnknownSession(request.Method, publicId))
        }
        var wrapped = false
        if request.Method == "session.send" {
            for field in request.Message.Body.EnumerateObject() {
                var marker = false
                try { marker = field.NameEquals("galaxyWrappedResponseSchema") }
                catch (InvalidOperationException) { } // An opaque envelope name cannot match the marker.
                if !marker { continue }
                if wrapped || field.Value.ValueKind != JsonValueKind.True {
                    return SessionPreparationResult(nil, RequestErrorEnvelope(RequestErrorCode.InvalidParams,
                        "galaxyWrappedResponseSchema must be true and appear only once.", nil))
                }
                wrapped = true
            }
        }
        return SessionPreparationResult(PreparedSession(session, WithoutMember(parameters, "sessionId"), wrapped), nil)
    }

    private const MaxLiteralPrefix int32 = 64

    private func InvalidId(method string, literal string) RequestErrorEnvelope ->
        RequestErrorEnvelope(RequestErrorCode.InvalidParams,
            InterfaceStrings.Format("SX-076", []StringSlot{StringSlot("method", method), StringSlot("id", literal)}), nil)

    private func DisplayLiteral(id string) string {
        // The opening quote counts toward the prefix; the encoder never splits an escape.
        let encoded = [MaxLiteralPrefix - 1]char
        let status = JavaScriptEncoder.UnsafeRelaxedJsonEscaping.Encode(id.AsSpan(), encoded.AsSpan(),
            out _, out let written)
        let suffix = if status == OperationStatus.Done && written < encoded.Length { "\"" } else { "…\"" }
        return "\"" + String(encoded, 0, written) + suffix
    }

    internal func WithoutMember(parameters JsonElement, member string) JsonElement {
        if parameters.ValueKind != JsonValueKind.Object { return parameters }
        try {
            if !parameters.TryGetProperty(member, out _) { return parameters }
        } catch (InvalidOperationException) {
            // An opaque name could not be decoded; check the individual tokens below.
        }
        // Copy whole member slices so names and values outside the binding are not re-encoded.
        let input = Encoding.UTF8.GetBytes(parameters.GetRawText())
        var reader = Utf8JsonReader(input, JsonReaderOptions{MaxDepth: Limits.MaxJsonNestingDepth})
        let _ = reader.Read()
        using let output = MemoryStream()
        output.WriteByte(uint8('{'))
        var removed = false
        while reader.Read() && reader.TokenType == JsonTokenType.PropertyName {
            let start = int32(reader.TokenStartIndex)
            var remove = false
            try { remove = reader.ValueTextEquals(member) }
            catch (InvalidOperationException) { } // An escaped lone surrogate cannot match a binding name.
            let _ = reader.Read()
            reader.Skip()
            if remove {
                removed = true
                continue
            }
            if output.Length > 1 { output.WriteByte(uint8(',')) }
            output.Write(input, start, int32(reader.BytesConsumed) - start)
        }
        if !removed { return parameters }
        output.WriteByte(uint8('}'))
        return JsonElement.Parse(output.ToArray(), JsonDocumentOptions{MaxDepth: Limits.MaxJsonNestingDepth})
    }

    internal func WithMemberValue(parameters JsonElement, member string, value JsonElement) JsonElement {
        if parameters.ValueKind != JsonValueKind.Object { return parameters }
        // Copy whole member slices and the replacement's raw text so no opaque value is re-encoded.
        let input = Encoding.UTF8.GetBytes(parameters.GetRawText())
        let replacement = Encoding.UTF8.GetBytes(value.GetRawText())
        var reader = Utf8JsonReader(input, JsonReaderOptions{MaxDepth: Limits.MaxJsonNestingDepth})
        let _ = reader.Read()
        using let output = MemoryStream()
        output.WriteByte(uint8('{'))
        var replaced = false
        while reader.Read() && reader.TokenType == JsonTokenType.PropertyName {
            let start = int32(reader.TokenStartIndex)
            var replace = false
            try { replace = reader.ValueTextEquals(member) }
            catch (InvalidOperationException) { } // An escaped lone surrogate cannot match a member name.
            let _ = reader.Read()
            let valueStart = int32(reader.TokenStartIndex)
            reader.Skip()
            if output.Length > 1 { output.WriteByte(uint8(',')) }
            if replace {
                replaced = true
                output.Write(input, start, valueStart - start)
                output.Write(replacement, 0, replacement.Length)
            } else {
                output.Write(input, start, int32(reader.BytesConsumed) - start)
            }
        }
        if !replaced { return parameters }
        output.WriteByte(uint8('}'))
        return JsonElement.Parse(output.ToArray(), JsonDocumentOptions{MaxDepth: Limits.MaxJsonNestingDepth})
    }

    internal func UnknownSession(method string, publicId string) RequestErrorEnvelope ->
        RequestErrorFinalization.FromPlain(method,
            InterfaceStrings.Format("S02-004", []StringSlot{StringSlot("id", publicId)})).Error
}
