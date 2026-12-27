package Galaxy.Runtime.Core.Events

import Galaxy.Base.Strings
import Galaxy.Contracts
import Galaxy.Shared
import System
import System.Buffers
import System.Collections.Generic
import System.Linq
import System.Runtime.InteropServices
import System.Text
import System.Text.Json

internal data class ExternalizedSessionEvent(Ordinal int64, Envelope SessionEventEnvelope)

internal class Externalizer(resolveAssets Func[SessionEventEnvelope, JsonElement]? = nil) {
    shared {
        internal const SkillRef string = "skill.invoked_ref"
        internal const SkillInline string = "skill.invoked"
        private let catalogTags HashSet[string] = HashSet[string](SessionEventPersistence.GetCatalogTags(), StringComparer.Ordinal)

        internal func IsCatalogPublic(tag string) bool ->
            catalogTags.Contains(tag) && !SessionEventPersistence.IsInternal(tag)

        internal func CarriesAssets(tag string) bool ->
            tag is "user.message" or "tool.execution_complete" or "hook.start" or "hook.end"

        internal func IsScratch(tag string) bool ->
            (tag is "session.subagent_bridge_flush" or "session.subagent_bridge_close" or "session.binary_removed") ||
            (tag.StartsWith("model.", StringComparison.Ordinal) && !catalogTags.Contains(tag))

        internal func RequireSkillBody(event SessionEventEnvelope, resolve Func[string, string?]?) string {
            let contentId = ProjectionField.Text(event.Data, "contentId") ?? ""
            let content = resolve?.Invoke(contentId)
            let expected = SkillContentLength(event.Data)
            if content != nil && expected != nil && content.Length == expected.Value {
                return content
            }
            let data = EventEmissionFields.Payload(Dictionary[string, JsonElement]{
                ["code"] = EventEmissionFields.StringValue("skill_content_unavailable"),
                ["eventId"] = EventEmissionFields.StringValue(event.Id),
                ["contentId"] = EventEmissionFields.StringValue(contentId)
            })
            let message = InterfaceStrings.Format("S03-010", []StringSlot{
                StringSlot("eventId", event.Id), StringSlot("contentId", contentId)
            })
            throw NativeHandlerErrors.Structured(RequestErrorCode.InternalError, message, data)
        }

        internal func SkillContentLength(data JsonElement) int32? {
            let value = ProjectionField.Member(data, "contentLength")
            return if value.ValueKind == JsonValueKind.Number &&
                ContractValidation.TryIntegralDecimal(value, out let number) &&
                number >= decimal(int32.MinValue) && number <= decimal(int32.MaxValue) { int32(number) } else { nil }
        }

        internal func WithSkillReference(data JsonElement, contentId string, length int32) JsonElement ->
            RewriteObject((_, fields) -> {
                for member in data.EnumerateObject() {
                    switch ReadName(member) {
                        case "contentLength": fields.Number("contentLength", length)
                        case "contentId": fields.String("contentId", contentId)
                        default: fields.Copy(member)
                    }
                }
            })

        private func ReadName(member JsonProperty) string {
            try {
                return member.Name
            } catch (InvalidOperationException) {
                let body = UTF8Encoding(false, true).GetString(JsonMarshal.GetRawUtf8PropertyName(member))
                return JsonStringCodeUnits.Read(JsonElement.Parse("\"" + body + "\""))!!
            }
        }

        private func WriteByte(output ArrayBufferWriter[byte], value byte) {
            let destination = output.GetSpan(1)
            destination[0] = value
            output.Advance(1)
        }

        private func WriteQuoted(output ArrayBufferWriter[byte], body ReadOnlySpan[byte]) {
            WriteByte(output, uint8('"'))
            output.Write(body)
            WriteByte(output, uint8('"'))
        }

        private func WriteObject(output ArrayBufferWriter[byte], write Action[ObjectFields]) {
            WriteByte(output, uint8('{'))
            write(ObjectFields(output))
            WriteByte(output, uint8('}'))
        }

        private func RewriteObject(write Action[ArrayBufferWriter[byte], ObjectFields]) JsonElement {
            // Retained names and values can contain escapes that Utf8JsonWriter would try to decode.
            let output = ArrayBufferWriter[byte]()
            WriteObject(output, fields -> write(output, fields))
            return JsonElement.Parse(output.WrittenSpan, JsonDocumentOptions{MaxDepth: EventCoreLimits.RecordNesting})
        }
    }

    private class ObjectFields(output ArrayBufferWriter[byte]) {
        private var separator bool = false

        internal func Copy(member JsonProperty) {
            Name(member)
            output.Write(JsonMarshal.GetRawUtf8Value(member.Value))
        }

        internal func Name(member JsonProperty) {
            WriteName(JsonMarshal.GetRawUtf8PropertyName(member))
        }

