package Galaxy.Base.Tests.Protocol

import Galaxy.Base.Concurrency
import Galaxy.Base.Strings
import Galaxy.Contracts
import Galaxy.Runtime.Core
import Galaxy.Runtime.Core.Events
import Galaxy.Runtime.Core.Providers
import Galaxy.Testing.Common
import Json.Schema
import System
import System.Collections.Generic
import System.IO
import System.IO.Pipes
import System.Linq
import System.Runtime.InteropServices
import System.Text.Json
import System.Text.Json.Nodes
import System.Threading
import System.Threading.Tasks
import Xunit

public class SendQueueTests {
    @Theory
    @InlineData("{\"type\":\"file\",\"path\":\"/attachment\",\"taggedFilesEntry\":3}")
    @InlineData("{\"type\":\"directory\",\"path\":\"/attachment\",\"taggedFilesEntry\":null}")
    @InlineData("{\"type\":\"file\",\"path\":\"/attachment\",\"assetId\":\"id\"}")
    @InlineData("{\"type\":\"file\",\"path\":\"/attachment.pdf\",\"mimeType\":\"application/pdf\"}")
    @InlineData("{\"type\":\"file\",\"path\":\"/attachment.pdf\",\"assetData\":\"YQ==\"}")
    @InlineData("{\"type\":\"directory\",\"path\":\"/attachment\",\"displayName\":null}")
    @InlineData("{\"type\":\"github_actions_job\",\"owner\":\"owner\",\"repo\":\"repo\",\"jobName\":\"job\",\"workflowName\":\"workflow\",\"url\":\"https://example.test\",\"conclusion\":null}")
    public func SendRejectsRecordedFieldsAndNullKnownFields(attachment string) {
        let error = Assert.Throws[StructuredRequestException](() -> { let _ = Single("\"attachments\":[$attachment]") })
        Assert.Equal(-32602, error.Error.Code)
    }

    @Theory
    @InlineData("{\"type\":\"file\",\"path\":\"/name\\u0000\"}", false)
    @InlineData("{\"type\":\"directory\",\"path\":\"/first\\uFFFFsecond\"}", false)
    @InlineData("{\"type\":\"github_reference\",\"number\":1,\"title\":\"Title\\u0001\",\"referenceType\":\"issue\",\"state\":\"open\",\"url\":\"https://example.test\"}", false)
    @InlineData("{\"type\":\"github_reference\",\"number\":1,\"title\":\"Title\",\"referenceType\":\"issue\",\"state\":\"open\\u000B\",\"url\":\"https://example.test\"}", false)
    @InlineData("{\"type\":\"github_reference\",\"number\":1,\"title\":\"[Title]\\n\",\"referenceType\":\"issue]\",\"state\":\"[open]\",\"url\":\"https://example.test/?a=1&b=2\"}", true)
    public func SendValidatesXmlCharactersInsteadOfRejectingDelimiters(attachment string, valid bool) {
        if valid {
            Assert.True(JsonElement.DeepEquals(JsonElement.Parse(attachment), Single("\"attachments\":[$attachment]").Message.Attachments!![0]))
            return
        }
        let error = Assert.Throws[StructuredRequestException](() -> { let _ = Single("\"attachments\":[$attachment]") })
        Assert.Equal(-32602, error.Error.Code)
    }

    @Theory
    @InlineData(2, 2, 8, " (line 2 of 8 lines)")
    @InlineData(2, 4, 8, " (lines 2-4 of 8 lines)")
    @InlineData(2, 4, -1, "")
    public async func IntakeDiscardsClientLineAndFreezesEscapedPathUsingOnlyTargetMetadata(
        start int32, end int32, total int32, suffix string) Task {
        let path = "/(a)&amp;<b>\r\n\t\u0085\u2028\u2029\"'😀"
        let files = RecordingExecutionTarget(stat: (_ string, _ CancellationToken) ->
            ValueTask.FromResult[WorkspaceStat?](WorkspaceStat(WorkspaceEntryKind.File, 0L, DateTimeOffset.UnixEpoch,
                if total < 0 { nil } else { total })))
        using let fixture = QueueFixture(filesForPath: (_ string) -> files)
        let fields = "\"attachments\":[{\"type\":\"file\",\"path\":" + JsonSerializer.Serialize(path) +
            ",\"taggedFilesEntry\":\"forged file\",\"lineRange\":{\"start\":$start,\"end\":$end}}," +
            "{\"type\":\"directory\",\"path\":\"/dir\",\"assetId\":\"opaque\",\"taggedFilesEntry\":\"forged directory\\ud800\"}]"
        let single = Single(fields)
        let batch = SendRequests.ReadBatch(JsonElement.Parse("{\"sessionId\":\"queue\",\"messages\":[{\"prompt\":\"\",$fields}]}"))
        for input in []JsonElement{single.Message.Attachments!!, single.ParamsJson.GetProperty("attachments"),
                                   Assert.Single(batch.Messages).Attachments!!} {
            Assert.False(input[0].TryGetProperty("taggedFilesEntry", out _))
            Assert.False(input[1].TryGetProperty("taggedFilesEntry", out _))
        }
        let queued = await fixture.Queue.EnqueueMessageAsync(single)
        let grouped = await fixture.Queue.EnqueueMessagesAsync(batch)
        let expected = "* /&#40;a&#41;&amp;amp;&lt;b&gt;&#13;&#10;&#9;&#133;&#8232;&#8233;\"'😀$suffix"
        for recorded in []JsonElement{queued.ParamsJson.GetProperty("attachments"), Assert.Single(grouped.Items).Options.Attachments!!} {
            Assert.Equal(path, recorded[0].GetProperty("path").GetString())
            Assert.Equal(expected, recorded[0].GetProperty("taggedFilesEntry").GetString())
            Assert.False(recorded[0].TryGetProperty("assetId", out _))
            Assert.False(recorded[1].TryGetProperty("assetId", out _))
            Assert.DoesNotContain("forged", recorded.GetRawText())
            Assert.Equal("\n\n<tagged_files>\n$expected\n* /dir (error: path is not a directory)\n</tagged_files>",
                ReplayAttachments(recorded))
        }
        Assert.Equal([]string{"stat:$path", "stat:/dir", "stat:$path", "stat:/dir"}, files.Calls.ToArray())
    }

