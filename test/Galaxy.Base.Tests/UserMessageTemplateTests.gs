package Galaxy.Base.Tests

import Galaxy.Base.Strings
import Galaxy.Runtime.Core.Agent
import Galaxy.Testing.Common
import System
import System.Buffers
import System.IO
import System.Text.Encodings.Web
import System.Text.Json
import Xunit

public class UserMessageTemplateTests {
    private let cwd string = if OperatingSystem.IsWindows() { "C:\\workspace\\session" } else { "/workspace/session" }
    private let clock TimeProvider = ExampleClock()

    @Fact
    public func MatchesRawGolden() {
        let attachments = Selection(Path.Combine(cwd, "src", "test.cs"), "…", 8, 10)
        let text = UserMessageTemplate.Primary("[[PLAN]] fix the failing test", attachments, cwd, clock)
        Assert.Matches("<current_datetime>\\d{4}-\\d{2}-\\d{2}T\\d{2}:\\d{2}:\\d{2}\\.\\d{3}[+-]\\d{2}:\\d{2}</current_datetime>", text)
        let request = ArrayBufferWriter[uint8]()
        using let json = Utf8JsonWriter(request, JsonWriterOptions{Encoder: JavaScriptEncoder.UnsafeRelaxedJsonEscaping})
        json.WriteStartObject()
        json.WriteStartArray("messages")
        json.WriteStartObject()
        json.WriteString("role", "user")
        json.WriteString("content", text)
        json.WriteEndObject()
        json.WriteEndArray()
        json.WriteEndObject()
        json.Flush()
        let path = Path.Combine(RepoPaths.FindRepoRoot(), "test", "Galaxy.Base.Tests", "Goldens",
            "primary-user-message.request.golden.json")
        RequestGolden.MatchesFile(path, request.WrittenSpan.ToArray(), RequestComparisonMode.Raw)
    }

    @Fact
    public func SteeringTruncatesAtFiveHundredUtf16UnitsAndUsesExactCopy() {
        let lead = "The user has the following text selected in their IDE. This may or may not be related to their request."
        let note = "Note: This selection was truncated. Use the ide-get_selection or view tool if full context is needed."
        Assert.Equal(lead, InterfaceStrings.Format(StringKeys.S18_007))
        Assert.Equal(note, InterfaceStrings.Format(StringKeys.S18_008))
        let first = String('x', 498) + "🙂"
        let attachments = Selection(Path.Combine(cwd, "a.txt"), first + String('y', 100), 0, 0)
        let text = UserMessageTemplate.Steering("keep going", attachments, cwd)
        Assert.Equal("<ide_selection>\n$lead\nFile: a.txt (line 1)\n```\n$first...\n```\n$note\n</ide_selection>\n\nkeep going", text)
    }

    @Theory
    @InlineData(500)
    @InlineData(300)
    public func SelectionKeepsSurrogatePairsWholeAtTheLimit(limit int32) {
        let path = Path.Combine(cwd, "a.txt")
        let fits = String('x', limit - 2) + "🙂"
        let kept = UserMessageTemplate.Primary("prompt", Selection(path, fits, 0, 0), cwd, clock, selectionLimit: limit)
        Assert.Contains("\n```\n$fits\n```\n</ide_selection>", kept)

        let prefix = String('x', limit - 1)
        let cut = UserMessageTemplate.Primary("prompt", Selection(path, prefix + "🙂", 0, 0), cwd, clock, selectionLimit: limit)
        let note = InterfaceStrings.Format(StringKeys.S18_008)
        Assert.Contains("\n```\n$prefix...\n```\n$note\n</ide_selection>", cut)
    }

    @Fact
    public func SelectionUsesFirstAttachmentAndCwdRelativePaths() {
        let file = Path.Combine(Path.GetDirectoryName(cwd)!!, "other", "a.txt")
        let first = SelectionItem(file, "first", 2, 2)
        let second = SelectionItem(Path.Combine(cwd, "second.txt"), "second", 0, 0)
        let attachments = JsonElement.Parse("[{\"type\":\"file\",\"path\":\"ignored\"},$first,$second]")
        let text = UserMessageTemplate.Steering("prompt", attachments, cwd)
        Assert.Contains("\nFile: ../other/a.txt (line 3)\n```\nfirst\n```\n", text)
        Assert.DoesNotContain("second", text)
        Assert.DoesNotContain("tagged_files", text)
        Assert.Equal("prompt", UserMessageTemplate.Steering("prompt", attachments, nil))
        if OperatingSystem.IsWindows() {
            let otherDrive = Selection("D:\\other\\a.txt", "first", 2, 2)
            Assert.Contains("\nFile: D:\\other\\a.txt (line 3)\n",
                UserMessageTemplate.Steering("prompt", otherDrive, cwd))
        }
    }

