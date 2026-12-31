package Galaxy.Base.Tests.Protocol

import Galaxy.Base.Configuration
import Galaxy.Base.Strings
import Galaxy.Base.Tools
import Galaxy.Runtime.Core
import Galaxy.Runtime.Core.Events
import Galaxy.Runtime.Core.Providers
import Galaxy.Testing.Common
import System
import System.IO
import System.Linq
import System.Text.Json
import System.Text.Json.Nodes
import System.Threading
import System.Threading.Tasks
import UglyToad.PdfPig.Core
import UglyToad.PdfPig.Fonts.Standard14Fonts
import UglyToad.PdfPig.Writer
import Xunit

public class ViewToolTests {
    @Fact
    public async func LiveReadPermissionCanBeListedAndSettledBeforeStat() Task {
        using let watchdog = CancellationTokenSource(TestWatchdog.Timeout)
        let process = ProcessScope(HostScopeFixture.CreateRegistry(RuntimeCore.CreateStandaloneHostProtocolEngine()))
        await using let engine = process.OpenEngine(LaunchConfiguration())
        using let connection = engine.OpenConnection(authenticated: true)
        let _ = await SessionCreate.CreateAsync(connection, JsonElement.Parse(
            "{\"sessionId\":\"view-permission\",\"availableTools\":[\"view\"],\"requestPermission\":true}"), watchdog.Token)
        using let session = engine.FindSession("view-permission")!!
        let live = session.Route!!
        let ready = TaskCompletionSource[JsonElement](TaskCreationOptions.RunContinuationsAsynchronously)
        using let events = live.Events.Listen((record RecordedSessionEvent) -> {
            if record.Type == "permission.requested" { let _ = ready.TrySetResult(record.Snapshot().Data) }
        })
        let files = RecordingExecutionTarget(resolve: (path string) -> path)
        let path = Path.Join(AppContext.BaseDirectory, "missing")
        let tool = Create(files, authorize: (request ViewReadPermission, token CancellationToken) ->
            ViewPermission.AskAsync(live, request, nil, token))
        let input = JsonObject()
        input["path"] = JsonValue.Create(path)
        let pending = tool.InvokeAsync(TurnToolCall("live-read", "view", input.ToJsonString(), false, nil, nil), watchdog.Token)
        let requested = await ready.Task.WaitAsync(watchdog.Token)
        let id = requested.GetProperty("requestId").GetString()
        Assert.Equal("read", requested.GetProperty("permissionRequest").GetProperty("kind").GetString())
        Assert.Empty(files.Calls)
        let listed = Assert.IsType[NativeResult](connection.Dispatch("session.permissions.pendingRequests",
            JsonElement.Parse("{}"), session, watchdog.Token))
        let items = (await listed.Response.WaitAsync(watchdog.Token)).GetProperty("items")
        Assert.Equal(id, items[0].GetProperty("requestId").GetString())
        let args = JsonElement.Parse("{\"requestId\":\"$id\",\"result\":{\"kind\":\"approve-once\"}}")
        let answered = Assert.IsType[NativeResult](connection.Dispatch("session.permissions.handlePendingPermissionRequest",
            args, session, watchdog.Token))
        Assert.True((await answered.Response.WaitAsync(watchdog.Token)).GetProperty("success").GetBoolean())
        let result = await pending.WaitAsync(watchdog.Token)
        Assert.Equal(InterfaceStrings.Format("S08-032", []StringSlot{StringSlot("path", path)}), result.Text)
        Assert.NotEmpty(files.Calls)
    }