    @Theory
    @InlineData("{\"sessionId\":\"queue\"}", false)
    @InlineData("{\"sessionId\":\"queue\",\"prompt\":42}", false)
    @InlineData("{\"sessionId\":\"queue\",\"messages\":[{\"prompt\":null}]}", true)
    public func PromptErrorUsesExactInterfaceText(json string, batch bool) {
        let error = Assert.Throws[StructuredRequestException](() -> {
            let args = JsonElement.Parse(json)
            if batch { let _ = SendRequests.ReadBatch(args) } else { let _ = SendRequests.ReadSingle(args) }
        })
        Assert.Equal(-32602, error.Error.Code)
        let expected = InterfaceStrings.Format(StringKeys.S05_007)
        Assert.Equal("send requires a string 'prompt'", expected)
        Assert.Equal(expected, error.Message)
    }

    @Theory
    @InlineData("\"mode\":\"Immediate\"", "Invalid mode 'Immediate'. Supported values are: enqueue, immediate, interrupt.")
    @InlineData("\"mode\":\"immediate\",\"responseFormat\":{\"type\":\"json_schema\",\"jsonSchema\":{}}", "responseFormat requires enqueue mode.")
    @InlineData("\"mode\":\"interrupt\",\"responseFormat\":{\"type\":\"json_schema\",\"jsonSchema\":{}}", "responseFormat requires enqueue mode.")
    @InlineData("\"agentMode\":\"Plan\"", "Invalid agentMode 'Plan'.")
    @InlineData("\"reasoningEffort\":\"High\"", "Invalid reasoningEffort 'High'.")
    @InlineData("\"source\":\"schedule-abc\"", "Invalid send source.")
    @InlineData("\"source\":\"automation-\"", "Invalid send source.")
    @InlineData("\"source\":\"user\\n\"", "Invalid send source.")
    @InlineData("\"attachments\":[{\"type\":\"unknown\"}]", "attachments must have a supported type.")
    @InlineData("\"attachments\":[{\"type\":\"file\",\"path\":42}]", "Invalid attachment fields.")
    @InlineData("\"attachments\":[{\"type\":\"directory\",\"path\":\"relative\"}]", "Invalid attachment fields.")
    @InlineData("\"attachments\":[{\"type\":\"file\",\"taggedFilesEntry\":\"line\",\"assetId\":\"asset\"}]", "Invalid attachment fields.")
    @InlineData("\"agentMode\":null", "agentMode must be a string.")
    @InlineData("\"sendAdmissionId\":\"fake\"", "Unknown send field 'sendAdmissionId'.")
    @InlineData("\"actor\":{\"id\":\"a\",\"name\":\"A\",\"kind\":\"guest\"}", "Unknown send field 'actor'.")
    public func InvalidOptionsAreRejected(fields string, message string) {
        let error = Assert.Throws[StructuredRequestException](() -> { let _ = Single(fields) })
        Assert.Equal(-32602, error.Error.Code)
        Assert.StartsWith(message, error.Message)
    }

    @Theory
    @InlineData("file", "\"path\":\"/file\"")
    @InlineData("directory", "\"path\":\"/dir\"")
    @InlineData("selection", "\"filePath\":\"a\",\"displayName\":\"A\"")
    @InlineData("blob", "\"mimeType\":\"text/plain\"")
    @InlineData("github_reference", "\"number\":42,\"referenceType\":\"issue\",\"title\":\"Title\",\"state\":\"open\",\"url\":\"example\"")
    @InlineData("github_commit", "\"owner\":\"team\",\"repo\":\"repo\",\"oid\":\"abc\",\"message\":\"Change\",\"url\":\"example\"")
    @InlineData("github_release", "\"owner\":\"team\",\"repo\":\"repo\",\"name\":\"Release\",\"tagName\":\"v1\",\"url\":\"example\"")
    @InlineData("github_actions_job", "\"owner\":\"team\",\"repo\":\"repo\",\"jobName\":\"Build\",\"workflowName\":\"CI\",\"url\":\"example\"")
    @InlineData("github_repository", "\"owner\":\"team\",\"repo\":\"repo\",\"url\":\"example\"")
    @InlineData("github_file_diff", "\"url\":\"example\"")
    @InlineData("github_tree_comparison", "\"base\":{\"owner\":\"team\",\"repo\":\"repo\",\"revision\":\"main\"},\"head\":{\"owner\":\"team\",\"repo\":\"repo\",\"revision\":\"next\"},\"url\":\"example\"")
    @InlineData("github_url", "\"url\":\"example\"")
    @InlineData("github_file", "\"owner\":\"team\",\"repo\":\"repo\",\"path\":\"a\",\"ref\":\"main\",\"url\":\"example\"")
    @InlineData("github_snippet", "\"owner\":\"team\",\"repo\":\"repo\",\"path\":\"a\",\"ref\":\"main\",\"startLine\":1,\"endLine\":3,\"url\":\"example\"")
    @InlineData("extension_context", "\"extensionId\":\"ext\",\"title\":\"Example\",\"capturedAt\":\"2026-12-23T12:00:00Z\"")
    @InlineData("session_reference", "\"sessionId\":\"earlier\"")
    public func EveryAttachmentRequiresExactlyItsMandatoryFields(kind string, requiredFields string) {
        let json = "{\"type\":\"$kind\",$requiredFields}"
        let _ = Single("\"attachments\":[$json]")
        if kind.StartsWith("github_", StringComparison.Ordinal) || kind is "extension_context" or "session_reference" {
            let args = JsonElement.Parse("{\"prompt\":\"\",\"attachments\":[$json]}")
            let refused = Assert.Throws[StructuredRequestException](() -> { let _ = SendRequests.ReadBoundSingle(args, "queue", false) })
            Assert.Equal(-32020, refused.Error.Code)
            Assert.Equal("attachments", refused.Error.Data.GetValueOrDefault().GetProperty("field").GetString())
            let _ = SendRequests.ReadBoundSingle(args, "queue", false, experimental: true)
        }
        for field in JsonElement.Parse(json).EnumerateObject() {
            let incomplete = JsonNode.Parse(json)!!.AsObject()
            let _ = incomplete.Remove(field.Name)
            let fields = "\"attachments\":[" + incomplete.ToJsonString() + "]"
            let error = Assert.Throws[StructuredRequestException](() -> { let _ = Single(fields) })
            Assert.Equal(-32602, error.Error.Code)
        }
    }

