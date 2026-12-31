package Galaxy.Base.Tests.Protocol

import Galaxy.Base.Strings
import Galaxy.Base.Time
import Galaxy.Base.Tools
import Galaxy.Runtime
import Galaxy.Runtime.Core
import Galaxy.Runtime.Tools
import EffectCall = Galaxy.Runtime.Tools.ToolCall
import EffectInput = Galaxy.Runtime.Tools.FunctionInput
import Galaxy.Testing.Common
import System
import System.Collections.Generic
import System.Collections.Immutable
import System.IO
import System.Linq
import System.Text
import System.Threading
import System.Threading.Tasks
import Xunit

public class FileEditToolTests {
    @Fact
    public async func CreateCountsUtf16CharactersAfterLineEndingNormalization() Task {
        let files = MemoryFiles()
        let requests = List[WritePermissionRequest]()
        let tools = Tools(files, requests, windowsEndings: true)
        let result = await tools.CreateAsync(Call("create"), Json("/work/new.txt", "file_text", "a\nb😀"),
            CancellationToken.None).WaitAsync(TestWatchdog.Timeout)
        Assert.Equal(ToolResultType.Success, result.ToolResult.ResultType)
        Assert.Equal("a\r\nb😀", files.Text("/work/new.txt"))
        Assert.Equal(InterfaceStrings.Format(StringKeys.S08_043,
            []StringSlot{StringSlot("n", "6"), StringSlot("path", "/work/new.txt")}), result.ToolResult.TextResultForLlm)
        Assert.Equal("Created file /work/new.txt with 6 characters", result.ToolResult.TextResultForLlm)
        Assert.Equal("Create file", Assert.Single(requests).Intention)
        Assert.Contains("create file mode 100644\n--- a/dev/null\n", result.ToolResult.SessionLog)
        Assert.Equal("a\r\nb😀", requests[0].NewFileContents)

        let empty = await tools.CreateAsync(Call("create"), Json("/work/empty.txt", "file_text", ""),
            CancellationToken.None).WaitAsync(TestWatchdog.Timeout)
        Assert.Equal("Created file /work/empty.txt with 0 characters", empty.ToolResult.TextResultForLlm)
        Assert.Equal("", files.Text("/work/empty.txt"))
    }

    @Fact
    public async func CreateOverAnExistingFileFailsWithoutWriting() Task {
        let files = MemoryFiles()
        files.Put("/work/a.txt", "keep")
        let requests = List[WritePermissionRequest]()
        let result = await Tools(files, requests).CreateAsync(Call("create"), Json("/work/a.txt", "file_text", "new"),
            CancellationToken.None).WaitAsync(TestWatchdog.Timeout)
        Assert.Equal(ToolResultType.Failure, result.ToolResult.ResultType)
        Assert.Equal(InterfaceStrings.Format(StringKeys.S08_042, []StringSlot{StringSlot("pathKind", "file"),
            StringSlot("path", "/work/a.txt")}), result.ToolResult.TextResultForLlm)
        Assert.Equal("Path /work/a.txt already exists as a file. Use `view` to check contents then edit it.",
            result.ToolResult.TextResultForLlm)
        Assert.Equal("keep", files.Text("/work/a.txt"))
        Assert.DoesNotContain(files.Calls, call -> call.StartsWith("write:"))
        Assert.Empty(requests)
    }

    @Fact
    public async func CreateRefusesADirectoryAndAMissingParentOnTheLocalTarget() Task {
        let root = Directory.CreateTempSubdirectory("galaxy-create-").FullName
        try {
            let existing = Path.Join(root, "dir")
            let _ = Directory.CreateDirectory(existing)
            let tools = LocalTools(root)
            let directory = await tools.CreateAsync(Call("create"), Json(existing, "file_text", "x"),
                CancellationToken.None).WaitAsync(TestWatchdog.Timeout)
            Assert.Equal(InterfaceStrings.Format(StringKeys.S08_042, []StringSlot{StringSlot("pathKind", "directory"),
                StringSlot("path", existing)}), directory.ToolResult.TextResultForLlm)

            let parent = Path.Join(root, "missing")
            let missing = await tools.CreateAsync(Call("create"), Json(Path.Join(parent, "new.txt"), "file_text", "x"),
                CancellationToken.None).WaitAsync(TestWatchdog.Timeout)
            Assert.Equal(ToolResultType.Failure, missing.ToolResult.ResultType)
            Assert.Equal(InterfaceStrings.Format(StringKeys.S08_041, []StringSlot{StringSlot("dir", parent)}),
                missing.ToolResult.TextResultForLlm)
            Assert.Equal("Parent directory $parent does not exist. You need to create it before creating the file.",
                missing.ToolResult.TextResultForLlm)
            Assert.False(Directory.Exists(parent))

            File.WriteAllText(parent, "not a directory")
            let notDirectory = await tools.CreateAsync(Call("create"), Json(Path.Join(parent, "new.txt"), "file_text", "x"),
                CancellationToken.None).WaitAsync(TestWatchdog.Timeout)
            Assert.Equal(missing.ToolResult.TextResultForLlm, notDirectory.ToolResult.TextResultForLlm)
            Assert.Equal("not a directory", File.ReadAllText(parent))
        } finally { Directory.Delete(root, true) }
    }