        internal func String(name string, value string) {
            WriteName(JsonEncodedText.Encode(name).EncodedUtf8Bytes)
            WriteQuoted(output, JsonEncodedText.Encode(value).EncodedUtf8Bytes)
        }

        internal func Number(name string, value int32) {
            WriteName(JsonEncodedText.Encode(name).EncodedUtf8Bytes)
            let destination = output.GetSpan(11)
            let _ = System.Buffers.Text.Utf8Formatter.TryFormat(value, destination, out let written)
            output.Advance(written)
        }

        private func WriteName(body ReadOnlySpan[byte]) {
            if separator { WriteByte(output, uint8(',')) }
            WriteQuoted(output, body)
            WriteByte(output, uint8(':'))
            separator = true
        }
    }

    internal func Live(event SessionEventEnvelope, reportFault Action[Exception]? = nil,
                       resolveBody Func[string, string?]? = nil,
                       assets IReadOnlyDictionary[string, JsonElement]? = nil) SessionEventEnvelope? {
        try {
            return Project(event, false, resolveBody, assets)
        } catch (error Exception) when (!(error is OperationCanceledException)) {
            reportFault?.Invoke(error)
            return nil
        }
    }

    internal func History(event SessionEventEnvelope, resolveBody Func[string, string?]? = nil,
                          assets IReadOnlyDictionary[string, JsonElement]? = nil) SessionEventEnvelope? ->
        Project(event, false, resolveBody, assets)
    internal func Page(event SessionEventEnvelope, resolveBody Func[string, string?]? = nil) SessionEventEnvelope? ->
        Project(event, true, resolveBody, nil)

    internal func Archive(event SessionEventEnvelope) SessionEventEnvelope? ->
        if event.Ephemeral == true || IsScratch(event.Type) { nil } else { event.CopyForRecord(event.Type, event.Data) }

    private func InlineAssets(event SessionEventEnvelope, assets IReadOnlyDictionary[string, JsonElement]) JsonElement {
        return switch event.Type {
            case "user.message": InlineAt(event.Data, []string{"attachments"}, 0, assets, true)
            case "tool.execution_complete": InlineAt(event.Data, []string{"result", "binaryResultsForLlm"}, 0, assets, false)
            case "hook.start": InlineAt(event.Data, []string{"input", "toolResult", "binaryResultsForLlm"}, 0, assets, false)
            case "hook.end": InlineAt(
                InlineAt(event.Data, []string{"output", "toolResult", "binaryResultsForLlm"}, 0, assets, false),
                []string{"output", "modifiedResult", "binaryResultsForLlm"}, 0, assets, false)
            default: event.Data
        }
    }

    private func InlineAt(source JsonElement, path []string, depth int32, assets IReadOnlyDictionary[string, JsonElement],
                          attachment bool) JsonElement {
        let name = path[depth]
        let child = ProjectionField.Member(source, name)
        if child.ValueKind == JsonValueKind.Undefined { return source }
        let leaf = depth + 1 == path.Length
        let replacement = if leaf { child } else { InlineAt(child, path, depth + 1, assets, attachment) }
        if leaf {
            if child.ValueKind != JsonValueKind.Array || !child.EnumerateArray().Any(entry -> AssetId(entry, attachment) != nil) {
                return source
            }
        } else if replacement.Equals(child) { return source }
        return RewriteObject((output, fields) -> {
            for member in source.EnumerateObject() {
                if ReadName(member) != name { fields.Copy(member) }
                else {
                    fields.Name(member)
                    if leaf {
                        WriteArray(output, child.EnumerateArray(), entry -> WriteInlineAsset(output, entry, assets, attachment))
                    } else { output.Write(JsonMarshal.GetRawUtf8Value(replacement)) }
                }
            }
        })
    }

    private func AssetId(entry JsonElement, attachment bool) string? ->
        if !attachment || ProjectionField.Text(entry, "type") is "file" or "blob" {
            ProjectionField.Text(entry, "assetId")
        } else { nil }

    private func WriteInlineAsset(output ArrayBufferWriter[byte], entry JsonElement, assets IReadOnlyDictionary[string, JsonElement],
                                  attachment bool) {
        guard let id = AssetId(entry, attachment) else {
            output.Write(JsonMarshal.GetRawUtf8Value(entry))
            return
        }
        let asset = assets.GetValueOrDefault(id)
        let resolved = ProjectionField.Text(asset, "data")
        let bytes = resolved ?? ProjectionField.Text(entry, "data")
        WriteObject(output, fields -> {
            for member in entry.EnumerateObject() {
                let name = ReadName(member)
                if name is "assetId" or "data" or "omittedReason" { continue }
                if resolved != nil && !attachment && name == "byteLength" { continue }
                fields.Copy(member)
            }
            if ProjectionField.Member(entry, "mimeType").ValueKind == JsonValueKind.Undefined &&
                ProjectionField.Text(asset, "mimeType") is string mime {
                fields.String("mimeType", mime)
            }
            if bytes != nil { fields.String("data", bytes) }
            else { fields.String("omittedReason", "asset_unavailable") }
        })
    }