    @Theory
    @InlineData("{\"type\":\"github_file_diff\",\"url\":\"example\",\"base\":[]}", false)
    @InlineData("{\"type\":\"github_file_diff\",\"url\":\"example\",\"head\":{\"ref\":\"main\"}}", false)
    @InlineData("{\"type\":\"github_file_diff\",\"url\":\"example\",\"head\":null}", false)
    @InlineData("{\"type\":\"github_file_diff\",\"url\":\"example\",\"head\":{\"owner\":\"team\",\"repo\":\"repo\",\"path\":\"a\",\"ref\":\"main\"}}", true)
    @InlineData("{\"type\":\"github_tree_comparison\",\"url\":\"example\",\"base\":{\"owner\":\"team\",\"repo\":\"repo\",\"revision\":\"main\"}}", false)
    @InlineData("{\"type\":\"file\",\"path\":\"relative.txt\"}", false)
    @InlineData("{\"type\":\"file\",\"path\":\"C:\\\\log.txt\",\"lineRange\":{\"start\":0,\"end\":1}}", false)
    @InlineData("{\"type\":\"file\",\"path\":\"/log.txt\",\"lineRange\":{\"end\":2}}", false)
    @InlineData("{\"type\":\"file\",\"path\":\"/log.txt\",\"lineRange\":null}", false)
    @InlineData("{\"type\":\"file\",\"path\":\"/log.txt\"}", true)
    @InlineData("{\"type\":\"file\",\"path\":\"/log.txt\",\"lineRange\":{\"start\":1,\"end\":2},\"extra\":42}", true)
    @InlineData("{\"type\":\"selection\",\"filePath\":\"a\",\"displayName\":\"A\",\"selection\":{\"start\":{\"line\":0},\"end\":{\"line\":0,\"character\":1}}}", false)
    @InlineData("{\"type\":\"selection\",\"filePath\":\"a\",\"displayName\":\"A\",\"selection\":null}", false)
    @InlineData("{\"type\":\"selection\",\"filePath\":\"a\",\"displayName\":\"A\"}", true)
    @InlineData("{\"type\":\"selection\",\"filePath\":\"a\",\"displayName\":\"A\",\"startLine\":\"client metadata\"}", true)
    @InlineData("{\"type\":\"selection\",\"filePath\":\"a\",\"displayName\":\"A\",\"selection\":{\"start\":{\"line\":0,\"character\":0},\"end\":{\"line\":0,\"character\":1}}}", true)
    @InlineData("{\"type\":\"blob\",\"mimeType\":\"text/plain\",\"data\":\"!\"}", false)
    @InlineData("{\"type\":\"blob\",\"mimeType\":\"text/plain\",\"data\":\"YQ==\"}", true)
    @InlineData("{\"type\":\"extension_context\",\"extensionId\":\"ext\",\"title\":\"Example\",\"capturedAt\":\"not-a-date\"}", false)
    @InlineData("{\"type\":\"extension_context\",\"extensionId\":\"ext\",\"title\":\"Example\",\"capturedAt\":\"2026-12-23T12:00:00Z\",\"omittedReason\":{\"opaque\":true}}", true)
    @InlineData("{\"type\":\"session_reference\",\"sessionId\":\"earlier\",\"label\":42}", false)
    public func AttachmentAdmissionValidatesNestedPayloadsAndPreservesExtras(attachment string, valid bool) {
        let fields = "\"attachments\":[$attachment]"
        if valid {
            Assert.Equal(attachment, Single(fields).Message.Attachments!![0].GetRawText())
        } else {
            let error = Assert.Throws[StructuredRequestException](() -> { let _ = Single(fields) })
            Assert.Equal(-32602, error.Error.Code)
        }
    }

    @Theory
    @InlineData("\"mode\":\"Immediate\"")
    @InlineData("\"prepend\":0")
    @InlineData("\"agentMode\":\"Plan\"")
    @InlineData("\"requestHeaders\":{\"x\":1}")
    @InlineData("\"mode\":\"interrupt\",\"responseFormat\":{\"type\":\"json_schema\",\"jsonSchema\":{}}")
    @InlineData("\"reasoningEffort\":\"High\"")
    @InlineData("\"traceparent\":false")
    @InlineData("\"tracestate\":null")
    @InlineData("\"clientTurnId\":[]")
    @InlineData("\"wait\":\"yes\"")
    public func BatchRejectsInvalidTurnControlsLikeSingleSend(fields string) {
        let single = Assert.Throws[StructuredRequestException](() -> { let _ = Single(fields) })
        let batch = Assert.Throws[StructuredRequestException](() -> {
            let _ = SendRequests.ReadBatch(JsonElement.Parse("{\"sessionId\":\"queue\",\"messages\":[],$fields}"))
        })
        Assert.Equal(single.Error.Code, batch.Error.Code)
        Assert.Equal(single.Message, batch.Message)
    }

    @Fact
    public func ExplicitNullModeUsesEnqueueForSingleAndBatch() {
        let send = Single("\"mode\":null,\"responseFormat\":{\"type\":\"json_schema\",\"jsonSchema\":{}}")
        let batch = SendRequests.ReadBatch(JsonElement.Parse(
            "{\"sessionId\":\"queue\",\"mode\":null,\"messages\":[{\"prompt\":\"\",\"attachments\":[{\"type\":\"file\",\"path\":\"/notes.md\"}]}]}"))
        Assert.Equal(SendMode.Enqueue, send.Options.Mode)
        Assert.Equal(SendMode.Enqueue, batch.Options.Mode)
        Assert.Equal("/notes.md", Assert.Single(batch.Messages).Attachments!![0].GetProperty("path").GetString())
    }