    @Fact
    public async func SingleEditReplacesOneOccurrence() Task {
        let files = MemoryFiles()
        files.Put("/work/a.txt", "one\ntwo\nthree\n")
        let requests = List[WritePermissionRequest]()
        let outcome = await Edit(files, requests, "{\"path\":\"/work/a.txt\",\"old_str\":\"two\",\"new_str\":\"2\"}")
        Assert.Equal(ToolResultType.Success, outcome.Result.ToolResult.ResultType)
        Assert.Equal(InterfaceStrings.Format(StringKeys.S08_044, []StringSlot{StringSlot("path", "/work/a.txt")}),
            outcome.Result.ToolResult.TextResultForLlm)
        Assert.Equal("File /work/a.txt updated with changes.", outcome.Result.ToolResult.TextResultForLlm)
        Assert.Equal("one\n2\nthree\n", files.Text("/work/a.txt"))
        Assert.Equal("Edit file", Assert.Single(requests).Intention)
        Assert.Equal("exact", outcome.MatchKind)
        Assert.Null(outcome.MatchLevel)
    }

    @Fact
    public async func ResultFeedbackShowsTheEditedRegionUsingTheSameDiff() Task {
        let files = MemoryFiles()
        files.Put("/work/a.txt", "one\ntwo\n")
        let requests = List[WritePermissionRequest]()
        let outcome = await Tools(files, requests).EditAsync(Call("edit"),
            "{\"path\":\"/work/a.txt\",\"old_str\":\"two\",\"new_str\":\"2\"}", 3, false,
            CancellationToken.None, resultFeedback: true)
        let result = outcome.Result.ToolResult
        let diff = Assert.Single(requests).Diff
        Assert.Contains("-two\n+2\n", diff)
        Assert.Equal("File /work/a.txt updated with changes.\n\nEdited region:\n" + diff, result.TextResultForLlm)
        Assert.Equal(diff, result.SessionLog)
    }

    @Theory
    @InlineData(false)
    @InlineData(true)
    public async func RewindRestoresThePreimageAtTheChosenTurn(includeCreate bool) Task {
        let files = MemoryFiles()
        let requests = List[WritePermissionRequest]()
        let tools = Tools(files, requests, windowsEndings: true)
        let capture = RewindCaptureManager(MemoryBackups(), ManualTimeProvider())
        let token = CancellationToken.None
        let path = "/work/new.txt"
        capture.BeginTurn("turn-1", "create the file")
        let created = await tools.CreateAsync(Call("create"), Json(path, "file_text", "one\ntwo\n"), token,
            rewind: capture)
        Assert.Equal(ToolResultType.Success, created.ToolResult.ResultType)
        capture.BeginTurn("turn-2", "edit the file")
        let edited = await tools.EditAsync(Call("edit"), "{\"path\":\"/work/new.txt\",\"edits\":[" +
            "{\"old_str\":\"one\",\"new_str\":\"two\"},{\"old_str\":\"two\",\"new_str\":\"three\"}]}",
            3, false, token, rewind: capture)
        Assert.Equal(ToolResultType.Success, edited.Result.ToolResult.ResultType)
        Assert.Equal("two\r\nthree\r\n", files.Text(path))
        Assert.Equal(2, requests.Count)
        let from = if includeCreate { "turn-1" } else { "turn-2" }
        Assert.Equal(FileRestoreStatus.Restored, Assert.Single(await capture.RestoreAsync(from, token)).Status)
        Assert.Equal(if includeCreate { nil } else { "one\r\ntwo\r\n" }, files.Text(path))
    }

