package Galaxy.Runtime.Core.Events

import Galaxy.Contracts
import System
import System.Collections.Generic
import System.IO
import System.Linq
import System.Text.Json

internal class EventExternalizationException(message string) : InvalidOperationException(message) {}

internal data class ExternalizedSessionEvent(Ordinal int64, Envelope SessionEventEnvelope)

internal class Externalizer(resolveAssets Func[SessionEventEnvelope, JsonElement]? = nil,
                            resolveSkillBody Func[SessionEventEnvelope, string?]? = nil) {
    private const SkillRef string = "skill.invoked_ref"

    shared {
        internal func CarriesAssets(tag string) bool ->
            tag is "user.message" or "tool.execution_complete" or "hook.start" or "hook.end"

        internal func IsScratch(tag string) bool ->
            (tag is "session.subagent_bridge_flush" or "session.subagent_bridge_close") ||
            (tag.StartsWith("model.", StringComparison.Ordinal) &&
                !SessionEventRecordValidator.IsKnownType(tag) &&
                (tag is not ("model.call_start" or "model.call_final_result" or "model.call_failure" or "model.call_finished")))
    }

    internal func Live(event SessionEventEnvelope, reportFault Action[Exception]? = nil,
                       assets IReadOnlyDictionary[string, JsonElement]? = nil) SessionEventEnvelope? {
        try {
            return Project(event, false, assets)
        } catch (error Exception) when (!(error is OperationCanceledException)) {
            reportFault?.Invoke(error)
            return nil
        }
    }

    internal func History(event SessionEventEnvelope, assets IReadOnlyDictionary[string, JsonElement]? = nil) SessionEventEnvelope? ->
        Project(event, false, assets)
    internal func Page(event SessionEventEnvelope) SessionEventEnvelope? -> Project(event, true, nil)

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
        if source.ValueKind != JsonValueKind.Object || !source.TryGetProperty(name, out let child) { return source }
        let leaf = depth + 1 == path.Length
        let replacement = if leaf { child } else { InlineAt(child, path, depth + 1, assets, attachment) }
        if leaf {
            if child.ValueKind != JsonValueKind.Array || !child.EnumerateArray().Any(entry -> AssetId(entry, attachment) != nil) {
                return source
            }
        } else if replacement.Equals(child) { return source }
        return RewriteObject(writer -> {
            for member in source.EnumerateObject() {
                if member.Name != name { WriteMember(writer, member) }
                else {
                    writer.WritePropertyName(name)
                    if leaf {
                        writer.WriteStartArray()
                        for entry in child.EnumerateArray() { WriteInlineAsset(writer, entry, assets, attachment) }
                        writer.WriteEndArray()
                    } else { WriteToken(writer, replacement) }
                }
            }
        })
    }

    private func AssetId(entry JsonElement, attachment bool) string? ->
        if !attachment || ProjectionField.Text(entry, "type") is "file" or "blob" {
            ProjectionField.Text(entry, "assetId")
        } else { nil }

    private func WriteInlineAsset(writer Utf8JsonWriter, entry JsonElement, assets IReadOnlyDictionary[string, JsonElement],
                                  attachment bool) {
        guard let id = AssetId(entry, attachment) else {
            WriteToken(writer, entry)
            return
        }
        let asset = assets.GetValueOrDefault(id)
        let resolved = ProjectionField.Text(asset, "data")
        let bytes = resolved ?? ProjectionField.Text(entry, "data")
        writer.WriteStartObject()
        for member in entry.EnumerateObject() {
            if member.Name is "assetId" or "data" or "omittedReason" { continue }
            if resolved != nil && !attachment && member.Name == "byteLength" { continue }
            WriteMember(writer, member)
        }
        if !entry.TryGetProperty("mimeType", out _) && ProjectionField.Text(asset, "mimeType") is string mime {
            writer.WriteString("mimeType", mime)
        }
        if bytes != nil { writer.WriteString("data", bytes) }
        else { writer.WriteString("omittedReason", "asset_unavailable") }
        writer.WriteEndObject()
    }

    private func Project(event SessionEventEnvelope, page bool, assets IReadOnlyDictionary[string, JsonElement]?) SessionEventEnvelope? {
        let tag = event.Type
        if IsScratch(tag) || (tag != SkillRef && SessionEventPersistence.IsInternal(tag)) { return nil }
        // A public envelope does not carry the durable record's persistence origin.
        let projected = SessionEventEnvelope{
            Type: tag, Data: StripPrivateMembers(tag, event.Data), Id: event.Id, Timestamp: event.Timestamp,
            ParentId: event.ParentId, Ephemeral: event.Ephemeral, AgentId: event.AgentId, Checkpoint: event.Checkpoint
        }
        if let resolve = resolveAssets {
            projected.Data = StripPrivateMembers(tag, resolve(projected.CopyForRecord(tag, projected.Data)).Clone())
        } else if assets != nil {
            projected.Data = InlineAssets(projected, assets)
        }
        if tag == SkillRef {
            let content = resolveSkillBody?.Invoke(projected.CopyForRecord(tag, projected.Data))
            if content == nil || projected.Data.ValueKind != JsonValueKind.Object {
                throw EventExternalizationException("Unable to expand a skill invocation in session events.")
            }
            projected.Data = RewriteObject(writer -> {
                for member in projected.Data.EnumerateObject() {
                    if member.Name is not ("contentId" or "contentLength" or "content") { WriteMember(writer, member) }
                }
                writer.WriteString("content", content)
            })
            projected.Type = "skill.invoked"
        }
        if page && tag == "tool.execution_complete" { projected.Data = StripShellExits(projected.Data) }
        return projected
    }

    private func StripPrivateMembers(tag string, data JsonElement) JsonElement {
        if data.ValueKind != JsonValueKind.Object { return data }
        let attachments = ProjectionField.Member(data, "attachments")
        let stripAttachmentMetadata = tag == "user.message" && attachments.ValueKind == JsonValueKind.Array &&
            attachments.EnumerateArray().Any(HasAttachmentMetadata)
        if !stripAttachmentMetadata && !data.EnumerateObject().Any(member -> IsPrivate(member.Name)) { return data }
        return RewriteObject(writer -> {
            for member in data.EnumerateObject() {
                if IsPrivate(member.Name) { continue }
                if stripAttachmentMetadata && member.NameEquals("attachments") {
                    writer.WriteStartArray("attachments")
                    for attachment in attachments.EnumerateArray() {
                        if HasAttachmentMetadata(attachment) {
                            writer.WriteStartObject()
                            for field in attachment.EnumerateObject() {
                                if !field.NameEquals(ConversationAttachments.MetadataMember) { WriteMember(writer, field) }
                            }
                            writer.WriteEndObject()
                        } else { WriteToken(writer, attachment) }
                    }
                    writer.WriteEndArray()
                } else { WriteMember(writer, member) }
            }
        })
    }

    private func HasAttachmentMetadata(attachment JsonElement) bool ->
        ProjectionField.Member(attachment, ConversationAttachments.MetadataMember).ValueKind != JsonValueKind.Undefined

    private func IsPrivate(name string) bool -> name.StartsWith("__galaxy", StringComparison.Ordinal)

    private func StripShellExits(data JsonElement) JsonElement {
        if data.ValueKind != JsonValueKind.Object || !data.EnumerateObject().Any(member ->
            member.NameEquals("result") && member.Value.ValueKind == JsonValueKind.Object &&
            member.Value.EnumerateObject().Any(field -> field.NameEquals("contents") &&
                field.Value.ValueKind == JsonValueKind.Array &&
                (field.Value.GetArrayLength() == 0 || field.Value.EnumerateArray().Any(IsShellExit)))) {
            return data
        }
        return RewriteObject(writer -> {
            for member in data.EnumerateObject() {
                if !member.NameEquals("result") || member.Value.ValueKind != JsonValueKind.Object {
                    WriteMember(writer, member)
                } else {
                    writer.WriteStartObject("result")
                    for field in member.Value.EnumerateObject() {
                        if field.NameEquals("contents") && field.Value.ValueKind == JsonValueKind.Array {
                            WriteContents(writer, field.Value)
                        } else {
                            WriteMember(writer, field)
                        }
                    }
                    writer.WriteEndObject()
                }
            }
        })
    }

    private func WriteContents(writer Utf8JsonWriter, contents JsonElement) {
        var hasContents = false
        for block in contents.EnumerateArray() {
            if IsShellExit(block) { continue }
            if !hasContents {
                writer.WriteStartArray("contents")
                hasContents = true
            }
            WriteToken(writer, block)
        }
        if hasContents { writer.WriteEndArray() }
    }

    private func IsShellExit(block JsonElement) bool {
        if block.ValueKind != JsonValueKind.Object || !block.TryGetProperty("type", out let kind) ||
           kind.ValueKind != JsonValueKind.String {
            return false
        }
        try {
            return kind.ValueEquals("shell_exit")
        } catch (InvalidOperationException) {
            return false
        }
    }

    private func WriteMember(writer Utf8JsonWriter, member JsonProperty) {
        writer.WritePropertyName(member.Name)
        WriteToken(writer, member.Value)
    }

    private func WriteToken(writer Utf8JsonWriter, value JsonElement) {
        // Parsed durable JSON can contain escaped lone surrogates that WriteTo would try to decode.
        writer.WriteRawValue(value.GetRawText(), skipInputValidation: true)
    }

    private func RewriteObject(write Action[Utf8JsonWriter]) JsonElement {
        using let buffer = MemoryStream()
        using let writer = Utf8JsonWriter(buffer)
        writer.WriteStartObject()
        write(writer)
        writer.WriteEndObject()
        writer.Flush()
        using let document = JsonDocument.Parse(ReadOnlyMemory[uint8](buffer.ToArray()),
            JsonDocumentOptions{MaxDepth: EventCoreLimits.RecordNesting})
        return document.RootElement.Clone()
    }
}