    @OsFact(TestOs.Windows, "Extended UNC paths use Windows path semantics.")
    public func CrossShareSelectionPreservesExtendedUncPath() {
        let path = "\\\\?\\UNC\\server\\other\\test.cs"
        let text = UserMessageTemplate.Steering("prompt", Selection(path, "selected", 0, 0),
            "\\\\?\\UNC\\server\\workspace\\Repo")
        Assert.Contains("\nFile: $path (line 1)\n", text)
    }

    @Fact
    public func UnixSelectionDoesNotTreatDifferentCaseAsTheSameDirectory() {
        let directory = "/Users/dev/Repo"
        let path = "/Users/dev/repo/src/test.cs"
        Assert.Equal("../repo/src/test.cs", UserMessageTemplate.UnixRelativePath(directory, path))
        if !OperatingSystem.IsWindows() {
            let text = UserMessageTemplate.Steering("prompt", Selection(path, "selected", 0, 0), directory)
            Assert.Contains("\nFile: ../repo/src/test.cs (line 1)\n", text)
        }
    }

    @OsFact(TestOs.Windows, "Windows path normalization rejects paths larger than its native limit.")
    public func OverlongSelectionPathDoesNotAbortThePrompt() {
        let path = Path.Combine(cwd, String('x', 33000))
        let _ = Assert.Throws[PathTooLongException](() -> { let _ = Path.GetFullPath(path, cwd) })
        Assert.Equal("prompt", UserMessageTemplate.Steering("prompt", Selection(path, "selected", 0, 0), cwd))
    }

    @Fact
    public func PrecedingBatchCombinesPreparedTextWithoutPerTurnContext() {
        let attachments = Selection(Path.Combine(cwd, "a.txt"), "first", 0, 0)
        let first = UserMessageTemplate.PrecedingBatch("question", attachments, cwd, true, "hook", "rollover")
        Assert.StartsWith("<ide_selection>\n", first)
        Assert.EndsWith("</ide_selection>\n\nquestion\n\nhook\n\nrollover", first)
        Assert.DoesNotContain("<current_datetime>", first)
        Assert.Equal("question\n\nhook",
            UserMessageTemplate.PrecedingBatch("question", nil, cwd, false, "hook", "rollover"))
        Assert.EndsWith("</ide_selection>\n\n\n\nhook",
            UserMessageTemplate.PrecedingBatch("", attachments, cwd, false, "hook"))
        Assert.Equal("question", UserMessageTemplate.Steering("\u3000question\u3000", nil, cwd))
    }

    @Fact
    public func PrimaryOrdersNoticesAndRemindersAndTrimsWholeTemplate() {
        let notices = UserMessageChangeNotices(Mode: "mode", GitHub: "github", WorkingDirectory: "cwd")
        let reminders = UserMessageReminders(HookContext: "hook", NativeDocument: "", Image: "image", Todo: "todo")
        let text = UserMessageTemplate.Primary("prompt", nil, cwd, clock, notices, reminders)
        Assert.Equal("<current_datetime>2026-11-18T09:41:07.123+01:00</current_datetime>\n\n" +
            "cwd\n\nmode\n\ngithub\n\nprompt\n\n<system_reminder>\nimage\n</system_reminder>\n" +
            "<system_reminder>\ntodo\n</system_reminder>\n<system_reminder>\nhook\n</system_reminder>", text)
        Assert.EndsWith("</current_datetime>\n\nprompt",
            UserMessageTemplate.Primary("prompt\u3000", nil, cwd, clock))
    }

    private func Selection(path string, text string, start int32, end int32) JsonElement ->
        JsonElement.Parse("[${SelectionItem(path, text, start, end)}]")

    private func SelectionItem(path string, text string, start int32, end int32) string ->
        "{\"type\":\"selection\",\"filePath\":\"${JsonEncodedText.Encode(path)}\",\"displayName\":\"selection\"," +
        "\"text\":\"${JsonEncodedText.Encode(text)}\",\"selection\":{\"start\":{\"line\":$start,\"character\":0}," +
        "\"end\":{\"line\":$end,\"character\":2}}}"

    private class ExampleClock : TimeProvider {
        public override prop LocalTimeZone TimeZoneInfo ->
            TimeZoneInfo.CreateCustomTimeZone("test-offset", TimeSpan.FromHours(1), "test-offset", "test-offset")

        public override func GetUtcNow() DateTimeOffset ->
            DateTimeOffset(2026, 11, 18, 8, 41, 7, 123, TimeSpan.Zero)
    }
}