    @Fact
    public async func IdenticalTextsChangeNothingWithoutPermission() Task {
        let files = MemoryFiles()
        files.Put("/work/a.txt", "one\n")
        let requests = List[WritePermissionRequest]()
        let outcome = await Edit(files, requests, "{\"path\":\"/work/a.txt\",\"old_str\":\"one\",\"new_str\":\"one\"}")
        Assert.Equal(ToolResultType.Success, outcome.Result.ToolResult.ResultType)
        Assert.Equal(InterfaceStrings.Format(StringKeys.S08_045), outcome.Result.ToolResult.TextResultForLlm)
        Assert.Equal("No changes made: old_str and new_str are the same", outcome.Result.ToolResult.TextResultForLlm)
        Assert.Empty(requests)
        Assert.DoesNotContain(files.Calls, call -> call.StartsWith("write:"))
    }

    @Fact
    public async func MissingOldTextFailsOnANonEmptyFile() Task {
        let files = MemoryFiles()
        files.Put("/work/a.txt", "one\n")
        let outcome = await Edit(files, List[WritePermissionRequest](), "{\"path\":\"/work/a.txt\",\"new_str\":\"x\"}")
        Assert.Equal(ToolResultType.Failure, outcome.Result.ToolResult.ResultType)
        Assert.Equal(InterfaceStrings.Format(StringKeys.S08_048), outcome.Result.ToolResult.TextResultForLlm)
        Assert.Equal("Invalid inputs: old_str is required", outcome.Result.ToolResult.TextResultForLlm)
        Assert.Equal("one\n", files.Text("/work/a.txt"))
    }

    @Fact
    public async func MissingNewTextFails() Task {
        let files = MemoryFiles()
        files.Put("/work/a.txt", "one\n")
        let outcome = await Edit(files, List[WritePermissionRequest](), "{\"path\":\"/work/a.txt\",\"old_str\":\"one\"}")
        Assert.Equal(ToolResultType.Failure, outcome.Result.ToolResult.ResultType)
        Assert.Equal(InterfaceStrings.Format(StringKeys.S08_049), outcome.Result.ToolResult.TextResultForLlm)
        Assert.Equal("Invalid inputs: new_str is required", outcome.Result.ToolResult.TextResultForLlm)
    }

    @Fact
    public async func EditsWithTopLevelFieldsAreInvalid() Task {
        let files = MemoryFiles()
        files.Put("/work/a.txt", "one\n")
        let outcome = await Edit(files, List[WritePermissionRequest](),
            "{\"path\":\"/work/a.txt\",\"replace_all\":false,\"edits\":[{\"old_str\":\"one\",\"new_str\":\"1\"}]}")
        Assert.Equal(ToolResultType.Failure, outcome.Result.ToolResult.ResultType)
        Assert.Equal(InterfaceStrings.Format(StringKeys.S08_125), outcome.Result.ToolResult.TextResultForLlm)
        Assert.Equal("Use either edits or old_str, new_str and replace_all, not both.",
            outcome.Result.ToolResult.TextResultForLlm)
        let nullField = await Edit(files, List[WritePermissionRequest](),
            "{\"path\":\"/work/a.txt\",\"old_str\":null,\"edits\":[{\"old_str\":\"one\",\"new_str\":\"1\"}]}")
        Assert.Equal(outcome.Result.ToolResult.TextResultForLlm, nullField.Result.ToolResult.TextResultForLlm)
        Assert.Empty(files.Calls)
    }

    @Fact
    public async func ReplaceAllReplacesEveryExactOccurrence() Task {
        let files = MemoryFiles()
        files.Put("/work/a.txt", "count = count + 1\nprint(count)\n")
        let outcome = await Edit(files, List[WritePermissionRequest](),
            "{\"path\":\"/work/a.txt\",\"old_str\":\"count\",\"new_str\":\"total\",\"replace_all\":true}")
        Assert.Equal(ToolResultType.Success, outcome.Result.ToolResult.ResultType)
        Assert.Equal(InterfaceStrings.Format(StringKeys.S08_126, []StringSlot{StringSlot("n", "3"),
            StringSlot("path", "/work/a.txt")}), outcome.Result.ToolResult.TextResultForLlm)
        Assert.Equal("Replaced 3 occurrence(s) in /work/a.txt.", outcome.Result.ToolResult.TextResultForLlm)
        Assert.Equal("total = total + 1\nprint(total)\n", files.Text("/work/a.txt"))
    }