    @Fact
    public async func PermissionPrecedesResolutionAndMissingResult() Task {
        let files = RecordingExecutionTarget(resolve: (path string) -> path)
        let path = Path.Join(AppContext.BaseDirectory, "missing")
        var asked = false
        let tool = Create(files, authorize: (request, _) -> {
            Assert.Empty(files.Calls)
            Assert.Equal("read", request.Kind)
            Assert.Equal(path, request.Path)
            Assert.Equal("Read file: $path", request.Intention)
            asked = true
            return Task.FromResult(true)
        })
        let result = await Call(tool, "missing")
        Assert.True(asked)
        Assert.Equal(TurnToolResult.Failure, result.ResultType)
        Assert.Equal("Path $path does not exist. Please provide a valid path.", result.Text)
        Assert.Equal(InterfaceStrings.Format("S08-032", []StringSlot{StringSlot("path", path)}), result.Text)
        Assert.Equal[string]([]string{"realpath:$path", "stat:$path"}, files.Calls)
        files.Calls.Clear()
        let denied = await Call(Create(files, authorize: (_, _) -> Task.FromResult(false)), path)
        Assert.Equal(TurnToolResult.Denied, denied.ResultType)
        Assert.Empty(files.Calls)
    }

    @Fact
    public async func AbsolutePathReadsAnotherMemberWithoutChangingRelativeResolution() Task {
        let primary = Path.Join(AppContext.BaseDirectory, "primary")
        let sibling = Path.Join(AppContext.BaseDirectory, "sibling")
        let primaryFile = Path.Join(primary, "same.txt")
        let siblingFile = Path.Join(sibling, "same.txt")
        let left = MemoryFiles()
        let right = MemoryFiles()
        left.Put(primaryFile, "primary text")
        right.Put(siblingFile, "sibling text")
        let tool = ViewTool(primary, primary, (path string) -> if path == siblingFile { right } else { left },
            (_ ViewReadPermission, _ CancellationToken) -> Task.FromResult(true),
            LargeOutputPolicy(true, 20480L, primary, nil, "full", "grep"), false, 100000L,
            (text string) -> int64(text.Length))
        Assert.Equal("sibling text", (await Call(tool, siblingFile)).Text)
        Assert.Empty(left.Calls)
        Assert.Equal("primary text", (await Call(tool, "same.txt")).Text)
    }

    @Fact
    public async func DirectoryListsOnlyVisibleChildrenInOrdinalOrder() Task {
        using let dir = TestTempDirectory("view", AppContext.BaseDirectory)
        let _ = Directory.CreateDirectory(dir.ChildPath("nested"))
        File.WriteAllText(dir.ChildPath("nested/child"), "")
        File.WriteAllText(dir.ChildPath(".hidden"), "")
        File.WriteAllText(dir.ChildPath("Z.txt"), "")
        File.WriteAllText(dir.ChildPath("a.txt"), "")
        let result = await Call(Create(LocalWorkspaceFiles.Instance), dir.Path)
        Assert.Equal(TurnToolResult.Success, result.ResultType)
        Assert.Equal("Z.txt\na.txt\nnested", result.Text)
        Assert.Contains("+nested", result.SessionLog)
        let guidance = await Call(Create(LocalWorkspaceFiles.Instance, threshold: 5), dir.Path)
        let quote = JsonValue.Create(dir.Path).ToJsonString()
        Assert.StartsWith("Directory listing too large to display (18 bytes, 3 entries). ", guidance.Text)
        Assert.EndsWith(quote + ".", guidance.Text)
        Assert.Equal(InterfaceStrings.Format("S08-033", []StringSlot{
            StringSlot("size", "18 bytes"), StringSlot("n", "3"), StringSlot("JSON-quoted path", quote)
        }), guidance.Text)
        Assert.StartsWith("Directory listing is too large to view (at least 10.0MB, at least 3 entries). Maximum listing size is 10MB. ",
            InterfaceStrings.Format("S08-034", []StringSlot{
                StringSlot("x.y", "10.0"), StringSlot("n", "3"), StringSlot("m", "10")
            }))
    }

    @OsFact(TestOs.Unix, "FIFO creation requires Linux or macOS.")
    public async func FifoIsRejectedBeforeOpen() Task {
        using let dir = TestTempDirectory("view-fifo", AppContext.BaseDirectory)
        let path = dir.ChildPath("pipe")
        Assert.Equal(0, if OperatingSystem.IsMacOS() { ExecutionTests.ExecutionFifo.Darwin(path, 0x180) }
            else { ExecutionTests.ExecutionFifo.Linux(path, 0x180) })
        let local = LocalWorkspaceFiles.Instance
        let seam = RecordingExecutionTarget(backing: local, resolve: (p string) -> p,
            readNoFollow: (_ string) -> throw InvalidOperationException("The pipe must not be opened."))
        let result = await Call(Create(seam), path)
        Assert.Equal(TurnToolResult.Failure, result.ResultType)
        Assert.Equal("Path $path is not a regular file or directory.", result.Text)
        Assert.DoesNotContain(seam.Calls, entry -> entry.StartsWith("read", StringComparison.Ordinal))
    }