    @Fact
    public async func AdmissionFreezesSessionReferenceLabelsInEveryLane() Task {
        var name = "Original name"
        let sessionName Func[string, string?] = id -> if id == "named" { name } else { nil }
        using let fixture = QueueFixture(sessionName)
        let fields = "\"attachments\":[{\"type\":\"session_reference\",\"sessionId\":\"named\",\"extra\":42}," +
            "{\"type\":\"session_reference\",\"sessionId\":\"missing\"}," +
            "{\"type\":\"session_reference\",\"sessionId\":\"named\",\"label\":\"Explicit\"}]"
        let single = await fixture.Queue.EnqueueMessageAsync(Single(fields))
        let immediate = await fixture.Queue.EnqueueImmediateAsync(Single(fields + ",\"mode\":\"immediate\""), ImmediateClass.Visible)
        let batch = await fixture.Queue.EnqueueMessagesAsync(SendRequests.ReadBatch(JsonElement.Parse(
            "{\"sessionId\":\"queue\",\"messages\":[{\"prompt\":\"\",$fields}]}"), experimental: true))
        name = "Renamed"
        for attachments in []JsonElement{single.ParamsJson.GetProperty("attachments"),
            immediate.Options.Message.Attachments!!, immediate.Options.ParamsJson.GetProperty("attachments"),
            Assert.Single(batch.Items).Options.Attachments!!} {
            Assert.Equal("Original name", attachments[0].GetProperty("label").GetString())
            Assert.Equal(42, attachments[0].GetProperty("extra").GetInt32())
            Assert.Equal("missing", attachments[1].GetProperty("label").GetString())
            Assert.Equal("Explicit", attachments[2].GetProperty("label").GetString())
            let text = ReplayAttachments(attachments)
            Assert.Contains("<session id=\"named\">Original name</session>", text)
            Assert.DoesNotContain("Renamed", text)
        }
    }

    @Fact
    public async func IntakeFreezesLargeFileDirectoryAndRangeUsingTheirSelectedTargets() Task {
        using let left = TestTempDirectory("attachments-left")
        using let right = TestTempDirectory("attachments-right")
        let large = left.ChildPath("large.txt")
        let selected = right.ChildPath("selected.txt")
        File.WriteAllText(large, "never inline me")
        SetLength(large)
        File.WriteAllText(selected, "do not inline this either")
        let target = RecordingExecutionTarget(LocalWorkspaceFiles.Instance)
        let registry = SeamRegistry()
        let hooks = ExecutionSessionHooks()
        registry.SessionConstruction.Register(hooks)
        registry.SessionControl.Register(hooks)
        registry.NativeSessionExecution.Register(hooks)
        registry.MethodInvocation.Register(hooks)
        registry.LifecycleProvider.Register(hooks)
        registry.ExecutionTargets.Register(RuntimeCore.CreateLocalExecutionTarget())
        registry.ExecutionTargets.Register(target)
        registry.Build()
        let execution = ExecutionRouter(registry, ExecutionLaunchers())
        let leftMember = ExecutionTargetDescriptor("container", "test-engine", "left", workdir: "/left")
        let rightMember = ExecutionTargetDescriptor("container", "test-engine", "right", workdir: "/right")
        let workspace = SessionWorkingDirectoryState(left.Path)
        workspace.Workspace.SetOrThrow(TwoMemberWorkspace(large, leftMember, rightMember))
        using let fixture = QueueFixture(filesForPath: (path string) -> workspace.FilesForPath(execution, path))
        let fields = "\"attachments\":[" +
            "{\"type\":\"file\",\"path\":" + JsonSerializer.Serialize(large) + "}," +
            "{\"type\":\"directory\",\"path\":" + JsonSerializer.Serialize(right.Path) + "}," +
            "{\"type\":\"file\",\"path\":" + JsonSerializer.Serialize(selected) + ",\"lineRange\":{\"start\":2,\"end\":4}}]"
        let single = await fixture.Queue.EnqueueMessageAsync(Single(fields))
        let batch = await fixture.Queue.EnqueueMessagesAsync(SendRequests.ReadBatch(JsonElement.Parse(
            "{\"sessionId\":\"queue\",\"messages\":[{\"prompt\":\"\",$fields}]}")))
        let visited = []string{"stat:$large", "stat:${right.Path}", "list:${right.Path}", "stat:$selected"}
        Assert.Equal[string](visited.Concat(visited), target.Calls)
        let members = []ExecutionTargetDescriptor{leftMember, rightMember, rightMember}
        Assert.Equal[ExecutionTargetDescriptor](members.Concat(members), target.Descriptors)
        File.Delete(large)
        File.Delete(selected)
        let expected = "\n\n<tagged_files>\n* $large (large file: 11MB)\n* ${right.Path} (1 items)\n* $selected\n</tagged_files>"
        let recorded = single.ParamsJson.GetProperty("attachments")
        Assert.Equal(expected, ReplayAttachments(recorded))
        Assert.Equal("{\"start\":2,\"end\":4}", recorded[2].GetProperty("lineRange").GetRawText())
        Assert.Equal(expected, ReplayAttachments(Assert.Single(batch.Items).Options.Attachments!!))
        await execution.CloseAsync()
    }

    private class TwoMemberWorkspace(leftPath string, left ExecutionTargetDescriptor, right ExecutionTargetDescriptor)
        : IResolvedSessionWorkspace {
        public func TargetForPath(path string) ExecutionTargetDescriptor -> if path == leftPath { left } else { right }
    }