    @Fact
    public async func ReplaceAllWithoutAnOccurrenceIsNoMatch() Task {
        let files = MemoryFiles()
        files.Put("/work/a.txt", "one\r\ntwo\n")
        let requests = List[WritePermissionRequest]()
        // The fuzzy pass would match across the CRLF at level 0; replace_all stays exact.
        let outcome = await Edit(files, requests,
            "{\"path\":\"/work/a.txt\",\"old_str\":\"one\\ntwo\",\"new_str\":\"x\",\"replace_all\":true}")
        Assert.Equal(ToolResultType.Failure, outcome.Result.ToolResult.ResultType)
        Assert.Equal(InterfaceStrings.Format(StringKeys.S08_046, []StringSlot{StringSlot("path", "/work/a.txt")}),
            outcome.Result.ToolResult.TextResultForLlm)
        Assert.Equal("No match found: old_str not found in /work/a.txt; no changes made; you might want to try again " +
            "with correct old_str", outcome.Result.ToolResult.TextResultForLlm)
        Assert.Equal("No match found", outcome.Result.ToolResult.Error)
        Assert.Empty(requests)
        Assert.Equal("one\r\ntwo\n", files.Text("/work/a.txt"))
    }

    @Fact
    public async func MissFeedbackNamesTheClosestRegionWithoutAnotherPrompt() Task {
        let files = MemoryFiles()
        files.Put("/work/a.txt", "unrelated\n{\nreturn oldName + value;\n}\n")
        let requests = List[WritePermissionRequest]()
        let outcome = await Edit(files, requests,
            "{\"path\":\"/work/a.txt\",\"old_str\":\"{\\nreturn newName + value;\\n}\",\"new_str\":\"x\"}",
            missFeedback: true)
        Assert.Equal("No match found: old_str not found in /work/a.txt; no changes made; you might want to try again " +
            "with correct old_str\n\nClosest region (lines 2-4):\n2. {\n3. return oldName + value;\n4. }",
            outcome.Result.ToolResult.TextResultForLlm)
        Assert.Equal("No match found", outcome.Result.ToolResult.Error)
        Assert.Empty(requests)
    }

    @Fact
    public async func AmbiguousOldTextNamesEveryMatch() Task {
        let files = MemoryFiles()
        files.Put("/work/a.txt", "x = 1\ny\nx = 1\ny\n")
        let outcome = await Edit(files, List[WritePermissionRequest](),
            "{\"path\":\"/work/a.txt\",\"old_str\":\"x = 1\\ny\",\"new_str\":\"z\"}")
        Assert.Equal(ToolResultType.Failure, outcome.Result.ToolResult.ResultType)
        Assert.Equal("Multiple matches found for old_str starting with \"x = 1\" at lines 1-2, 3-4. " +
            InterfaceStrings.Format(StringKeys.S08_047), outcome.Result.ToolResult.TextResultForLlm)
        Assert.EndsWith("No changes made; try again with a more specific old_str.", outcome.Result.ToolResult.TextResultForLlm)
        Assert.Equal("Multiple matches found", outcome.Result.ToolResult.Error)
    }

    @Fact
    public async func EditsApplyTogetherWithOnePermissionWriteAndCapture() Task {
        let files = MemoryFiles()
        files.Put("/work/a.txt", "    retries = 3\ndef start():\n    pass\nkeep\n")
        let requests = List[WritePermissionRequest]()
        let capture = CountingCapture()
        let outcome = await Edit(files, requests, "{\"path\":\"/work/a.txt\",\"edits\":[" +
            "{\"old_str\":\"pass\",\"new_str\":\"run()\"}," +
            "{\"old_str\":\"retries = 3\",\"new_str\":\"retries = 5\"}," +
            "{\"old_str\":\"keep\",\"new_str\":\"keep\"}]}", capture)
        Assert.Equal(ToolResultType.Success, outcome.Result.ToolResult.ResultType)
        Assert.Equal(InterfaceStrings.Format(StringKeys.S08_127, []StringSlot{StringSlot("n", "2"),
            StringSlot("path", "/work/a.txt")}), outcome.Result.ToolResult.TextResultForLlm)
        Assert.Equal("Applied 2 edit(s) to /work/a.txt.", outcome.Result.ToolResult.TextResultForLlm)
        Assert.Equal("    retries = 5\ndef start():\n    run()\nkeep\n", files.Text("/work/a.txt"))
        let request = Assert.Single(requests)
        Assert.Contains("-    retries = 3\n+    retries = 5\n", request.Diff)
        Assert.Contains("-    pass\n+    run()\n", request.Diff)
        Assert.Single(files.Calls, call -> call.StartsWith("write:"))
        Assert.Equal(1, capture.Stages)
    }

