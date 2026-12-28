package Galaxy.SchemaGen.Tests

import Galaxy.Contracts
import Galaxy.Testing.Common
import Json.Schema
import System.IO
import System.Text.Json
import Xunit

public class ConversationAttachmentTests {
    @Theory
    @InlineData("file", "\"path\":\"/log.txt\",\"lineRange\":{\"start\":1,\"end\":2,\"extra\":true},\"taggedFilesEntry\":\"* log.txt (1 line)\"")
    @InlineData("directory", "\"path\":\"docs\",\"taggedFilesEntry\":\"* docs (2 items)\"")
    @InlineData("selection", "\"filePath\":\"log.txt\",\"displayName\":\"Log\",\"startLine\":\"client metadata\",\"selection\":{\"start\":{\"line\":0,\"character\":1},\"end\":{\"line\":1,\"character\":2}}")
    @InlineData("github_reference", "\"number\":42,\"referenceType\":\"issue\",\"title\":\"Title\",\"state\":\"open\",\"url\":\"https://example.test\"")
    @InlineData("github_commit", "\"owner\":\"team\",\"repo\":\"repo\",\"oid\":\"abc\",\"message\":\"Change\",\"url\":\"https://example.test\"")
    @InlineData("github_release", "\"owner\":\"team\",\"repo\":\"repo\",\"name\":\"Release\",\"tagName\":\"v1\",\"url\":\"https://example.test\"")
    @InlineData("github_actions_job", "\"owner\":\"team\",\"repo\":\"repo\",\"jobName\":\"Build\",\"workflowName\":\"CI\",\"url\":\"https://example.test\"")
    @InlineData("github_repository", "\"owner\":\"team\",\"repo\":\"repo\",\"ref\":\"main\",\"url\":\"https://example.test\"")
    @InlineData("github_file_diff", "\"head\":{\"owner\":\"team\",\"repo\":\"repo\",\"path\":\"new.txt\",\"ref\":\"main\"},\"url\":\"https://example.test\"")
    @InlineData("github_tree_comparison", "\"base\":{\"owner\":\"team\",\"repo\":\"repo\",\"revision\":\"main\"},\"head\":{\"owner\":\"team\",\"repo\":\"repo\",\"revision\":\"next\"},\"url\":\"https://example.test\"")
    @InlineData("github_url", "\"url\":\"https://github.com/team/repo\"")
    @InlineData("github_file", "\"owner\":\"team\",\"repo\":\"repo\",\"path\":\"README.md\",\"ref\":\"main\",\"url\":\"https://example.test\"")
    @InlineData("github_snippet", "\"owner\":\"team\",\"repo\":\"repo\",\"path\":\"README.md\",\"ref\":\"main\",\"startLine\":1,\"endLine\":3,\"url\":\"https://example.test\"")
    @InlineData("blob", "\"assetId\":\"example\",\"mimeType\":\"application/pdf\",\"byteLength\":20")
    @InlineData("extension_context", "\"extensionId\":\"ext\",\"title\":\"Extension\",\"capturedAt\":\"2026-12-23T12:00:00Z\",\"omittedReason\":[\"client metadata\"],\"payload\":{\"value\":true}")
    @InlineData("session_reference", "\"sessionId\":\"session\",\"label\":\"Earlier conversation\"")
    public func EveryAttachmentRoundTripsThroughGeneratedDto(tag string, members string) {
        let json = "{\"type\":\"$tag\",$members,\"galaxyAttachmentShape\":{\"opaque\":true},\"extra\":[1,null]}"
        let context = SessionEventsJsonContext.Default
        let attachment = JsonSerializer.Deserialize(json, context.SendAttachment)!!
        Assert.Equal(tag, attachment.Type)
        let output = JsonSerializer.SerializeToElement(attachment, context.SendAttachment)
        Assert.True(JsonElement.DeepEquals(JsonElement.Parse(json), output))
        let durable = "{\"type\":\"$tag\",$members,\"galaxyAttachmentShape\":{\"opaque\":true},\"extra\":[1,null]}"
        let raw = "{\"content\":\"prompt\",\"attachmentXmlVersion\":2,\"attachments\":[" + durable + "]}"
        Assert.True(SessionEventRecordValidator.ValidatePayload("user.message", JsonElement.Parse(raw)).IsValid)
        let recorded = JsonSerializer.Deserialize(raw, context.UserMessageData)!!
        let encoded = JsonSerializer.SerializeToElement(recorded, context.UserMessageData)
        Assert.True(JsonElement.DeepEquals(JsonElement.Parse(raw), encoded))
        Assert.True(SessionEventRecordValidator.ValidatePayload("user.message", encoded).IsValid)
        let rebuilt = UserMessageEventBuilder(recorded.Content).WithAttachments(recorded.Attachments)
            .WithAttachmentXmlVersion(recorded.AttachmentXmlVersion).BuildRawData()
        Assert.True(JsonElement.DeepEquals(encoded, rebuilt))
    }