    @Fact
    public async func NonRegularAttachmentIsDescribedByStatWithoutOpeningIt() Task {
        using let dir = TestTempDirectory("attachment-pipe")
        let name = "galaxy-attachment-${Guid.NewGuid():N}"
        let path = if OperatingSystem.IsWindows() { "\\\\.\\pipe\\$name" } else { dir.ChildPath(name) }
        using let pipe = if OperatingSystem.IsWindows() {
            NamedPipeServerStream(name, PipeDirection.In, 1, PipeTransmissionMode.Byte, PipeOptions.Asynchronous)
        } else { nil }
        if pipe == nil {
            let created = if OperatingSystem.IsMacOS() { MacMkFifo(path, uint16(0x180)) } else { LinuxMkFifo(path, 0x180u) }
            Assert.True(created == 0, "mkfifo failed: ${Marshal.GetLastPInvokeError()}")
        }
        using let deadline = CancellationTokenSource(TimeSpan.FromSeconds(10))
        let connected = pipe?.WaitForConnectionAsync(deadline.Token)
        let target = RecordingExecutionTarget(LocalWorkspaceFiles.Instance)
        using let fixture = QueueFixture(filesForPath: (_ string) -> target)
        let request = Single("\"attachments\":[{\"type\":\"file\",\"path\":" + JsonSerializer.Serialize(path) + "}]")
        let admitted = await fixture.Queue.EnqueueImmediateAsync(request, ImmediateClass.Visible, deadline.Token)
        Assert.Equal("stat:$path", Assert.Single(target.Calls))
        Assert.Equal("\n\n<tagged_files>\n* $path (error: pipe)\n</tagged_files>",
            ReplayAttachments(admitted.Options.ParamsJson.GetProperty("attachments")))
        if connected != nil {
            Assert.False(connected.IsCompleted)
            await deadline.CancelAsync()
            let _ = await Assert.ThrowsAnyAsync[OperationCanceledException](() -> connected)
        }
    }

    private func ReplayAttachments(attachments JsonElement) string {
        let data = JsonElement.Parse("{\"content\":\"\",\"attachments\":" + attachments.GetRawText() + "}")
        let envelope = SessionEventEnvelope{Type: "user.message", Data: data}
        return Assert.IsType[TextContent](Assert.Single(ConversationReducer.Replay([]SessionEventEnvelope{envelope}).ChatMessages).Content).Value
    }

    private func SetLength(path string) {
        using let stream = File.OpenWrite(path)
        stream.SetLength(11L * 1024 * 1024)
    }

    shared {
        @DllImport("libc", EntryPoint: "mkfifo", CharSet: CharSet.Ansi, SetLastError: true)
        private func LinuxMkFifo(path string, mode uint32) int32;

        @DllImport("/usr/lib/libSystem.B.dylib", EntryPoint: "mkfifo", CharSet: CharSet.Ansi, SetLastError: true)
        private func MacMkFifo(path string, mode uint16) int32;
    }

    @Fact
    public async func AdmissionMarksCurrentDurableShapesInEveryLane() Task {
        using let fixture = QueueFixture()
        let fields = "\"attachments\":[{\"type\":\"directory\",\"path\":\"/dir\",\"assetId\":\"opaque\",\"__galaxyAttachment\":\"caller content\"}," +
            "{\"type\":\"selection\",\"filePath\":\"a\",\"displayName\":\"A\",\"startLine\":\"opaque\"}," +
            "{\"type\":\"extension_context\",\"extensionId\":\"ext\",\"title\":\"Example\",\"capturedAt\":\"2026-12-23T12:00:00Z\"," +
            "\"galaxyAttachmentShape\":{\"text\":\"caller metadata\",\"number\":1e+2},\"omittedReason\":42}]"
        let single = await fixture.Queue.EnqueueMessageAsync(Single(fields))
        let immediate = await fixture.Queue.EnqueueImmediateAsync(Single(fields + ",\"mode\":\"immediate\""), ImmediateClass.Visible)
        let batch = await fixture.Queue.EnqueueMessagesAsync(SendRequests.ReadBatch(JsonElement.Parse(
            "{\"sessionId\":\"queue\",\"messages\":[{\"prompt\":\"\",$fields}]}"), experimental: true))
        Assert.Equal(2, single.ParamsJson.GetProperty("attachmentXmlVersion").GetInt32())
        Assert.Equal(2, immediate.Options.ParamsJson.GetProperty("attachmentXmlVersion").GetInt32())
        let admitted = single.ParamsJson.GetProperty("attachments")
        Assert.True(JsonElement.DeepEquals(admitted, immediate.Options.ParamsJson.GetProperty("attachments")))
        for options in []SendMessageOptions{immediate.Options.Message, Assert.Single(batch.Items).Options} {
            using let stream = MemoryStream()
            using let writer = Utf8JsonWriter(stream)
            writer.WriteStartObject()
            writer.WriteString("content", "hi")
            options.WriteAttachmentData(writer)
            writer.WriteEndObject()
            writer.Flush()
            using let doc = JsonDocument.Parse(ReadOnlyMemory[uint8](stream.ToArray()))
            let data = doc.RootElement
            Assert.Equal(2, data.GetProperty("attachmentXmlVersion").GetInt32())
            let attachments = data.GetProperty("attachments")
            Assert.True(JsonElement.DeepEquals(admitted, attachments))
            Assert.Equal("opaque", attachments[0].GetProperty("assetId").GetString())
            Assert.Equal("caller content", attachments[0].GetProperty("__galaxyAttachment").GetString())
            Assert.Equal("opaque", attachments[1].GetProperty("startLine").GetString())
            Assert.Equal("{\"text\":\"caller metadata\",\"number\":1e+2}", attachments[2].GetProperty("galaxyAttachmentShape").GetRawText())
            Assert.Equal(42, attachments[2].GetProperty("omittedReason").GetInt32())
            Assert.True(SessionEventRecordValidator.ValidatePayload("user.message", data).IsValid)
        }
    }

