package Galaxy.SchemaGen.Tests

import Galaxy.Contracts
import System.Text.Json
import Xunit

public class ConversationAttachmentTests {
    @Theory
    @InlineData("file", "\"path\":\"log.txt\",\"taggedFilesEntry\":\"* log.txt (1 line)\"")
    @InlineData("directory", "\"path\":\"docs\",\"taggedFilesEntry\":\"* docs (2 items)\"")
    @InlineData("selection", "\"path\":\"log.txt\",\"startLine\":2,\"endLine\":3")
    @InlineData("github_reference", "\"number\":42,\"referenceType\":\"issue\"")
    @InlineData("github_commit", "\"owner\":\"team\",\"repo\":\"repo\",\"oid\":\"abc\"")
    @InlineData("github_release", "\"name\":\"Release\",\"tagName\":\"v1\"")
    @InlineData("github_actions_job", "\"jobName\":\"Build\",\"workflowName\":\"CI\"")
    @InlineData("github_repository", "\"owner\":\"team\",\"repo\":\"repo\",\"ref\":\"main\"")
    @InlineData("github_file_diff", "\"base\":{\"path\":\"old.txt\"},\"head\":{\"path\":\"new.txt\"}")
    @InlineData("github_tree_comparison", "\"base\":{\"revision\":\"main\"},\"head\":{\"revision\":\"next\"}")
    @InlineData("github_url", "\"url\":\"https://github.com/team/repo\"")
    @InlineData("github_file", "\"path\":\"README.md\",\"ref\":\"main\"")
    @InlineData("github_snippet", "\"path\":\"README.md\",\"startLine\":1,\"endLine\":3")
    @InlineData("blob", "\"assetId\":\"example\",\"mimeType\":\"application/pdf\",\"byteLength\":20")
    @InlineData("extension_context", "\"extensionId\":\"ext\",\"payload\":{\"value\":true}")
    @InlineData("session_reference", "\"sessionId\":\"session\",\"label\":\"Earlier conversation\"")
    public func EveryAttachmentRoundTripsThroughGeneratedDto(tag string, members string) {
        let json = "{\"type\":\"$tag\",$members}"
        let context = SessionEventsJsonContext.Default
        let attachment = JsonSerializer.Deserialize(json, context.MessageAttachment)!!
        Assert.Equal(tag, attachment.Type)
        let output = JsonSerializer.SerializeToElement(attachment, context.MessageAttachment)
        Assert.True(JsonElement.DeepEquals(JsonElement.Parse(json), output))
        let list = JsonSerializer.Deserialize("{\"content\":\"prompt\",\"attachments\":[" + json + "]}", context.UserMessageData)!!
        let encoded = UserMessageEventBuilder("prompt").WithAttachments(list.Attachments).BuildRawData()
        Assert.True(JsonElement.DeepEquals(output, encoded.GetProperty("attachments")[0]))
    }

    @Theory
    @InlineData("{\"type\":\"unknown\"}")
    @InlineData("{\"type\":\"file\",\"taggedFilesEntry\":\"* a\",\"assetId\":\"asset\"}")
    @InlineData("{\"type\":\"directory\",\"taggedFilesEntry\":\"* a\",\"assetId\":\"asset\"}")
    public func GeneratedDtoRejectsUnsupportedAttachment(raw string) {
        let context = SessionEventsJsonContext.Default
        let _ = Assert.Throws[JsonException](() -> JsonSerializer.Deserialize(raw, context.MessageAttachment))
        let _ = Assert.Throws[JsonException](() -> JsonSerializer.Deserialize(
            "{\"content\":\"prompt\",\"attachments\":[" + raw + "]}", context.UserMessageData))
    }

    @Fact
    public func GeneratedDtoCannotWriteBothFrozenLineAndAsset() {
        let context = SessionEventsJsonContext.Default
        let file MessageAttachment = MessageAttachmentFile(MessageAttachmentFileData{TaggedFilesEntry: "* a", AssetId: "asset"})
        let directory MessageAttachment = MessageAttachmentDirectory(MessageAttachmentDirectoryData{TaggedFilesEntry: "* a", AssetId: "asset"})
        let _ = Assert.Throws[JsonException](() -> JsonSerializer.Serialize(file, context.MessageAttachment))
        let _ = Assert.Throws[JsonException](() -> JsonSerializer.Serialize(directory, context.MessageAttachment))
    }
}