    @Fact
    public func RecordedLegacyAttachmentsKeepTheirWireShape() {
        let json = "{\"content\":\"prompt\",\"attachments\":[{\"type\":\"file\",\"path\":\"log.txt\"}," +
            "{\"type\":\"selection\",\"path\":\"log.txt\",\"startLine\":2,\"endLine\":3}]}"
        let data = JsonSerializer.Deserialize(json, SessionEventsJsonContext.Default.UserMessageData)!!
        let encoded = UserMessageEventBuilder("prompt").WithAttachments(data.Attachments).BuildRawData()
        Assert.True(JsonElement.DeepEquals(JsonElement.Parse(json), encoded))
    }

    @Theory
    @InlineData("{\"type\":\"directory\"}")
    @InlineData("{\"type\":\"selection\",\"path\":\"log.txt\",\"startLine\":2,\"endLine\":3}")
    @InlineData("{\"type\":\"extension_context\",\"extensionId\":\"ext\"}")
    public func WriterMarkerDisablesLegacyFallback(attachment string) {
        let path = Path.Combine(RepoPaths.FindRepoRoot(), "schema", "session-events.schema.json")
        let source = JsonElement.Parse(File.ReadAllText(path))
        let payload = source.GetProperty("events").GetProperty("user.message").GetRawText()
        let definitions = source.GetProperty("definitions").GetRawText()
        let schema = JsonSchema.FromText("{\"$$schema\":" + source.GetProperty("$$schema").GetRawText() +
            ",\"definitions\":$definitions," + payload.Substring(1),
            BuildOptions{SchemaRegistry: SchemaRegistry()})
        let legacy = JsonElement.Parse("{\"content\":\"prompt\",\"attachments\":[$attachment]}")
        Assert.True(schema.Evaluate(legacy).IsValid)
        Assert.True(SessionEventRecordValidator.ValidatePayload("user.message", legacy).IsValid)
        for marker in []string{"\"__galaxyAttachmentShapes\":1", "\"attachmentXmlVersion\":2"} {
            let marked = JsonElement.Parse("{\"content\":\"prompt\",\"attachments\":[$attachment],$marker}")
            Assert.False(schema.Evaluate(marked).IsValid)
            Assert.False(SessionEventRecordValidator.ValidatePayload("user.message", marked).IsValid)
        }
    }

    @Theory
    @InlineData("\"__galaxyAttachmentShapes\":1", true)
    @InlineData("\"__galaxyAttachmentShapes\":1.0", true)
    @InlineData("\"__galaxyAttachmentShapes\":2", false)
    @InlineData("\"__galaxyAttachmentShapes\":null", false)
    @InlineData("\"__galaxyAttachmentShapes\":1.000000000000000000000000000001", false)
    @InlineData("\"attachmentXmlVersion\":2", true)
    @InlineData("\"attachmentXmlVersion\":1", false)
    @InlineData("\"attachmentXmlVersion\":null", false)
    @InlineData("\"attachmentXmlVersion\":2.000000000000000000000000000001", false)
    public func DurableAttachmentRequiresExactVersionEvenIfLegacyFieldsAreValid(marker string, valid bool) {
        for fields in []string{"\"type\":\"directory\",\"path\":\"dir\"",
                              "\"type\":\"selection\",\"filePath\":\"log.txt\",\"displayName\":\"Log\"",
                              "\"type\":\"extension_context\",\"extensionId\":\"ext\",\"title\":\"Extension\",\"capturedAt\":\"2026-12-23T12:00:00Z\""} {
            let payload = JsonElement.Parse("{\"content\":\"prompt\",\"attachments\":[{$fields}],$marker}")
            Assert.Equal(valid, SessionEventRecordValidator.ValidatePayload("user.message", payload).IsValid)
            Assert.Equal(valid, SessionEventRecordValidator.ValidatePublicPayload("user.message", payload).IsValid)
        }
    }

    @Theory
    @InlineData("{\"type\":\"unknown\"}")
    @InlineData("{\"type\":\"file\",\"taggedFilesEntry\":\"* a\",\"assetId\":\"asset\"}")
    public func GeneratedDtoRejectsUnsupportedAttachment(raw string) {
        let context = SessionEventsJsonContext.Default
        let _ = Assert.Throws[JsonException](() -> JsonSerializer.Deserialize(raw, context.MessageAttachment))
        let _ = Assert.Throws[JsonException](() -> JsonSerializer.Deserialize(
            "{\"content\":\"prompt\",\"attachments\":[" + raw + "]}", context.UserMessageData))
    }

    @Fact
    public func GeneratedDtoCannotWriteBothFrozenLineAndAsset() {
        let context = SessionEventsJsonContext.Default
        let file MessageAttachment = MessageAttachmentFile(MessageAttachmentFileData{Path: "/a", TaggedFilesEntry: "* a", AssetId: "asset"})
        let _ = Assert.Throws[JsonException](() -> JsonSerializer.Serialize(file, context.MessageAttachment))
    }
}
