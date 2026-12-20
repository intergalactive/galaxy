package Galaxy.Runtime.Core

import Galaxy.Base.Protocol
import Galaxy.Base.Strings
import System
import System.IO
import System.Text
import System.Text.Json

internal data class PreparedSession(Scope SessionScope, Parameters JsonElement)
internal data class SessionPreparationResult(Session PreparedSession?, Error RequestErrorEnvelope?)

internal shared class SessionPreparation {
    private let sendModes []string = []string{"enqueue", "immediate", "interrupt"}

    // Owner-only requests carry the exact session that passed the ownership gate.
    internal func Prepare(request Request, resolveSession Func[string, SessionScope?],
                          ownedSession SessionScope?, onPrepare Action?) SessionPreparationResult {
        onPrepare?.Invoke()
        let parameters = request.Message.Parameters ?? default(JsonElement)
        let publicId = ReadPublicId(parameters)
        if publicId == nil {
            let detail = InterfaceStrings.Format("SX-006", []StringSlot{StringSlot("method", request.Method)})
            return SessionPreparationResult(nil, RequestErrorFinalization.FromPlain(request.Method, detail).Error)
        }
        if (request.Method is "session.send" or "session.sendAndWait" or "session.sendMessages") &&
           parameters.TryGetProperty("mode", out let mode) && mode.ValueKind != JsonValueKind.Null {
            if mode.ValueKind != JsonValueKind.String || Array.IndexOf(sendModes, mode.GetString()!!) < 0 {
                return SessionPreparationResult(nil, RequestErrorFinalization.InvalidEnumValue("send mode", mode, sendModes))
            }
        }

        let session = if SessionId.IsValid(publicId) { ownedSession ?? resolveSession(publicId) } else { nil }
        if session == nil {
            return SessionPreparationResult(nil, UnknownSession(request.Method, publicId))
        }
        return SessionPreparationResult(PreparedSession(session, WithoutMember(parameters, "sessionId")), nil)
    }

    internal func ReadPublicId(parameters JsonElement) string? {
        if parameters.ValueKind == JsonValueKind.Object &&
           parameters.TryGetProperty("sessionId", out let binding) && binding.ValueKind == JsonValueKind.String {
            return SessionId.ReadString(binding)
        }
        return nil
    }

    internal func WithoutMember(parameters JsonElement, member string) JsonElement {
        if parameters.ValueKind != JsonValueKind.Object || !parameters.TryGetProperty(member, out _) {
            return parameters
        }
        // Copy whole member slices so names and values outside the binding are not re-encoded.
        let input = Encoding.UTF8.GetBytes(parameters.GetRawText())
        var reader = Utf8JsonReader(input, JsonReaderOptions{MaxDepth: int32.MaxValue})
        let _ = reader.Read()
        using let output = MemoryStream()
        output.WriteByte(uint8('{'))
        while reader.Read() && reader.TokenType == JsonTokenType.PropertyName {
            let start = int32(reader.TokenStartIndex)
            let remove = reader.ValueTextEquals(member)
            let _ = reader.Read()
            reader.Skip()
            if !remove {
                if output.Length > 1 { output.WriteByte(uint8(',')) }
                output.Write(input, start, int32(reader.BytesConsumed) - start)
            }
        }
        output.WriteByte(uint8('}'))
        return JsonElement.Parse(output.ToArray(), JsonDocumentOptions{MaxDepth: int32.MaxValue})
    }

    internal func UnknownSession(method string, publicId string) RequestErrorEnvelope ->
        RequestErrorFinalization.FromPlain(method,
            InterfaceStrings.Format("S02-004", []StringSlot{StringSlot("id", publicId)})).Error
}