    private func Project(event SessionEventEnvelope, page bool, resolveBody Func[string, string?]?,
                         assets IReadOnlyDictionary[string, JsonElement]?) SessionEventEnvelope? {
        let tag = event.Type
        if tag != SkillRef && !IsCatalogPublic(tag) { return nil }
        // A public envelope does not carry the durable record's persistence origin.
        let projected = SessionEventEnvelope{
            Type: tag, Data: StripPrivateMembers(event.Data), Id: event.Id, Timestamp: event.Timestamp,
            ParentId: event.ParentId, Ephemeral: event.Ephemeral, AgentId: event.AgentId, Checkpoint: event.Checkpoint
        }
        if let resolve = resolveAssets {
            projected.Data = StripPrivateMembers(resolve(projected.CopyForRecord(tag, projected.Data)).Clone())
        } else if assets != nil {
            projected.Data = InlineAssets(projected, assets)
        }
        if tag == SkillRef {
            let content = RequireSkillBody(projected, resolveBody)
            projected.Data = RewriteObject((_, fields) -> {
                for member in projected.Data.EnumerateObject() {
                    if ReadName(member) is not ("contentId" or "contentLength" or "content") { fields.Copy(member) }
                }
                fields.String("content", content)
            })
            projected.Type = SkillInline
        }
        if page && tag == "tool.execution_complete" { projected.Data = StripShellExits(projected.Data) }
        return projected
    }

    private func StripPrivateMembers(data JsonElement) JsonElement {
        if data.ValueKind != JsonValueKind.Object || !data.EnumerateObject().Any(IsPrivate) { return data }
        let input = JsonMarshal.GetRawUtf8Value(data)
        var reader = Utf8JsonReader(input, JsonReaderOptions{MaxDepth: EventCoreLimits.RecordNesting})
        let output = ArrayBufferWriter[byte]()
        WriteByte(output, uint8('{'))
        let _ = reader.Read()
        for member in data.EnumerateObject() {
            let _ = reader.Read()
            let start = int32(reader.TokenStartIndex)
            let _ = reader.Read()
            reader.Skip()
            if IsPrivate(member) { continue }
            if output.WrittenCount > 1 { WriteByte(output, uint8(',')) }
            // Copy through the value so whitespace around the colon stays intact.
            output.Write(input.Slice(start, int32(reader.BytesConsumed) - start))
        }
        WriteByte(output, uint8('}'))
        return JsonElement.Parse(output.WrittenSpan, JsonDocumentOptions{MaxDepth: EventCoreLimits.RecordNesting})
    }

    private func IsPrivate(member JsonProperty) bool -> ReadName(member).StartsWith("__galaxy", StringComparison.Ordinal)

    private func StripShellExits(data JsonElement) JsonElement {
        if data.ValueKind != JsonValueKind.Object || !data.EnumerateObject().Any(member ->
            ReadName(member) == "result" && member.Value.ValueKind == JsonValueKind.Object &&
            member.Value.EnumerateObject().Any(field -> ReadName(field) == "contents" &&
                field.Value.ValueKind == JsonValueKind.Array &&
                (field.Value.GetArrayLength() == 0 || field.Value.EnumerateArray().Any(IsShellExit)))) {
            return data
        }
        return RewriteObject((output, fields) -> {
            for member in data.EnumerateObject() {
                if ReadName(member) != "result" || member.Value.ValueKind != JsonValueKind.Object {
                    fields.Copy(member)
                } else {
                    fields.Name(member)
                    WriteObject(output, result -> {
                        for field in member.Value.EnumerateObject() {
                            if ReadName(field) == "contents" && field.Value.ValueKind == JsonValueKind.Array {
                                let retained = field.Value.EnumerateArray().Where(block -> !IsShellExit(block))
                                if retained.Any() {
                                    result.Name(field)
                                    WriteArray(output, retained, block -> { output.Write(JsonMarshal.GetRawUtf8Value(block)) })
                                }
                            } else {
                                result.Copy(field)
                            }
                        }
                    })
                }
            }
        })
    }

    private func IsShellExit(block JsonElement) bool {
        let kind = ProjectionField.Member(block, "type")
        if kind.ValueKind != JsonValueKind.String { return false }
        try {
            return kind.ValueEquals("shell_exit")
        } catch (InvalidOperationException) {
            return false
        }
    }

    private func WriteArray(output ArrayBufferWriter[byte], entries IEnumerable[JsonElement], write Action[JsonElement]) {
        WriteByte(output, uint8('['))
        var separator = false
        for entry in entries {
            if separator { WriteByte(output, uint8(',')) }
            write(entry)
            separator = true
        }
        WriteByte(output, uint8(']'))
    }
}