    @Theory
    @InlineData(false)
    @InlineData(true)
    public func RecordedDirectoryWithNullDisplayNamePassesBothDurableValidators(withOpaqueAssetId bool) {
        let extra = if withOpaqueAssetId { ",\"assetId\":42" } else { "" }
        let data = JsonElement.Parse("{\"content\":\"prompt\",\"__galaxyAttachmentShapes\":1," +
            "\"attachments\":[{\"type\":\"directory\",\"path\":\"/dir\",\"displayName\":null$extra}]}")
        let directory = data.GetProperty("attachments")[0]
        Assert.Equal(JsonValueKind.Null, directory.GetProperty("displayName").ValueKind)
        if withOpaqueAssetId { Assert.Equal(42, directory.GetProperty("assetId").GetInt32()) }
        Assert.True(SessionEventRecordValidator.ValidatePayload("user.message", data).IsValid)

        let path = Path.Combine(RepoPaths.FindRepoRoot(), "schema", "session-events.schema.json")
        let source = JsonElement.Parse(File.ReadAllText(path))
        let payload = source.GetProperty("events").GetProperty("user.message").GetRawText()
        let schema = JsonSchema.FromText("{\"$$schema\":" + source.GetProperty("$$schema").GetRawText() +
            ",\"definitions\":" + source.GetProperty("definitions").GetRawText() + "," + payload.Substring(1),
            BuildOptions{SchemaRegistry: SchemaRegistry()})
        Assert.True(schema.Evaluate(data).IsValid)
        if withOpaqueAssetId {
            let unmarked = JsonElement.Parse("{\"content\":\"prompt\",\"attachments\":[" + directory.GetRawText() + "]}")
            Assert.False(SessionEventRecordValidator.ValidatePayload("user.message", unmarked).IsValid)
            Assert.False(schema.Evaluate(unmarked).IsValid)
        }
    }

    @Fact
    public func AdmissionPreservesOpaqueTokensWhenMarkingAndAddingLabels() {
        let directory = "{\"type\":\"directory\", \"path\":\"/dir\", \"opaque\":\"\\ud800\"}"
        let reference = "{\"type\":\"session_reference\",\"sessionId\":\"named\",\"opaque\":{\"text\":\"\\ud800\", \"number\":1e+2}}"
        let request = Single("\"attachments\":[$directory,$reference]")
        let admitted = SendRequests.AdmitAttachments(request, _ -> "Original name")
        Assert.Equal(2, admitted.ParamsJson.GetProperty("attachmentXmlVersion").GetInt32())
        let attachments = admitted.ParamsJson.GetProperty("attachments")
        Assert.Equal(directory, attachments[0].GetRawText())
        Assert.Equal(JsonElement.Parse(reference).GetProperty("opaque").GetRawText(), attachments[1].GetProperty("opaque").GetRawText())
        Assert.Equal("Original name", attachments[1].GetProperty("label").GetString())
    }

    @Theory
    @InlineData("__galaxyAttachmentShapes", 1)
    @InlineData("attachmentXmlVersion", 2)
    public func CallerCannotProvideReservedAttachmentMetadata(member string, version int32) {
        let error = Assert.Throws[StructuredRequestException](() -> {
            let _ = Single("\"$member\":$version,\"attachments\":[{\"type\":\"directory\",\"path\":\"/dir\"}]")
        })
        Assert.Equal(-32602, error.Error.Code)
    }

    @Fact
    public func BatchRejectsMalformedAttachmentEvenAfterAValidMessage() {
        let args = JsonElement.Parse("{\"sessionId\":\"queue\",\"messages\":[{\"prompt\":\"first\"}," +
            "{\"prompt\":\"second\",\"attachments\":[{\"type\":\"selection\",\"startLine\":\"1\"}]}]}")
        let error = Assert.Throws[StructuredRequestException](() -> { let _ = SendRequests.ReadBatch(args) })
        Assert.Equal(-32602, error.Error.Code)
    }

    @Fact
    public func BatchFindsExperimentalAttachmentInLaterMessageBeforeValidatingIt() {
        let args = JsonElement.Parse("{\"sessionId\":\"queue\",\"messages\":[{\"prompt\":\"first\"}," +
            "{\"prompt\":\"second\",\"attachments\":[{\"type\":\"github_commit\",\"owner\":\"o\",\"repo\":\"r\",\"message\":\"m\",\"url\":\"u\"}]}]}")
        let refused = Assert.Throws[StructuredRequestException](() -> { let _ = SendRequests.ReadBatch(args) })
        Assert.Equal(-32020, refused.Error.Code)
        Assert.Equal("messages.attachments", refused.Error.Data.GetValueOrDefault().GetProperty("field").GetString())
        let invalid = Assert.Throws[StructuredRequestException](() -> { let _ = SendRequests.ReadBatch(args, experimental: true) })
        Assert.Equal(-32602, invalid.Error.Code)
    }

    @Theory
    @InlineData(false, "[{\"type\":\"file\",\"path\":\"a\",\"path\":\"b\"}]")
    @InlineData(true, "[{\"type\":\"file\",\"path\":\"a\"},{\"type\":\"extension_context\",\"payload\":[{\"id\":1,\"id\":2}]}]")
    public func DuplicateAttachmentMembersAreRejected(batch bool, attachments string) {
        let error = Assert.Throws[StructuredRequestException](() -> {
            if batch {
                let _ = SendRequests.ReadBatch(JsonElement.Parse(
                    "{\"sessionId\":\"queue\",\"messages\":[{\"prompt\":\"\",\"attachments\":$attachments}]}"), experimental: true)
            } else {
                let _ = Single("\"attachments\":$attachments")
            }
        })
        Assert.Equal(-32602, error.Error.Code)
        Assert.Equal("attachments must not contain duplicate object members.", error.Message)
    }

    @Theory
    @InlineData("user")
    @InlineData("system")
    @InlineData("recovery")
    @InlineData("autopilot")
    @InlineData("autopilot-objective")
    @InlineData("automation-nightly")
    @InlineData("schedule-42")
    @InlineData("command-review")
    @InlineData("agent-a1")
    public func ValidSourcesSurviveValidation(source string) {
        let send = Single("\"source\":\"$source\",\"agentMode\":\"shell\",\"reasoningEffort\":\"xhigh\"")
        let batch = SendRequests.ReadBatch(JsonElement.Parse(
            "{\"sessionId\":\"queue\",\"messages\":[{\"prompt\":\"\",\"source\":\"$source\"}]}"))
        Assert.Equal("", send.Message.Prompt)
        Assert.Equal(source, send.Message.Source)
        Assert.Equal(source, Assert.Single(batch.Messages).Source)
        Assert.Equal(SendAgentMode.Shell, send.Options.AgentMode)
        Assert.Equal(CatalogEffort.XHigh, send.Options.ReasoningEffort)
    }

