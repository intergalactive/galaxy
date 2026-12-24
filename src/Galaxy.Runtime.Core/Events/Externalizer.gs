package Galaxy.Runtime.Core.Events

import Galaxy.Base.Strings
import Galaxy.Contracts
import System
import System.Collections.Generic
import System.IO
import System.Linq
import System.Text.Json

internal data class ExternalizedSessionEvent(Ordinal int64, Envelope SessionEventEnvelope)

internal class Externalizer(resolveAssets Func[SessionEventEnvelope, JsonElement]? = nil) {
    shared {
        internal const SkillRef string = "skill.invoked_ref"
        internal const SkillInline string = "skill.invoked"
        private let catalogTags HashSet[string] = HashSet[string](SessionEventPersistence.GetCatalogTags(), StringComparer.Ordinal)

        internal func IsCatalogPublic(tag string) bool ->
            catalogTags.Contains(tag) && !SessionEventPersistence.IsInternal(tag)

        internal func IsScratch(tag string) bool ->
            (tag is "session.subagent_bridge_flush" or "session.subagent_bridge_close") ||
            (tag.StartsWith("model.", StringComparison.Ordinal) && !catalogTags.Contains(tag))

        internal func RequireSkillBody(event SessionEventEnvelope, resolve Func[string, string?]?) string {
            let contentId = EventEmissionFields.Text(event.Data, "contentId") ?? ""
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

        internal func WithSkillContentLength(data JsonElement, length int32) JsonElement ->
            RewriteObject(writer -> {
                for member in data.EnumerateObject() {
                    if member.NameEquals("contentLength") { writer.WriteNumber("contentLength", length) }
                    else { WriteMember(writer, member) }
                }
            })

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

    internal func Live(event SessionEventEnvelope, reportFault Action[Exception]? = nil,
                       resolveBody Func[string, string?]? = nil) SessionEventEnvelope? {
        try {
            return Project(event, false, resolveBody)
        } catch (error Exception) when (!(error is OperationCanceledException)) {
            reportFault?.Invoke(error)
            return nil
        }
    }

    internal func History(event SessionEventEnvelope, resolveBody Func[string, string?]? = nil) SessionEventEnvelope? ->
        Project(event, false, resolveBody)
    internal func Page(event SessionEventEnvelope, resolveBody Func[string, string?]? = nil) SessionEventEnvelope? ->
        Project(event, true, resolveBody)

    internal func Archive(event SessionEventEnvelope) SessionEventEnvelope? ->
        if event.Ephemeral == true || IsScratch(event.Type) { nil } else { event.CopyForRecord(event.Type, event.Data) }

    private func Project(event SessionEventEnvelope, page bool, resolveBody Func[string, string?]?) SessionEventEnvelope? {
        let tag = event.Type
        if tag != SkillRef && !IsCatalogPublic(tag) { return nil }
        // A public envelope does not carry the durable record's persistence origin.
        let projected = SessionEventEnvelope{
            Type: tag, Data: StripPrivateMembers(event.Data), Id: event.Id, Timestamp: event.Timestamp,
            ParentId: event.ParentId, Ephemeral: event.Ephemeral, AgentId: event.AgentId, Checkpoint: event.Checkpoint
        }
        if let resolve = resolveAssets {
            projected.Data = StripPrivateMembers(resolve(projected.CopyForRecord(tag, projected.Data)).Clone())
        }
        if tag == SkillRef {
            let content = RequireSkillBody(projected, resolveBody)
            projected.Data = RewriteObject(writer -> {
                for member in projected.Data.EnumerateObject() {
                    if member.Name is not ("contentId" or "contentLength" or "content") { WriteMember(writer, member) }
                }
                writer.WriteString("content", content)
            })
            projected.Type = SkillInline
        }
        if page && tag == "tool.execution_complete" { projected.Data = StripShellExits(projected.Data) }
        return projected
    }

    private func StripPrivateMembers(data JsonElement) JsonElement {
        if data.ValueKind != JsonValueKind.Object || !data.EnumerateObject().Any(member -> IsPrivate(member.Name)) { return data }
        return RewriteObject(writer -> {
            for member in data.EnumerateObject() {
                if !IsPrivate(member.Name) { WriteMember(writer, member) }
            }
        })
    }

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

}