    @Theory
    @InlineData(false, false)
    @InlineData(true, false)
    @InlineData(false, true)
    @InlineData(true, true)
    public async func AdjacentEntriesApplyInFileOrder(reverse bool, prepend bool) Task {
        let files = MemoryFiles()
        files.Put("/work/a.txt", if prepend { "bar\nfoo\nbar\n" } else { "foo\nbar\n" })
        let left = "{\"old_str\":\"foo\\n\",\"new_str\":\"foo\\nnew\\n\"}"
        let right = if prepend { "{\"old_str\":\"bar\\n\",\"new_str\":\"before\\nbar\\n\",\"replace_all\":true}" }
            else { "{\"old_str\":\"bar\",\"new_str\":\"BAR\"}" }
        let entries = if reverse { right + "," + left } else { left + "," + right }
        let outcome = await Edit(files, List[WritePermissionRequest](), "{\"path\":\"/work/a.txt\",\"edits\":[" + entries + "]}")
        Assert.Equal(ToolResultType.Success, outcome.Result.ToolResult.ResultType)
        Assert.Equal(if prepend { "before\nbar\nfoo\nnew\nbefore\nbar\n" } else { "foo\nnew\nBAR\n" },
            files.Text("/work/a.txt"))
    }

    @Fact
    public async func FailingEntryAppliesNoEdit() Task {
        let files = MemoryFiles()
        files.Put("/work/a.txt", "one\ntwo\n")
        let requests = List[WritePermissionRequest]()
        let capture = CountingCapture()
        let outcome = await Edit(files, requests, "{\"path\":\"/work/a.txt\",\"edits\":[" +
            "{\"old_str\":\"one\",\"new_str\":\"1\"},{\"old_str\":\"three\",\"new_str\":\"3\"}]}", capture)
        Assert.Equal(ToolResultType.Failure, outcome.Result.ToolResult.ResultType)
        Assert.Equal("Edit 2: " + InterfaceStrings.Format(StringKeys.S08_046, []StringSlot{StringSlot("path", "/work/a.txt")}) +
            "\n" + InterfaceStrings.Format(StringKeys.S08_128), outcome.Result.ToolResult.TextResultForLlm)
        Assert.EndsWith("\nNo edit was applied.", outcome.Result.ToolResult.TextResultForLlm)
        Assert.Equal("No match found", outcome.Result.ToolResult.Error)
        Assert.Equal("one\ntwo\n", files.Text("/work/a.txt"))
        Assert.DoesNotContain(files.Calls, call -> call.StartsWith("write:"))
        Assert.Empty(requests)
        Assert.Equal(0, capture.Stages)
    }

    @Fact
    public async func OverlappingEntriesApplyNoEdit() Task {
        let files = MemoryFiles()
        files.Put("/work/a.txt", "one\ntwo\nthree\nfour\n")
        let requests = List[WritePermissionRequest]()
        let capture = CountingCapture()
        let outcome = await Edit(files, requests, "{\"path\":\"/work/a.txt\",\"edits\":[" +
            "{\"old_str\":\"one\",\"new_str\":\"1\"},{\"old_str\":\"two\\nthree\",\"new_str\":\"x\"}," +
            "{\"old_str\":\"three\\nfour\",\"new_str\":\"y\"}]}", capture)
        Assert.Equal(ToolResultType.Failure, outcome.Result.ToolResult.ResultType)
        Assert.Equal(InterfaceStrings.Format(StringKeys.S08_129, []StringSlot{StringSlot("a", "3"), StringSlot("b", "3"),
            StringSlot("i", "2"), StringSlot("j", "3")}), outcome.Result.ToolResult.TextResultForLlm)
        Assert.Equal("Edits 2 and 3 overlap at lines 3-3; no edit was applied.", outcome.Result.ToolResult.TextResultForLlm)
        Assert.Equal("Overlapping edits", outcome.Result.ToolResult.Error)
        Assert.Equal("one\ntwo\nthree\nfour\n", files.Text("/work/a.txt"))
        Assert.DoesNotContain(files.Calls, call -> call.StartsWith("write:"))
        Assert.Empty(requests)
        Assert.Equal(0, capture.Stages)
    }