    @Fact
    public async func RangedTextAndTruncationGoldens() Task {
        let path = Path.Join(AppContext.BaseDirectory, "lines.txt")
        let files = MemoryFiles()
        files.Put(path, "a\r\nébc\nlast")
        let tool = Create(files, threshold: 6)
        let cut = await Call(tool, path, "[1,-1]")
        let cutLine = "Line 2 truncated after 3 bytes. Use other tools to examine the rest of this line."
        let more = "Use view_range=[3, ...] to continue reading. In your next response, you may batch this with other view calls. File has at least 3 lines."
        Assert.Equal("a\r\néb\n\n[Output truncated. $cutLine $more]", cut.Text)
        Assert.Equal(cutLine, InterfaceStrings.Format("SX-022", []StringSlot{StringSlot("k", "2"), StringSlot("b", "3")}))
        Assert.Equal(more, InterfaceStrings.Format("SX-021", []StringSlot{StringSlot("next", "3"), StringSlot("n", "3")}))
        Assert.Equal("a\n", (await Call(tool, path, "[1,1]")).Text)
        Assert.Equal("last", (await Call(tool, path, "[3,-1]")).Text)
        let beyond = await Call(tool, path, "[4,-1]")
        Assert.Equal("Invalid view_range: start line (4) is beyond the end of the file. The file has 3 lines.", beyond.Text)
        Assert.Equal(TurnToolResult.Failure, beyond.ResultType)
        Assert.Equal(InterfaceStrings.Format("S08-039", []StringSlot{
            StringSlot("n", "4"), StringSlot("m", "3"), StringSlot("s", "s")
        }), beyond.Text)
        Assert.Equal("Invalid view_range: start line (0) must be greater than or equal to 1.", (await Call(tool, path, "[0,-1]")).Text)
        Assert.Equal("Invalid view_range: end line (-2) must be greater than or equal to 1, or -1 to read to the end of the file.",
            (await Call(tool, path, "[1,-2]")).Text)
        Assert.Equal("Invalid view_range: end line (1) must be greater than or equal to start line (2).",
            (await Call(tool, path, "[2,1]")).Text)
        files.Put(path, "one very long line")
        let single = await Call(tool, path, "[1,-1]")
        let notice = "[Output truncated. Use other tools to examine the file's contents. File may be a single long line.]"
        Assert.Equal("one ve\n\n" + notice, single.Text)
        Assert.Equal(notice, InterfaceStrings.Format("S08-038"))
    }

    @Fact
    public async func TextLimitsAndContextGuidanceUseCatalog() Task {
        let path = Path.Join(AppContext.BaseDirectory, "big.txt")
        let data = String('a', 20481)
        let files = MemoryFiles()
        files.Put(path, data)
        let result = await Call(Create(files), path)
        Assert.Equal("File too large to read at once (20.0 KB). Consider using the grep tool to search within the file, or view with view_range to read specific sections.", result.Text)
        Assert.Equal(InterfaceStrings.Format("S08-037", []StringSlot{
            StringSlot("size", "20.0 KB"), StringSlot("grep tool", "grep")
        }), result.Text)
        Assert.DoesNotContain(files.Calls, entry -> entry.StartsWith("read", StringComparison.Ordinal))
        let context = await Call(Create(files, tokens: 10), path, force: true)
        Assert.Equal(TurnToolResult.Failure, context.ResultType)
        Assert.Equal(InterfaceStrings.Format("S08-040", []StringSlot{
            StringSlot("b", "10"), StringSlot("t", "20481"), StringSlot("grep tool", "grep")
        }), context.Text)
        let large = RecordingExecutionTarget(resolve: (p string) -> p, stat: (_ string, _ CancellationToken) -> ValueTask.FromResult[WorkspaceStat?](
            WorkspaceStat(WorkspaceEntryKind.File, 11 * 1024 * 1024, DateTimeOffset.UnixEpoch)))
        let hard = await Call(Create(large), path)
        Assert.Equal("File is too large to view (11.0MB). Maximum file size is 10MB. Use shell tool with head/tail commands or specify a line range with view_range parameter to view specific sections.", hard.Text)
        Assert.Equal(InterfaceStrings.Format("S08-036", []StringSlot{StringSlot("x.y", "11.0"), StringSlot("m", "10")}) +
            InterfaceStrings.Format("S08-036", 1), hard.Text)
    }