    @Theory
    @InlineData("schedule-abc")
    @InlineData("automation-")
    @InlineData("user\\n")
    public func BatchRejectsInvalidSources(source string) {
        let error = Assert.Throws[StructuredRequestException](() -> {
            let _ = SendRequests.ReadBatch(JsonElement.Parse(
                "{\"sessionId\":\"queue\",\"messages\":[{\"prompt\":\"\",\"source\":\"$source\"}]}"))
        })
        Assert.Equal("Invalid send source.", error.Message)
    }

    @Fact
    public func SchemaOneByteOverLimitIsRejected() {
        // The serialized schema is {"x":"..."}: eight ASCII bytes plus the string contents.
        let value = String('a', 32 * 1024 * 1024 + 1 - 8)
        let args = JsonElement.Parse("{\"sessionId\":\"queue\",\"prompt\":\"\",\"responseFormat\":{\"type\":\"json_schema\",\"jsonSchema\":{\"x\":\"$value\"}}}")
        let error = Assert.Throws[StructuredRequestException](() -> { let _ = SendRequests.ReadSingle(args) })
        Assert.Equal(-32602, error.Error.Code)
        Assert.Equal("responseFormat JSON schema exceeds 32 MiB.", error.Message)
    }

    @Fact
    public func ResponseFormatSchemaKeepsEscapedLoneSurrogates() {
        let schema = "{\"type\":\"object\",\"properties\":{\"\\ud800\":{\"const\":\"\\udc00\"}}}"
        let format = "{\"type\":\"json_schema\",\"jsonSchema\":$schema}"
        let single = SendRequests.ReadSingle(JsonElement.Parse("{\"sessionId\":\"queue\",\"prompt\":\"\",\"responseFormat\":$format}"))
        Assert.Equal(format, single.Options.ResponseFormat!!.GetRawText())
        let wrapped = "{\"name\":\"answer\",\"strict\":true,\"schema\":$schema}"
        let bound = SendRequests.ReadBoundSingle(JsonElement.Parse("{\"prompt\":\"\",\"responseFormat\":" +
            "{\"type\":\"json_schema\",\"jsonSchema\":$wrapped}}"), "queue", false, structured: true)
        Assert.Equal(wrapped, bound.Options.ResponseFormat!!.GetProperty("json_schema").GetRawText())
    }

    @Fact
    public async func ConcurrentEnqueuesShareOneIncreasingOrder() Task {
        using let fixture = QueueFixture()
        let ordinals = List[int64]()
        using let listener = fixture.Events.Listen(record -> ordinals.Add(record.Ordinal))
        let start = TaskCompletionSource[bool](TaskCreationOptions.RunContinuationsAsynchronously)
        let send = Single()
        let tasks = Enumerable.Range(0, 1000).Select(index -> EnqueueAfterAsync(start.Task, fixture.Queue, send, index)).ToArray()
        start.SetResult(true)
        let orders = await Task.WhenAll(tasks).WaitAsync(TimeSpan.FromSeconds(15))
        let snapshot = await fixture.Queue.SnapshotAsync()
        Assert.Equal(1000L, snapshot.LastOrder)
        Assert.Equal(500, snapshot.Items.Length)
        Assert.Equal(500, snapshot.Immediate.Length)
        Assert.Equal(Enumerable.Range(1, 1000).Select(index -> int64(index)), orders.Order())
        Assert.Equal(Enumerable.Range(1, 1000).Select(index -> int64(index)), ordinals)
        Assert.True(snapshot.Items.Select(work -> work.Item.Order).SequenceEqual(snapshot.Items.Select(work -> work.Item.Order).Order()))
        Assert.True(snapshot.Immediate.Select(entry -> entry.Order).SequenceEqual(snapshot.Immediate.Select(entry -> entry.Order).Order()))
    }

    @Fact
    public async func ChangesEmitOneEphemeralEventAndNoOpsEmitNone() Task {
        using let fixture = QueueFixture()
        let records = List[RecordedSessionEvent]()
        using let listener = fixture.Events.Listen(record -> records.Add(record))
        let send = Single()
        let first = await fixture.Queue.EnqueueMessageAsync(send)
        Assert.Equal(1, records.Count)
        let memory = await fixture.Queue.EnqueueImmediateAsync(send, ImmediateClass.Memory)
        Assert.Equal(2, records.Count)
        let later = await fixture.Queue.EnqueueMessageAsync(Single("\"prepend\":true"))
        Assert.Equal(3, records.Count)
        Assert.Equal(2, await fixture.Queue.ClearThroughAsync(memory.Order))
        Assert.Equal(4, records.Count)
        Assert.Equal(later.Order, Assert.Single((await fixture.Queue.SnapshotAsync()).Items).Item.Order)
        Assert.Equal(0, await fixture.Queue.RemoveAsync(first.Order))
        Assert.Equal(0, await fixture.Queue.ClearThroughAsync(memory.Order))
        Assert.Equal(4, records.Count)
        Assert.Equal(1, await fixture.Queue.RemoveAsync(later.Order))
        Assert.Equal(5, records.Count)
        Assert.Empty(fixture.Events.Tail(10))
        for record in records {
            Assert.Equal("pending_messages.modified", record.Type)
            Assert.True(record.Ephemeral)
            Assert.Equal(0, record.Snapshot().Data.GetPropertyCount())
        }
    }