    @Fact
    public async func FuzzyEntriesReportTheHighestLevel() Task {
        let files = MemoryFiles()
        files.Put("/work/a.txt", "    one\n    two\nthree\n")
        let outcome = await Edit(files, List[WritePermissionRequest](), "{\"path\":\"/work/a.txt\",\"edits\":[" +
            "{\"old_str\":\"one\\ntwo\",\"new_str\":\"first\\nsecond\"},{\"old_str\":\"three\",\"new_str\":\"3\"}]}")
        Assert.Equal(ToolResultType.Success, outcome.Result.ToolResult.ResultType)
        let text = files.Text("/work/a.txt")!!
        Assert.Contains("first", text)
        Assert.DoesNotContain("one", text)
        Assert.EndsWith("\n3\n", text)
        Assert.Equal("fuzzy", outcome.MatchKind)
        Assert.Equal[int32?](1, outcome.MatchLevel)
    }

    @Fact
    public func CreateDescriptionMeetsItsContract() {
        let tool = Tool(Facts(), "create")
        Assert.Null(tool.Instructions)
        PromptContractCheck.Matches(tool.Description, PromptContract(40, []PromptDirective{
            PromptDirective("opening line creates new files", (s string) -> s.StartsWith("Creates a new file.\n", StringComparison.Ordinal)),
            PromptDirective("writes the content at the path", (s string) -> s.Contains("* Writes the given content at the given path.")),
            PromptDirective("MUST NOT be used on an existing path", (s string) -> s.Contains("MUST NOT be used when the path already exists")),
            PromptDirective("MUST have parent directories", (s string) -> s.Contains("parent directories MUST already exist")),
            PromptDirective("emphasized absolute path", (s string) -> s.Contains("MUST be an ABSOLUTE path"))
        }))
        let properties = tool.InputSchema!!.GetProperty("properties")
        PromptContractCheck.Matches(properties.GetProperty("path").GetProperty("description").GetString()!! + " " +
            properties.GetProperty("file_text").GetProperty("description").GetString()!!, PromptContract(25, []PromptDirective{
            PromptDirective("absolute path that must not exist", (s string) -> s.Contains("Absolute path") && s.Contains("must not already exist")),
            PromptDirective("file_text is the full content", (s string) -> s.Contains("full content"))
        }))
        Assert.Equal([]string{"path", "file_text"},
            tool.InputSchema!!.GetProperty("required").EnumerateArray().Select(item -> item.GetString()!!).ToArray())
    }