    @Fact
    public async func ImagesReturnBinaryContent() Task {
        let path = Path.Join(AppContext.BaseDirectory, "image.PNG")
        let files = MemoryFiles()
        let png = Convert.FromBase64String("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAACklEQVR4nGNgAAIAAAUAAen63NgAAAAASUVORK5CYII=")
        files.Put(path, png)
        let result = await Call(Create(files), path)
        Assert.Equal("Viewed image file successfully.", result.Text)
        Assert.Equal(InterfaceStrings.Format("S08-035"), result.Text)
        let binary = result.Answer!!.GetProperty("binaryResultsForLlm")[0]
        Assert.Equal("image", binary.GetProperty("type").GetString())
        Assert.Equal("image/png", binary.GetProperty("mimeType").GetString())
        Assert.Equal[uint8](png, binary.GetProperty("data").GetBytesFromBase64())
    }

    @Fact
    public async func PdfUsesRouteAndExtractsSelectedPages() Task {
        let path = Path.Join(AppContext.BaseDirectory, "pages.PDF")
        let files = MemoryFiles()
        using let document = PdfDocumentBuilder()
        let font = document.AddStandard14Font(Standard14Font.Helvetica)
        let page = document.AddPage(100.0, 100.0)
        let _ = page.AddText("First page", 12.0, PdfPoint(10.0, 50.0), font)
        let _ = document.AddPage(100.0, 100.0)
        let pdf = document.Build()
        files.Put(path, pdf)
        let anthropic = ProviderPlanning.Route(ProviderPlanning.Bind("anthropic", nil, nil, _ -> {}))
        let openai = ProviderPlanning.Route(ProviderPlanning.Bind("openai", "completions", nil, _ -> {}))
        let native = await Call(Create(files, native: anthropic.ToolResultDocumentTypes.Contains("application/pdf")), path)
        Assert.Equal("PDF $path (2 page(s)) is attached as a document.", native.Text)
        Assert.Equal(InterfaceStrings.Format("S08-120", []StringSlot{StringSlot("path", path), StringSlot("n", "2")}), native.Text)
        let binary = native.Answer!!.GetProperty("binaryResultsForLlm")[0]
        Assert.Equal("resource", binary.GetProperty("type").GetString())
        Assert.Equal("application/pdf", binary.GetProperty("mimeType").GetString())
        Assert.Equal("pages.PDF", binary.GetProperty("description").GetString())
        Assert.Equal[uint8](pdf, binary.GetProperty("data").GetBytesFromBase64())
        let fallback = await Call(Create(files, native: openai.ToolResultDocumentTypes.Contains("application/pdf")), path)
        Assert.Equal("[page 1 of 2]\nFirst page\n[page 2 of 2: no extractable text]", fallback.Text)
        let scan = "No page has a text layer; this PDF may be scanned images."
        Assert.Equal("[page 2 of 2: no extractable text]\n\n$scan", (await Call(Create(files, native: true), path, "[2,2]")).Text)
        Assert.Equal(scan, InterfaceStrings.Format("S08-122"))
        let continuation = "Continue with view_range starting at page 2."
        Assert.Equal("[page 1 of 2]\nFirst page\n\n[Output truncated. $continuation]",
            (await Call(Create(files, threshold: 26), path)).Text)
        Assert.Equal(continuation, InterfaceStrings.Format("S08-121", []StringSlot{StringSlot("i", "2")}))
        Assert.Equal("[page 1 of 2]\nFirst\n\n[Output truncated. Page 1 truncated after 19 bytes. " +
            "Use other tools to examine the rest of this page. $continuation]",
            (await Call(Create(files, threshold: 19), path)).Text)
        let large = RecordingExecutionTarget(resolve: (p string) -> p, stat: (_ string, _ CancellationToken) -> ValueTask.FromResult[WorkspaceStat?](
            WorkspaceStat(WorkspaceEntryKind.File, 101 * 1024 * 1024, DateTimeOffset.UnixEpoch)),
            readNoFollow: (_ string) -> MemoryStream(pdf))
        let over = await Call(Create(large), path)
        Assert.Equal("$path is a PDF of 101.0 MB, over the 100 MB limit.", over.Text)
        Assert.Equal(InterfaceStrings.Format("S08-118", []StringSlot{StringSlot("path", path), StringSlot("size", "101.0 MB")}), over.Text)
        Assert.Equal("$path is an encrypted PDF that needs a password; it cannot be read.",
            InterfaceStrings.Format("S08-119", []StringSlot{StringSlot("path", path)}))
    }