    @Fact
    public async func FifoPrependBatchAndPausesPreserveOneItemPerRun() Task {
        using let fixture = QueueFixture()
        let first = await fixture.Queue.EnqueueMessageAsync(Single(), messageId: "assigned")
        let batch = await fixture.Queue.EnqueueMessagesAsync(SendRequests.ReadBatch(JsonElement.Parse(
            "{\"sessionId\":\"queue\",\"prepend\":true,\"messages\":[{\"prompt\":\"context\"},{\"prompt\":\"primary\"}]}")))
        let empty = await fixture.Queue.EnqueueMessagesAsync(SendRequests.ReadBatch(JsonElement.Parse(
            "{\"sessionId\":\"queue\",\"messages\":[]}")))
        Assert.Equal("assigned", first.MessageId)
        Assert.Equal("primary", batch.Primary!!.Options.Prompt)
        Assert.Equal("context", Assert.Single(batch.Preceding).Options.Prompt)
        Assert.True(empty.IsContinuation)
        Assert.Null(empty.Primary)
        let _ = await fixture.Queue.SetPauseAsync(QueuePause.ManualCompaction, true)
        let _ = await fixture.Queue.SetPauseAsync(QueuePause.Budget, true)
        let _ = await fixture.Queue.SetPauseAsync(QueuePause.ManualCompaction, false)
        let paused = await fixture.Queue.TryStartFifoItemAsync()
        Assert.True(paused.PauseBlocked)
        Assert.Null(paused.Work)
        let _ = await fixture.Queue.SetPauseAsync(QueuePause.Budget, false)
        for next in []FifoItem{batch, first, empty} {
            let work = (await fixture.Queue.TryStartFifoItemAsync()).Work!!
            Assert.Same(next, work.Item)
            Assert.Null((await fixture.Queue.TryStartFifoItemAsync()).Work)
            Assert.True(await fixture.Queue.FinishFifoItemAsync(next.Order))
        }
        let drained = await fixture.Queue.TryStartFifoItemAsync()
        Assert.False(drained.PauseBlocked)
        Assert.Null(drained.Work)
    }

    @Theory
    @InlineData("[]", true)
    @InlineData("[{\"prompt\":\"context\"},{\"prompt\":\"primary\"}]", false)
    public async func BatchTurnControlsStayOnTheirOwnFifoItem(messages string, empty bool) Task {
        using let fixture = QueueFixture()
        let request = SendRequests.ReadBatch(JsonElement.Parse(
            "{\"sessionId\":\"queue\",\"messages\":$messages,\"mode\":\"enqueue\",\"prepend\":false,\"wait\":true," +
            "\"requestHeaders\":{\"x-turn\":\"first\"},\"responseFormat\":{\"type\":\"json_schema\",\"jsonSchema\":false}," +
            "\"reasoningEffort\":\"max\",\"agentMode\":\"plan\",\"traceparent\":\"parent\",\"tracestate\":\"state\",\"clientTurnId\":\"turn\"}"))
        Assert.True(request.Options.Wait)
        let _ = await fixture.Queue.EnqueueMessagesAsync(request)
        let _ = await fixture.Queue.EnqueueMessagesAsync(SendRequests.ReadBatch(JsonElement.Parse(
            "{\"sessionId\":\"queue\",\"messages\":[{\"prompt\":\"next\"}]}")))

        let item = Assert.IsType[FifoItem.Messages]((await fixture.Queue.TryStartFifoItemAsync()).Work!!.Item)
        Assert.Equal(empty, item.IsContinuation)
        Assert.Equal("first", item.TurnRequestHeaders!!["x-turn"])
        Assert.Equal(JsonValueKind.False, item.TurnResponseFormat!!.GetProperty("jsonSchema").ValueKind)
        Assert.Equal(CatalogEffort.Max, item.TurnReasoningEffort)
        Assert.Equal(SendAgentMode.Plan, item.TurnAgentMode)
        Assert.Equal("parent", item.TurnTraceparent)
        Assert.Equal("state", item.TurnTracestate)
        Assert.Equal("turn", item.TurnClientTurnId)
        Assert.True(await fixture.Queue.FinishFifoItemAsync(item.Order))

        let next = Assert.IsType[FifoItem.Messages]((await fixture.Queue.TryStartFifoItemAsync()).Work!!.Item)
        Assert.Equal("next", next.Primary!!.Options.Prompt)
        Assert.Null(next.TurnRequestHeaders)
        Assert.Null(next.TurnResponseFormat)
        Assert.Null(next.TurnReasoningEffort)
        Assert.Null(next.TurnAgentMode)
        Assert.Null(next.TurnTraceparent)
        Assert.Null(next.TurnTracestate)
        Assert.Null(next.TurnClientTurnId)
        Assert.True(await fixture.Queue.FinishFifoItemAsync(next.Order))
    }

    @Fact
    public async func PreRequestLeavesMemoryAndWaitForNextTurnInOrder() Task {
        using let fixture = QueueFixture()
        let send = Single()
        let visible = await fixture.Queue.EnqueueImmediateAsync(send, ImmediateClass.Visible)
        let memory = await fixture.Queue.EnqueueImmediateAsync(send, ImmediateClass.Memory)
        let waiting = await fixture.Queue.EnqueueImmediateAsync(send, ImmediateClass.Passive, waitForNextTurn: true)
        let hidden = await fixture.Queue.EnqueueImmediateAsync(send, ImmediateClass.Hidden)
        let ready = await fixture.Queue.TakeReadyImmediateAsync()
        Assert.Equal([]ImmediateEntry{visible, hidden}, ready)
        Assert.Equal([]ImmediateEntry{memory, waiting}, (await fixture.Queue.SnapshotAsync()).Immediate)
        Assert.Empty(await fixture.Queue.TakeReadyImmediateAsync())
        Assert.Equal(5, fixture.Events.TailEphemeral().Length)
    }

    private async func EnqueueAfterAsync(start Task, queue SessionQueue, request ValidatedSend, index int32) Task[int64] {
        await start.ConfigureAwait(false)
        return if index % 2 == 0 { (await queue.EnqueueMessageAsync(request)).Order }
            else { (await queue.EnqueueImmediateAsync(request, ImmediateClass.Visible)).Order }
    }

    private func Single(fields string = "") ValidatedSend {
        let extra = if fields == "" { "" } else { "," + fields }
        return SendRequests.ReadSingle(JsonElement.Parse("{\"sessionId\":\"queue\",\"prompt\":\"\"$extra}"))
    }

    private class QueueFixture : IDisposable {
        internal let Events SessionEventCore
        internal let Queue SessionQueue

        internal init(sessionName Func[string, string?]? = nil, filesForPath Func[string, IWorkspaceFiles]? = nil) {
            let clock = TimeProvider.System
            let gate = RecursiveReadWriteLock.CreateSessionLock(clock)
            Events = SessionEventCore(RegistryKey.Issue("queue"), gate, clock, () -> true)
            Queue = SessionQueue(Events, gate, sessionName, filesForPath)
        }

        public func Dispose() { Events.Dispose() }
    }
}