    @Fact
    public func EditDescriptionAndInstructionsMeetTheirContracts() {
        let tool = Tool(Facts(), "edit")
        PromptContractCheck.Matches(tool.Description, PromptContract(110, []PromptDirective{
            PromptDirective("eight bullets", (s string) -> s.Split('\n').Count(line -> line.StartsWith("* ")) == 8),
            PromptDirective("one, every or several passages", (s string) ->
                s.Contains("Replaces one occurrence") && s.Contains("every occurrence") && s.Contains("several separate passages")),
            PromptDirective("SHOULD use replace_all, exact only", (s string) ->
                s.Contains("SHOULD use `replace_all` for a rename") && s.Contains("exactly")),
            PromptDirective("SHOULD use edits, pre-call, no overlap, all or nothing", (s string) ->
                s.Contains("SHOULD use `edits`") && s.Contains("file before the call") && s.Contains("must not overlap") &&
                s.Contains("if one fails none is applied")),
            PromptDirective("calls apply independently in order", (s string) -> s.Contains("applied independently, in order")),
            PromptDirective("emphasized whole lines", (s string) -> s.Contains("MUST match consecutive WHOLE LINES EXACTLY")),
            PromptDirective("non-unique replaces nothing, SHOULD add context", (s string) ->
                s.Contains("not unique, nothing is replaced") && s.Contains("SHOULD include context")),
            PromptDirective("emphasized absolute existing path", (s string) -> s.Contains("MUST be ABSOLUTE; the file must exist"))
        }))
        PromptContractCheck.Matches(tool.Instructions!!, PromptContract(170, []PromptDirective{
            PromptDirective("batching without conflict", (s string) ->
                s.Contains("batch several edits") && s.Contains("no read/write conflict")),
            PromptDirective("SHOULD issue separate calls in one response", (s string) ->
                s.Contains("SHOULD issue independent edits as separate calls in the same response")),
            PromptDirective("example 1 renames with replace_all", (s string) -> s.Contains("Example 1: rename") &&
                s.Contains("replace_all: true")),
            PromptDirective("example 2 has two entries and a plain call", (s string) -> s.Contains("Example 2:") &&
                s.Contains("edits[0]") && s.Contains("edits[1]") && s.Contains("once more, plainly")),
            PromptDirective("path/old_str/new_str triples", (s string) ->
                s.Split('\n').Count(line -> line.StartsWith("path: ")) == 3 &&
                s.Split('\n').Count(line -> line.StartsWith("new_str: ") || line.Contains(" new_str: ")) == 4)
        }))
        let properties = tool.InputSchema!!.GetProperty("properties")
        let texts = String.Join(" ", properties.EnumerateObject().Select(property ->
            property.Value.GetProperty("description").GetString()!!).Concat(
            properties.GetProperty("edits").GetProperty("items").GetProperty("properties").EnumerateObject()
                .Select(property -> property.Value.GetProperty("description").GetString()!!)))
        PromptContractCheck.Matches(texts, PromptContract(75, []PromptDirective{
            PromptDirective("old_str keeps whitespace", (s string) -> s.Contains("MUST keep the file's leading and trailing whitespace"))
        }))
        let edits = properties.GetProperty("edits")
        Assert.Equal(1, edits.GetProperty("minItems").GetInt32())
        Assert.Equal(50, edits.GetProperty("maxItems").GetInt32())
        Assert.Equal([]string{"path"},
            tool.InputSchema!!.GetProperty("required").EnumerateArray().Select(item -> item.GetString()!!).ToArray())
    }

    @Fact
    public func BatchingAblationShrinksTheInstructionsToOneSentence() {
        Assert.False(Facts().EditBatchingAblation)
        let tool = Tool(Facts() with { EditBatchingAblation = true }, "edit")
        Assert.Equal(Tool(Facts(), "edit").Description, tool.Description)
        PromptContractCheck.Matches(tool.Instructions!!, PromptContract(20, []PromptDirective{
            PromptDirective("one sentence", (s string) -> s.Count(c -> c == '.') == 1 && s.EndsWith(".")),
            PromptDirective("prefers several calls in one response", (s string) ->
                s.Contains("several `edit` calls in the same response") && s.Contains("one at a time")),
            PromptDirective("no examples", (s string) -> !s.Contains("Example"))
        }))
    }

    private func Facts() BuiltinToolFacts -> BuiltinToolFacts(false, false, "split", "grep", false, default(ImmutableArray[string]))

    private func Tool(facts BuiltinToolFacts, name string) BuiltinToolDefinition ->
        BuiltinToolPlan.Assemble(facts).Tools.Single(tool -> tool.Name == name)

    private func Json(path string, field string, value string) string ->
        "{\"path\":${System.Text.Json.JsonSerializer.Serialize(path)},\"$field\":${System.Text.Json.JsonSerializer.Serialize(value)}}"

    private func Call(name string) EffectCall -> EffectCall("edit-id", EffectInput(name, "{}"))

    private async func Edit(files MemoryFiles, requests List[WritePermissionRequest], arguments string,
                            capture CountingCapture? = nil, missFeedback bool = false) Task[FileEditOutcome[ToolExecutionEnvelope]] ->
        await Tools(files, requests).EditAsync(Call("edit"), arguments, 3, missFeedback, CancellationToken.None,
            rewind: capture).WaitAsync(TestWatchdog.Timeout)