    @Fact
    public func DescriptionAndParametersMatchPromptContract() {
        let tool = BuiltinToolPlan.Catalog().Single(item -> item.Name == "view")
        Assert.Equal(6, tool.Description.Split('\n').Length)
        PromptContractCheck.Matches(tool.Description, PromptContract(40, []PromptDirective{
            PromptDirective("Lists non-hidden entries one level deep", (text string) -> text.Contains("non-hidden entries one level deep")),
            PromptDirective("Reads images as base64 with MIME", (text string) -> text.Contains("base64") && text.Contains("MIME")),
            PromptDirective("Requires absolute paths", (text string) -> text.Contains("absolute")),
            PromptDirective("Ranges select pages and avoid truncation", (text string) -> text.Contains("selects pages") && text.Contains("20 KB"))
        }))
        PromptContractCheck.Matches(tool.Instructions!!, PromptContract(30, []PromptDirective{
            PromptDirective("Concurrent independent calls", (text string) -> text.Contains("independent") && text.Contains("concurrently")),
            PromptDirective("First read should range likely large files", (text string) -> text.Contains("first read") && text.Contains("view_range"))
        }))
        let properties = tool.InputSchema!!.GetProperty("properties")
        let descriptions = string.Join(" ", properties.EnumerateObject().Select(property ->
            property.Value.GetProperty("description").GetString()))
        PromptContractCheck.Matches(descriptions, PromptContract(45, []PromptDirective{
            PromptDirective("Absolute existing path", (text string) -> text.Contains("Absolute path of an existing")),
            PromptDirective("One-based inclusive with EOF sentinel", (text string) -> text.Contains("1-based inclusive") && text.Contains("[start, -1]")),
            PromptDirective("Large read context cost", (text string) -> text.Contains("context cost") && text.Contains("20 KB"))
        }))
    }

    private func Create(files IWorkspaceFiles, threshold int64 = 20480, native bool = false, tokens int64 = 100000L,
                        authorize Func[ViewReadPermission, CancellationToken, Task[bool]]? = nil) ViewTool ->
        ViewTool(AppContext.BaseDirectory, AppContext.BaseDirectory, (_ string) -> files,
            authorize ?? ((_ ViewReadPermission, _ CancellationToken) -> Task.FromResult(true)),
            LargeOutputPolicy(true, threshold, AppContext.BaseDirectory, nil, "full", "grep"), native, tokens,
            (text string) -> int64(text.Length))

    private func Call(tool ViewTool, path string, selection string? = nil, force bool = false) Task[TurnToolEffect] {
        let json = JsonObject()
        json["path"] = JsonValue.Create(path)
        if selection != nil { json["view_range"] = JsonNode.Parse(selection) }
        if force { json["forceReadLargeFiles"] = JsonValue.Create(true) }
        return tool.InvokeAsync(TurnToolCall("call", "view", json.ToJsonString(), false, nil, nil), CancellationToken.None)
    }
}