    private func Tools(files MemoryFiles, requests List[WritePermissionRequest], windowsEndings bool = false)
        FileEditTools[EffectCall, ToolFileEdit, ToolExecutionEnvelope] {
        let invocation = FileInvocation(SessionToolInvoker(FileGate((request ToolPermissionRequest) -> {
            requests.Add(Assert.IsType[WritePermissionRequest](request))
            return ToolPermissionDecision.Approve()
        })))
        let driver = FileEffectDriver[EffectCall, ToolFileEdit, ToolExecutionEnvelope](MemoryPaths(files, windowsEndings),
            invocation, ManualTimeProvider())
        return FileEditTools[EffectCall, ToolFileEdit, ToolExecutionEnvelope](driver, invocation)
    }

    private func LocalTools(root string) FileEditTools[EffectCall, ToolFileEdit, ToolExecutionEnvelope] {
        let router = ExecutionRouter(HostScopeFixture.CreateRegistry(), ExecutionLaunchers())
        let resolver = LocalFileEffectPaths(() -> root,
            _ -> FileEffectTarget(router.Bind(ExecutionPlacement.Workspace).Files(), "local"), () -> root)
        let invocation = FileInvocation(SessionToolInvoker(FileGate((_ ToolPermissionRequest) -> ToolPermissionDecision.Approve())))
        let driver = FileEffectDriver[EffectCall, ToolFileEdit, ToolExecutionEnvelope](resolver, invocation, ManualTimeProvider())
        return FileEditTools[EffectCall, ToolFileEdit, ToolExecutionEnvelope](driver, invocation)
    }

    private class FileInvocation(invoker SessionToolInvoker)
        : IFileEffectInvocation[EffectCall, ToolFileEdit, ToolExecutionEnvelope] {
        public func ToolName(call EffectCall) string? -> call.Input.Name

        public func CreateEdit(path string, before string?, after string?) ToolFileEdit ->
            ToolFileEdit(if before != nil { ToolFileSnapshot(path, before) } else { nil },
                if after != nil { ToolFileSnapshot(path, after) } else { nil })

        public func Denial(call EffectCall, path string, diff string, intention string, canOfferSessionApproval bool,
                           newFileContents string?, preview ToolFileEdit) ToolExecutionEnvelope? ->
            invoker.Denial(call, WritePermissionRequest(path, diff, intention, canOfferSessionApproval,
                call.Id, newFileContents, []ToolFileEdit{preview}))

        public func Success(call EffectCall, durationMs long, text string, diff string?,
                            edit ToolFileEdit?) ToolExecutionEnvelope ->
            ToolResultShaping.Shape(call, ToolBackendResult(durationMs,
                ToolResult(text, ToolResultType.Success, SessionLog: diff), if edit != nil { []ToolFileEdit{edit} } else { nil }))

        public func Failure(call EffectCall, durationMs long, text string, timedOut bool,
                            error string?) ToolExecutionEnvelope ->
            ToolExecutionEnvelope(durationMs, call,
                ToolResult(text, if timedOut { ToolResultType.Timeout } else { ToolResultType.Failure },
                    SessionLog: text, Error: error ?? text))
    }

    private class FileGate(evaluate Func[ToolPermissionRequest, ToolPermissionDecision]) : IToolPermissionGate {
        public func Evaluate(request ToolPermissionRequest) ToolPermissionDecision -> evaluate(request)
    }

    private class MemoryPaths(files MemoryFiles, windowsEndings bool) : IFileEffectPaths {
        public func ResolveAsync(toolName string?, path string, io FileEffectIo, token CancellationToken) Task[ResolvedFileEffectPath] ->
            Task.FromResult(ResolvedFileEffectPath(path, files.Canonical(path), FileEffectTarget(files, "memory"), path, false,
                windowsEndings, Array.Empty[FileAttributeSource]()))
    }

    private sealed class CountingCapture : IFileChangeCapture[IWorkspaceFiles], IFileCaptureLease {
        private var stages int32

        internal prop Stages int32 -> Interlocked.CompareExchange(ref stages, 0, 0)

        public func StageAsync(path string, files IWorkspaceFiles, token CancellationToken) Task[IFileCaptureLease?] {
            let _ = Interlocked.Increment(ref stages)
            return Task.FromResult[IFileCaptureLease?](this)
        }

        public func ReleaseUnchanged() {}

        public func Skip(reason string) {}

        public func RecordVerifiedAsync(expected []uint8) Task -> Task.CompletedTask
    }
}
