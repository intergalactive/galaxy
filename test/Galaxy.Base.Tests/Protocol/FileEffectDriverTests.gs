package Galaxy.Base.Tests.Protocol

import Galaxy.Base.IO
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
import System.IO
import System.Linq
import System.Text
import System.Threading
import System.Threading.Tasks
import Xunit

public class FileEffectDriverTests {
    @Fact
    public async func ConcurrentWritesPlanAgainstTheCommittedPreimage() Task {
        let firstWriting = TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously)
        let secondWaiting = TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously)
        let permitFirst = TaskCompletionSource[Stream](TaskCreationOptions.RunContinuationsAsynchronously)
        using let firstOutput = MemoryStream()
        using let secondOutput = MemoryStream()
        let root = Root()
        let path = Path.Join(root, "file")
        let alias = Path.Join(root, "alias")
        var writes = 0
        let fake = RecordingExecutionTarget(
            resolve: (_ string) -> path,
            read: (_ string) -> MemoryStream(if writes > 0 { firstOutput.ToArray() } else { Encoding.UTF8.GetBytes("original") }),
            openWrite: (_ string, _ bool, _ CancellationToken) -> {
                writes++
                if writes == 1 {
                    firstWriting.SetResult()
                    return ValueTask[Stream](permitFirst.Task)
                }
                return ValueTask.FromResult[Stream](secondOutput)
            })
        let aliasTarget = RecordingExecutionTarget(resolve: (_ string) -> path)
        let paths = LocalFileEffectPaths(() -> root, candidate ->
            if candidate == alias { FileEffectTarget(aliasTarget, "alias-provider") }
            else { FileEffectTarget(fake, root) }, () -> root)
        let driver = CreateDriver(paths, ApprovingInvoker(), ManualTimeProvider(),
            onLockContended: () -> secondWaiting.SetResult())
        let first = driver.WriteAsync(Call("edit"), path, "replace", text -> Plan(0, text!!.Text.Length, "first"),
            CancellationToken.None)
        try {
            await firstWriting.Task.WaitAsync(TestWatchdog.Timeout)
            let second = driver.WriteAsync(Call("edit"), alias, "append",
                text -> Plan(text!!.Text.Length, 0, " second"), CancellationToken.None)
            await secondWaiting.Task.WaitAsync(TestWatchdog.Timeout)
            permitFirst.SetResult(firstOutput)
            Assert.Equal(ToolResultType.Success, (await first.WaitAsync(TestWatchdog.Timeout)).ToolResult.ResultType)
            Assert.Equal(ToolResultType.Success, (await second.WaitAsync(TestWatchdog.Timeout)).ToolResult.ResultType)
            Assert.Equal("first second", Encoding.UTF8.GetString(secondOutput.ToArray()))
            Assert.Equal([]string{"realpath:$path", "read:$path", "write:$path:True", "read:$path",
                "write:$path:True"}, fake.Calls)
            Assert.Equal("realpath:$alias", Assert.Single(aliasTarget.Calls))
        } finally { let _ = permitFirst.TrySetResult(firstOutput) }
    }

    @Fact
    public async func MissingRelativeEditFailsBeforePlanning() Task {
        let fake = RecordingExecutionTarget(resolve: (_ string) -> throw FileNotFoundException())
        let root = Root()
        let driver = Driver(fake, root)
        let result = await driver.WriteAsync(Call("edit"), "missing", "edit",
            _ -> throw InvalidOperationException(), CancellationToken.None).WaitAsync(TestWatchdog.Timeout)
        Assert.Equal(ToolResultType.Failure, result.ToolResult.ResultType)
        Assert.Equal(InterfaceStrings.Format(StringKeys.S08_170), result.ToolResult.Error)
        Assert.Equal("realpath:" + Path.Join(root, "missing"), Assert.Single(fake.Calls))
    }

    @Fact
    public async func HungReadTimesOutOnInjectedClock() Task {
        let clock = FileTimerObservation()
        let reading = TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously)
        let finish = TaskCompletionSource[Stream](TaskCreationOptions.RunContinuationsAsynchronously)
        let fake = RecordingExecutionTarget(resolve: Identity, openRead: (_ string, _ CancellationToken) -> {
            reading.SetResult()
            return ValueTask[Stream](finish.Task)
        })
        let root = Root()
        let capture = RecordingCapture()
        let result = Driver(fake, root, clock: clock).WriteAsync(Call("edit"), Path.Join(root, "file"),
            "edit", _ -> throw InvalidOperationException(), CancellationToken.None, rewind: capture.Seam)
        try {
            await reading.Task.WaitAsync(TestWatchdog.Timeout)
            clock.Advance(TimeSpan.FromSeconds(29))
            Assert.Equal(0, clock.Firings)
            clock.Advance(TimeSpan.FromSeconds(1))
            Assert.Equal(1, clock.Firings)
            let timedOut = await result.WaitAsync(TestWatchdog.Timeout)
            Assert.Equal(ToolResultType.Timeout, timedOut.ToolResult.ResultType)
            Assert.Equal(InterfaceStrings.Format(StringKeys.S08_173), timedOut.ToolResult.Error)
            Assert.Equal(2, fake.Calls.Count)
            // A pre-open timeout neither mutates the file nor stages a capture.
            Assert.DoesNotContain(fake.Calls, call -> call.StartsWith("write:"))
            Assert.Empty(capture.Events)
        } finally { let _ = finish.TrySetResult(Stream.Null) }
    }

    @Fact
    public async func NonUtf8EditRetainsUntouchedBytesAndUsesExecutionTarget() Task {
        let capture = RecordingCapture()
        let input = []uint8{0x93, 0x0a, 0x61, 0x0a, 0x96, 0x0a}
        using let output = MemoryStream()
        let path = Path.Join(Root(), "file")
        let observed = List[string]()
        let call = Call("edit")
        let gate = FileGate((request ToolPermissionRequest) -> {
            let write = Assert.IsType[WritePermissionRequest](request)
            Assert.Equal(call.Id, write.ToolCallId)
            Assert.Equal(path, write.FileName)
            Assert.Contains("-a\n+b\n", write.Diff)
            Assert.True(write.CanOfferSessionApproval)
            Assert.Null(write.NewFileContents)
            Assert.Null(Assert.Single(write.FileEdits!!).Before)
            Assert.Null(Assert.Single(write.FileEdits!!).After)
            observed.Add("permission")
            return ToolPermissionDecision.Approve()
        })
        let fake = RecordingExecutionTarget(resolve: Identity, read: (_ string) -> MemoryStream(input),
            openWrite: (_ string, _ bool, _ CancellationToken) -> {
                observed.Add("write")
                return ValueTask.FromResult[Stream](output)
            })
        let result = await Driver(fake, Path.GetDirectoryName(path)!!, gate).WriteAsync(call, path, "edit",
            text -> {
                let original = text!!
                Assert.Equal(2, original.InvalidSpans.Count)
                Assert.Equal(InvalidFileTextSpan(0, 0, 1), original.InvalidSpans[0])
                observed.Add("plan")
                return Plan(2, 1, "b")
            }, CancellationToken.None,
            recordEdit: fact -> {
                Assert.Equal(path, fact.After!!.Path)
                observed.Add("record")
            },
            rewind: capture.Seam, canOfferSessionApproval: true).WaitAsync(TestWatchdog.Timeout)
        Assert.Equal(ToolResultType.Success, result.ToolResult.ResultType)
        Assert.Same(call, result.OriginalCall)
        Assert.Contains("-a\n+b\n", result.ToolResult.SessionLog)
        Assert.Single(result.CommittedFileEdits!!)
        Assert.Equal([]string{"plan", "permission", "write", "record"}, observed)
        await capture.WaitForSettlementsAsync(1)
        Assert.Equal([]string{"stage:$path", "verified:[93 0A 62 0A 96 0A]"}, capture.Events)
        Assert.Equal([]string{"realpath:$path", "read:$path", "write:$path:True"}, fake.Calls)
        Assert.Single(fake.Descriptors)
        Assert.Equal([]uint8{0x93, 0x0a, 0x62, 0x0a, 0x96, 0x0a}, output.ToArray())
    }

    @Fact
    public async func BomAndMixedUntouchedEndingsSurviveCrlfInsertion() Task {
        let original = "\ufefffirst\r\nsecond\r\nthird\n"
        using let output = MemoryStream()
        let fake = RecordingExecutionTarget(resolve: Identity,
            read: (_ string) -> MemoryStream(Encoding.UTF8.GetBytes(original)),
            openWrite: (_ string, _ bool, _ CancellationToken) -> ValueTask.FromResult[Stream](output))
        let root = Root()
        let result = await Driver(fake, root).WriteAsync(Call("edit"), Path.Join(root, "file"), "insert",
            _ -> Plan(original.IndexOf("second", StringComparison.Ordinal), 0, "inserted\n"), CancellationToken.None)
            .WaitAsync(TestWatchdog.Timeout)
        Assert.Equal("\ufefffirst\r\ninserted\r\nsecond\r\nthird\n", Encoding.UTF8.GetString(output.ToArray()))
        Assert.Contains("+inserted\r\n", result.ToolResult.SessionLog)
    }

    @Fact
    public async func NewFileUsesRepositoryEolAttributesOnEveryOs() Task {
        let root = Root()
        let sub = Path.Join(root, "nested")
        let attr = Path.Join(root, ".gitattributes")
        let childAttr = Path.Join(sub, ".gitattributes")
        let marker = Path.Join(root, ".git")
        let childMarker = Path.Join(sub, ".git")
        let path = Path.Join(sub, "new.txt")
        using let output = MemoryStream()
        let fake = RecordingExecutionTarget(resolve: (p string) -> {
            if p == path { throw FileNotFoundException() }
            return p
        }, stat: (p string, _ CancellationToken) -> ValueTask.FromResult[WorkspaceStat?](
            if p == marker { WorkspaceStat(WorkspaceEntryKind.File, nil, DateTimeOffset.UnixEpoch) }
            else if p == sub { WorkspaceStat(WorkspaceEntryKind.Directory, nil, DateTimeOffset.UnixEpoch) } else { nil }),
            read: (_ string) -> throw FileNotFoundException(), readNoFollow: (p string) -> {
                if p == attr { return MemoryStream(Encoding.UTF8.GetBytes("*.txt eol=lf\n")) }
                if p == childAttr { return MemoryStream(Encoding.UTF8.GetBytes("*.txt eol=crlf\n/no-match.txt eol=lf\n")) }
                throw FileNotFoundException()
            }, openWrite: (_ string, _ bool, _ CancellationToken) -> ValueTask.FromResult[Stream](output))
        let gate = FileGate((request ToolPermissionRequest) -> {
            let write = Assert.IsType[WritePermissionRequest](request)
            let edit = Assert.Single(write.FileEdits!!)
            Assert.Null(edit.Before)
            Assert.Equal("one\r\ntwo\r\n", edit.After!!.Content)
            return ToolPermissionDecision.Approve()
        })
        let driver = Driver(fake, root, gate)
        let result = await driver.WriteAsync(Call("create"), "nested/new.txt", "create", _ -> Plan(0, 0, "one\ntwo\n"),
            CancellationToken.None).WaitAsync(TestWatchdog.Timeout)
        Assert.Equal(ToolResultType.Success, result.ToolResult.ResultType)
        Assert.Equal("one\r\ntwo\r\n", Encoding.UTF8.GetString(output.ToArray()))
        Assert.Equal([]string{"realpath:$path", "realpath:$sub", "stat:$sub", "read:$path", "stat:$childMarker", "stat:$marker",
            "read-no-follow:$attr", "read-no-follow:$childAttr", "write:$path:False"}, fake.Calls)
    }

    @Fact
    public async func PathResolutionUsesLiveCwdAndSelectedProvider() Task {
        let first = Root()
        let second = Root()
        let temporary = Root()
        var cwd = first
        let left = RecordingExecutionTarget(resolve: Identity, read: (_ string) -> MemoryStream(Encoding.UTF8.GetBytes("left")))
        let right = RecordingExecutionTarget(resolve: Identity, read: (_ string) -> MemoryStream(Encoding.UTF8.GetBytes("right")))
        let paths = LocalFileEffectPaths(() -> cwd, path -> {
            let files = if path.StartsWith(first, StringComparison.Ordinal) { left } else { right }
            return FileEffectTarget(files, "fixture")
        }, () -> temporary)
        let driver = CreateDriver(paths, SessionToolInvoker(), ManualTimeProvider())
        let token = CancellationToken.None
        Assert.Equal("left", (await driver.ReadAsync("view", "file", token).WaitAsync(TestWatchdog.Timeout))!!.Text)
        Assert.Equal("right", (await driver.ReadAsync("view", Path.Join(second, "file"), token)
            .WaitAsync(TestWatchdog.Timeout))!!.Text)
        cwd = second
        let _ = await driver.ReadAsync("view", "another", token).WaitAsync(TestWatchdog.Timeout)
        let _ = await driver.ReadAsync("view", "$" + "TMPDIR/temp", token).WaitAsync(TestWatchdog.Timeout)
        let _ = await driver.ReadAsync("view", "$" + "{TMPDIR}/temp2", token).WaitAsync(TestWatchdog.Timeout)
        Assert.Equal("read:" + Path.Join(first, "file"), Assert.Single(left.Calls.Where(entry -> entry.StartsWith("read:"))))
        Assert.Equal([]string{"read:" + Path.Join(second, "file"), "read:" + Path.Join(second, "another"),
            "read:" + Path.Join(temporary, "temp"), "read:" + Path.Join(temporary, "temp2")},
            right.Calls.Where(entry -> entry.StartsWith("read:")))

        let custom = CreateDriver(ProviderPath(right), SessionToolInvoker(FileGate((_ ToolPermissionRequest) ->
            ToolPermissionDecision.Approve())), ManualTimeProvider())
        Assert.Equal("right", (await custom.ReadAsync("view", "file", token).WaitAsync(TestWatchdog.Timeout))!!.Text)
        Assert.Equal("read:volume::file", right.Calls[right.Calls.Count - 1])
        let edited = await custom.WriteAsync(Call("edit"), "file", "edit", _ -> Plan(0, 5, "new"), token)
            .WaitAsync(TestWatchdog.Timeout)
        Assert.Equal(ToolResultType.Success, edited.ToolResult.ResultType)
        Assert.Equal([]string{"read:volume::file", "write:volume::file:True"}, right.Calls.TakeLast(2))
    }

    @Fact
    public async func UncRefusedBeforeProviderAccess() Task {
        if !OperatingSystem.IsWindows() { return }
        let fake = RecordingExecutionTarget(resolve: Identity)
        let result = await Driver(fake, Root()).WriteAsync(Call("create"), "\\\\server\\share\\file",
            "write", _ -> throw InvalidOperationException(), CancellationToken.None).WaitAsync(TestWatchdog.Timeout)
        Assert.Equal(InterfaceStrings.Format(StringKeys.S08_172), result.ToolResult.Error)
        Assert.Empty(fake.Descriptors)
        Assert.Empty(fake.Calls)

        let root = Root()
        let path = Path.Join(root, "file")
        let extended = "\\\\?\\" + path
        let redirected = Path.Join(root, "link")
        let target = RecordingExecutionTarget(resolve: (p string) ->
            if p == redirected { "\\\\server\\share\\file" } else { p })
        let driver = Driver(target, root)
        let _ = await driver.ReadAsync("view", extended, CancellationToken.None).WaitAsync(TestWatchdog.Timeout)
        let forbidden = await driver.WriteAsync(Call("edit"), redirected, "edit", _ -> throw InvalidOperationException(),
            CancellationToken.None).WaitAsync(TestWatchdog.Timeout)
        Assert.Equal(InterfaceStrings.Format(StringKeys.S08_172), forbidden.ToolResult.Error)
        Assert.Equal([]string{"realpath:$extended", "read:$extended", "realpath:$redirected"}, target.Calls)
    }

    @Fact
    public async func PhysicalParentNavigationReachesProviderWithoutLexicalFolding() Task {
        if OperatingSystem.IsWindows() { return }
        using let dir = TestTempDirectory("file-effect-parent")
        let child = dir.ChildPath("actual/sub")
        let _ = Directory.CreateDirectory(child)
        let _ = Directory.CreateSymbolicLink(dir.ChildPath("link"), child)
        File.WriteAllText(dir.ChildPath("actual/file"), "physical")
        File.WriteAllText(dir.ChildPath("file"), "lexical")
        let driver = LocalDriver(dir.Path)
        let text = await driver.ReadAsync("view", "link/../file", CancellationToken.None).WaitAsync(TestWatchdog.Timeout)
        Assert.Equal("physical", text!!.Text)
    }

    @Theory
    @InlineData(0x1c0)
    @InlineData(0x180)
    public async func OverwritePreservesUnixMode(mode int32) Task {
        if !OperatingSystem.IsLinux() && !OperatingSystem.IsMacOS() { return }
        using let dir = TestTempDirectory("file-effect-mode")
        let path = dir.ChildPath("file")
        File.WriteAllText(path, "original")
        File.SetUnixFileMode(path, UnixFileMode(mode))
        let result = await LocalDriver(dir.Path).WriteAsync(Call("edit"), path, "edit",
            _ -> Plan(0, 8, "new"), CancellationToken.None).WaitAsync(TestWatchdog.Timeout)
        Assert.Equal(ToolResultType.Success, result.ToolResult.ResultType)
        Assert.Equal("new", File.ReadAllText(path))
        Assert.Equal(UnixFileMode(mode), File.GetUnixFileMode(path))
    }

    @Fact
    public async func WorktreeAttributeSymlinkIsNotRead() Task {
        if OperatingSystem.IsWindows() { return }
        using let dir = TestTempDirectory("file-effect-attribute-link")
        let nested = dir.ChildPath("work")
        let _ = Directory.CreateDirectory(dir.ChildPath(".git"))
        let _ = Directory.CreateDirectory(nested)
        File.WriteAllText(dir.ChildPath(".gitattributes"), "*.txt eol=lf\n")
        let outside = dir.ChildPath("rules")
        File.WriteAllText(outside, "*.txt eol=crlf\n")
        let _ = File.CreateSymbolicLink(Path.Join(nested, ".gitattributes"), outside)
        let path = Path.Join(nested, "file.txt")
        let result = await LocalDriver(dir.Path).WriteAsync(Call("create"), path, "create",
            _ -> Plan(0, 0, "one\ntwo\n"), CancellationToken.None).WaitAsync(TestWatchdog.Timeout)
        Assert.Equal(ToolResultType.Success, result.ToolResult.ResultType)
        Assert.Equal("one\ntwo\n", File.ReadAllText(path))
    }

    @Fact
    public async func ResolvedDestinationSelectsProviderAndRepositoryAcrossRoots() Task {
        let left = Root()
        let right = Root()
        let alias = Path.Join(left, "linked")
        let lexical = Path.Join(alias, "new.txt")
        let physical = Path.Join(right, "new.txt")
        let attrs = Path.Join(right, ".gitattributes")
        let initial = RecordingExecutionTarget(resolve: (path string) -> {
            if path == lexical { throw FileNotFoundException() }
            Assert.Equal(alias, path)
            return right
        })
        using let output = MemoryStream()
        let final = RecordingExecutionTarget(
            stat: (path string, _ CancellationToken) -> {
                Assert.Equal(right, path)
                return ValueTask.FromResult[WorkspaceStat?](WorkspaceStat(WorkspaceEntryKind.Directory, nil, DateTimeOffset.UnixEpoch))
            }, read: (_ string) -> throw FileNotFoundException(),
            readNoFollow: (path string) -> {
                Assert.Equal(attrs, path)
                return MemoryStream(Encoding.UTF8.GetBytes("*.txt eol=crlf\n"))
            }, openWrite: (_ string, _ bool, _ CancellationToken) -> ValueTask.FromResult[Stream](output))
        let paths = LocalFileEffectPaths(() -> left, path ->
            if path.StartsWith(left, StringComparison.Ordinal) { FileEffectTarget(initial, "left", left) }
            else { FileEffectTarget(final, "right", right) }, () -> left)
        let driver = CreateDriver(paths, ApprovingInvoker(), ManualTimeProvider())
        let result = await driver.WriteAsync(Call("create"), lexical, "create", _ -> Plan(0, 0, "hello\n"),
            CancellationToken.None).WaitAsync(TestWatchdog.Timeout)
        Assert.Equal(ToolResultType.Success, result.ToolResult.ResultType)
        Assert.Contains("+++ b/new.txt\n", result.ToolResult.SessionLog)
        Assert.Equal("hello\r\n", Encoding.UTF8.GetString(output.ToArray()))
        Assert.Equal([]string{"realpath:$lexical", "realpath:$alias"}, initial.Calls)
        Assert.Equal([]string{"stat:$right", "read:$physical", "read-no-follow:$attrs", "write:$physical:False"}, final.Calls)
    }

    @Fact
    public async func ByteChangingInvisibleDiffIsRejected() Task {
        let root = Root()
        let path = Path.Join(root, "file")
        let fake = RecordingExecutionTarget(resolve: Identity, read: (_ string) -> MemoryStream([]uint8{0x93}))
        let driver = Driver(fake, root, FileGate((_ ToolPermissionRequest) -> throw InvalidOperationException()))
        let unchanged = await driver.WriteAsync(Call("edit"), path, "no-op", _ -> Plan(0, 0, ""), CancellationToken.None)
            .WaitAsync(TestWatchdog.Timeout)
        let changed = await driver.WriteAsync(Call("edit"), path, "edit", _ -> Plan(0, 1, "\ufffd"), CancellationToken.None)
            .WaitAsync(TestWatchdog.Timeout)
        Assert.Equal(ToolResultType.Success, unchanged.ToolResult.ResultType)
        Assert.Null(unchanged.CommittedFileEdits)
        Assert.Equal(InterfaceStrings.Format(StringKeys.S08_175), changed.ToolResult.Error)
        Assert.Equal([]string{"realpath:$path", "read:$path", "realpath:$path", "read:$path"}, fake.Calls)
    }

    @Fact
    public async func VisibleHunkDoesNotAuthorizeAnInvisibleSpan() Task {
        let root = Root()
        let path = Path.Join(root, "file")
        let fake = RecordingExecutionTarget(resolve: Identity,
            read: (_ string) -> MemoryStream([]uint8{0x61, 0x0a, 0x93}))
        let result = await Driver(fake, root, FileGate((_ ToolPermissionRequest) -> throw InvalidOperationException()))
            .WriteAsync(Call("edit"), path, "edit",
                _ -> FileEffectPlan([]FileTextChange{FileTextChange(0, 1, "b"), FileTextChange(2, 1, "\ufffd")}, "done"),
                CancellationToken.None).WaitAsync(TestWatchdog.Timeout)
        Assert.Equal(InterfaceStrings.Format(StringKeys.S08_175), result.ToolResult.Error)
        Assert.Equal([]string{"realpath:$path", "read:$path"}, fake.Calls)
    }

    @Fact
    public func AttributeEolUsesGitWildmatchRatherThanGalaxyGlobs() {
        let rules = "* eol=lf\n*.{txt,md} eol=crlf\npre**post eol=crlf\n**/nested.txt eol=crlf\n"
        Assert.Equal("\n", FileEffectEndings.ApplyAttributes(rules, "file.txt", nil))
        Assert.Equal("\r\n", FileEffectEndings.ApplyAttributes(rules, "file.{txt,md}", nil))
        Assert.Equal("\n", FileEffectEndings.ApplyAttributes(rules, "pre/a/post", nil))
        Assert.Equal("\r\n", FileEffectEndings.ApplyAttributes(rules, "nested.txt", nil))
    }

    @Fact
    public async func CancellationBeforeWriteOpenDoesNotModifyOrRecord() Task {
        let root = Root()
        let path = Path.Join(root, "file")
        using let cancellation = CancellationTokenSource()
        let fake = RecordingExecutionTarget(resolve: Identity, openWrite: (_ string, _ bool, _ CancellationToken) ->
            throw InvalidOperationException())
        let gate = FileGate((_ ToolPermissionRequest) -> {
            cancellation.Cancel()
            return ToolPermissionDecision.Approve()
        })
        let capture = RecordingCapture()
        let result = Driver(fake, root, gate).WriteAsync(Call("edit"), path, "edit", _ -> Plan(0, 0, "new"),
            cancellation.Token, recordEdit: _ -> throw InvalidOperationException(), rewind: capture.Seam)
        let _ = await Assert.ThrowsAnyAsync[OperationCanceledException](async () -> {
            let _ = await result.WaitAsync(TestWatchdog.Timeout)
        })
        Assert.Equal([]string{"realpath:$path", "read:$path"}, fake.Calls)
        Assert.Equal([]string{"stage:$path", "release"}, capture.Events)
    }

    @Theory
    @InlineData(false)
    @InlineData(true)
    public async func CallerCancellationDoesNotStopAStartedWrite(fail bool) Task {
        let writing = TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously)
        let released = TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously)
        let interrupted = TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously)
        let root = Root()
        let path = Path.Join(root, "file")
        using let cancellation = CancellationTokenSource()
        using let output = GatedWrite(writing, released)
        let fake = RecordingExecutionTarget(resolve: Identity,
            openWrite: (destination string, overwrite bool, token CancellationToken) -> {
                Assert.Equal(path, destination)
                Assert.True(overwrite)
                Assert.False(token.CanBeCanceled)
                return ValueTask.FromResult[Stream](output)
            })
        let recorded = List[ToolFileEdit]()
        let result = Driver(fake, root, onWriteWaitInterrupted: () -> interrupted.SetResult())
            .WriteAsync(Call("edit"), path, "edit", _ -> Plan(0, 0, "new"),
            cancellation.Token, recordEdit: edit -> recorded.Add(edit))
        try {
            await writing.Task.WaitAsync(TestWatchdog.Timeout)
            cancellation.Cancel()
            await interrupted.Task.WaitAsync(TestWatchdog.Timeout)
            Assert.False(result.IsCompleted)
            Assert.Empty(recorded)
            if fail { released.SetException(IOException()) }
            else { released.SetResult() }
            let outcome = await result.WaitAsync(TestWatchdog.Timeout)
            if fail {
                Assert.Equal(InterfaceStrings.Format(StringKeys.S08_174), outcome.ToolResult.Error)
                Assert.Null(outcome.CommittedFileEdits)
                Assert.Empty(recorded)
            } else {
                Assert.Equal(ToolResultType.Success, outcome.ToolResult.ResultType)
                Assert.Same(Assert.Single(recorded), Assert.Single(outcome.CommittedFileEdits!!))
                Assert.Equal("new", Encoding.UTF8.GetString(output.ToArray()))
            }
        } finally { let _ = released.TrySetResult() }
    }

    @Theory
    @InlineData(false)
    @InlineData(true)
    public async func HungWriteTimesOutAndKeepsThePathLockedUntilSettlement(cancelCaller bool) Task {
        let writing = TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously)
        let releaseWrite = TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously)
        let interrupted = TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously)
        let contended = TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously)
        let clock = FileTimerObservation()
        let root = Root()
        let path = Path.Join(root, "file")
        using let caller = CancellationTokenSource()
        using let firstOutput = GatedWrite(writing, releaseWrite)
        using let secondOutput = MemoryStream()
        var writeCount = 0
        var records = 0
        let capture = RecordingCapture()
        let fake = RecordingExecutionTarget(resolve: Identity,
            read: (_ string) -> MemoryStream(firstOutput.ToArray()),
            openWrite: (_ string, _ bool, token CancellationToken) -> {
                Assert.False(token.CanBeCanceled)
                writeCount++
                return ValueTask.FromResult[Stream](if writeCount == 1 { firstOutput } else { secondOutput })
            })
        let first = Driver(fake, root, clock: clock, onWriteWaitInterrupted: () -> interrupted.SetResult())
            .WriteAsync(Call("edit"), path, "first", _ -> Plan(0, 0, "first"),
                caller.Token, recordEdit: _ -> { let _ = Interlocked.Increment(ref records) },
                rewind: capture.Seam)
        try {
            await writing.Task.WaitAsync(TestWatchdog.Timeout)
            if cancelCaller {
                caller.Cancel()
                await interrupted.Task.WaitAsync(TestWatchdog.Timeout)
            }
            clock.Advance(TimeSpan.FromSeconds(29))
            Assert.Equal(0, clock.Firings)
            Assert.False(first.IsCompleted)
            clock.Advance(TimeSpan.FromSeconds(1))
            Assert.Equal(1, clock.Firings)
            let timeout = await first.WaitAsync(TestWatchdog.Timeout)
            Assert.Equal(ToolResultType.Timeout, timeout.ToolResult.ResultType)
            Assert.Equal(InterfaceStrings.Format(StringKeys.S08_176), timeout.ToolResult.Error)
            Assert.Null(timeout.CommittedFileEdits)
            Assert.False(releaseWrite.Task.IsCompleted)
            // No speculative postimage while the write is unsettled.
            Assert.Equal([]string{"stage:$path"}, capture.Events)

            let second = Driver(fake, root, clock: clock, onLockContended: () -> contended.SetResult())
                .WriteAsync(Call("edit"), path, "second", text -> Plan(text!!.Text.Length, 0, " second"),
                    CancellationToken.None, rewind: capture.Seam)
            await contended.Task.WaitAsync(TestWatchdog.Timeout)
            Assert.Equal([]string{"realpath:$path", "read:$path", "write:$path:True", "realpath:$path"}, fake.Calls)
            releaseWrite.SetResult()
            Assert.Equal(ToolResultType.Success, (await second.WaitAsync(TestWatchdog.Timeout)).ToolResult.ResultType)
            Assert.Equal("first second", Encoding.UTF8.GetString(secondOutput.ToArray()))
            await capture.WaitForSettlementsAsync(2)
            // The late write settles once, before the second writer can stage; it never records an edit.
            Assert.Equal([]string{"stage:$path", "verified:first", "stage:$path", "verified:first second"}, capture.Events)
            Assert.Equal(0, records)
        } finally { let _ = releaseWrite.TrySetResult() }
    }

    @Fact
    public async func LateWriteSettlesAVerifiedPostimageOnceAgainstItsOriginalTurn() Task {
        let clock = ManualTimeProvider()
        let files = MemoryFiles()
        files.Put("/work/a", "before")
        files.Alias("/link", "/work")
        let writing = TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously)
        let release = TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously)
        let contended = TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously)
        files.WriteGate = () -> {
            writing.TrySetResult()
            return release.Task
        }
        let manager = RewindCaptureManager(MemoryBackups(), clock)
        manager.BeginTurn("turn-1", "first")
        var records = 0
        let first = CreateDriver(MemoryPaths(files), ApprovingInvoker(), clock).WriteAsync(Call("edit"), "/work/a",
            "first", _ -> Plan(0, 6, "first"), CancellationToken.None,
            recordEdit: _ -> { let _ = Interlocked.Increment(ref records) }, rewind: manager)
        try {
            await writing.Task.WaitAsync(TestWatchdog.Timeout)
            clock.Advance(TimeSpan.FromSeconds(30))
            let timeout = await first.WaitAsync(TestWatchdog.Timeout)
            Assert.Equal(ToolResultType.Timeout, timeout.ToolResult.ResultType)
            Assert.Equal(InterfaceStrings.Format(StringKeys.S08_176), timeout.ToolResult.Error)
            Assert.Null(timeout.CommittedFileEdits)
            Assert.Equal(1, manager.InFlight)

            manager.BeginTurn("turn-2", "second")
            let second = CreateDriver(MemoryPaths(files), ApprovingInvoker(), clock, () -> contended.SetResult())
                .WriteAsync(Call("edit"), "/link/a", "second", text -> Plan(text!!.Text.Length, 0, " second"),
                    CancellationToken.None, recordEdit: _ -> { let _ = Interlocked.Increment(ref records) }, rewind: manager)
            await contended.Task.WaitAsync(TestWatchdog.Timeout)
            Assert.DoesNotContain("stat:/link/a", files.Calls)
            release.SetResult()
            Assert.Equal(ToolResultType.Success, (await second.WaitAsync(TestWatchdog.Timeout)).ToolResult.ResultType)
        } finally { let _ = release.TrySetResult() }

        let snapshots = await manager.ReadSnapshotsAsync(CancellationToken.None)
        Assert.Equal(1, records)
        Assert.Equal(0, manager.InFlight)
        Assert.Equal([]string{"turn-1", "turn-2"}, snapshots.Select(snapshot -> snapshot.EventId).ToArray())
        let late = Assert.Single(snapshots[0].Files)
        Assert.Equal(RewindCaptureManager.Hash(Encoding.UTF8.GetBytes("before")), late.Preimage.ContentHash)
        Assert.Equal(RewindCaptureManager.Hash(Encoding.UTF8.GetBytes("first")), late.Postimage!!.ContentHash)
        let alias = Assert.Single(snapshots[1].Files)
        Assert.Equal("/work/a", alias.Preimage.ResolvedPath)
        Assert.Equal(RewindCaptureManager.Hash(Encoding.UTF8.GetBytes("first")), alias.Preimage.ContentHash)
        // The late capture finished before the alias writer could stage.
        let calls = files.Calls.ToList()
        Assert.True(calls.LastIndexOf("stat:/work/a") < calls.IndexOf("stat:/link/a"))

        Assert.Equal(FileRestoreStatus.Restored, Assert.Single(await manager.RestoreAsync("turn-2", CancellationToken.None)).Status)
        Assert.Equal("first", files.Text("/work/a"))
        let restored = await manager.RestoreAsync("turn-1", CancellationToken.None)
        Assert.Equal(FileRestoreStatus.Restored, restored[0].Status)
        Assert.Equal("before", files.Text("/work/a"))
    }

    @Fact
    public async func TimerAndSettlementRacesReleaseThePathAndCaptureOnce() Task {
        let files = MemoryFiles()
        let manager = RewindCaptureManager(MemoryBackups(), ManualTimeProvider())
        var records = 0
        var timeouts = 0
        var acquisitions = 0
        for i in 0 ... 20 {
            let clock = ManualTimeProvider()
            let writing = TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously)
            let release = TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously)
            files.WriteGate = () -> {
                let _ = Interlocked.Increment(ref acquisitions)
                writing.TrySetResult()
                return release.Task
            }
            manager.BeginTurn("turn-$i", "race")
            // An on-time or timed-out write hands off the path lock if settlement is still pending;
            // otherwise the scope releases it. This writer must acquire the lock and reach its write.
            let write = CreateDriver(MemoryPaths(files), ApprovingInvoker(), clock).WriteAsync(Call("edit"), "/work/a",
                "edit", text -> Plan(0, text?.Text.Length ?? 0, "v$i"), CancellationToken.None,
                recordEdit: _ -> { let _ = Interlocked.Increment(ref records) }, rewind: manager)
            await writing.Task.WaitAsync(TestWatchdog.Timeout)
            Assert.Equal(i + 1, Volatile.Read(in acquisitions))
            let racers = []Task{
                Task.Run(() -> { let _ = release.TrySetResult() }),
                Task.Run(() -> clock.Advance(TimeSpan.FromSeconds(30)))
            }
            await Task.WhenAll(racers).WaitAsync(TestWatchdog.Timeout)
            let result = await write.WaitAsync(TestWatchdog.Timeout)
            if result.ToolResult.ResultType == ToolResultType.Timeout { timeouts++ }
            else { Assert.Equal(ToolResultType.Success, result.ToolResult.ResultType) }
            let snapshot = (await manager.ReadSnapshotsAsync(CancellationToken.None).WaitAsync(TestWatchdog.Timeout)).Last()
            Assert.Equal("turn-$i", snapshot.EventId)
            Assert.Equal(RewindCaptureManager.Hash(Encoding.UTF8.GetBytes("v$i")), Assert.Single(snapshot.Files).Postimage!!.ContentHash)
            Assert.Equal(0, manager.InFlight)
        }
        Assert.Equal(20, records + timeouts)
        Assert.Equal(20, acquisitions)

        files.WriteGate = nil
        let final = await CreateDriver(MemoryPaths(files), ApprovingInvoker(), ManualTimeProvider())
            .WriteAsync(Call("edit"), "/work/a", "edit", text -> Plan(0, text?.Text.Length ?? 0, "done"),
                CancellationToken.None).WaitAsync(TestWatchdog.Timeout)
        Assert.Equal(ToolResultType.Success, final.ToolResult.ResultType)
        Assert.Equal("done", files.Text("/work/a"))
    }

    @Fact
    public async func CancellationBeforeWriteOpenReleasesTheCaptureWithoutMutation() Task {
        let files = MemoryFiles()
        files.Put("/work/a", "before")
        using let cancellation = CancellationTokenSource()
        let manager = RewindCaptureManager(MemoryBackups(), ManualTimeProvider())
        manager.BeginTurn("turn-1", "edit")
        let gate = FileGate((_ ToolPermissionRequest) -> {
            cancellation.Cancel()
            return ToolPermissionDecision.Approve()
        })
        let result = CreateDriver(MemoryPaths(files), SessionToolInvoker(gate), ManualTimeProvider())
            .WriteAsync(Call("edit"), "/work/a", "edit", _ -> Plan(0, 6, "after"), cancellation.Token, rewind: manager)
        let _ = await Assert.ThrowsAnyAsync[OperationCanceledException](async () -> {
            let _ = await result.WaitAsync(TestWatchdog.Timeout)
        })
        Assert.Equal("before", files.Text("/work/a"))
        Assert.DoesNotContain(files.Calls, call -> call.StartsWith("write:"))
        Assert.Empty(await manager.ReadSnapshotsAsync(CancellationToken.None))
        Assert.Equal(0, manager.InFlight)
    }

    @Fact
    public async func DenialDoesNotWriteRecordOrRewind() Task {
        let capture = RecordingCapture()
        let fake = RecordingExecutionTarget(resolve: Identity)
        let root = Root()
        let result = await Driver(fake, root, FileGate((_ ToolPermissionRequest) -> ToolPermissionDecision.Deny("denied")))
            .WriteAsync(Call("edit"), Path.Join(root, "file"), "edit", _ -> Plan(0, 0, "new"), CancellationToken.None,
                recordEdit: _ -> throw InvalidOperationException(), rewind: capture.Seam)
            .WaitAsync(TestWatchdog.Timeout)
        Assert.Equal(ToolResultType.Denied, result.ToolResult.ResultType)
        Assert.Null(result.CommittedFileEdits)
        Assert.Empty(capture.Events)
        Assert.Equal(2, fake.Calls.Count)
    }

    @Fact
    public async func OversizedDiffFailsBeforePermissionOrWrite() Task {
        let fake = RecordingExecutionTarget(resolve: Identity)
        let root = Root()
        let driver = Driver(fake, root, FileGate((_ ToolPermissionRequest) -> throw InvalidOperationException()))
        let result = await driver.WriteAsync(Call("edit"), Path.Join(root, "file"), "edit",
            _ -> Plan(0, 0, String('x', UnifiedDiff.MAX_DIFF_SIZE_BYTES + 1)), CancellationToken.None)
            .WaitAsync(TestWatchdog.Timeout)
        Assert.Equal(InterfaceStrings.Format(StringKeys.S08_171), result.ToolResult.Error)
        Assert.Equal(2, fake.Calls.Count)

        using let input = TrackingInput()
        let large = RecordingExecutionTarget(resolve: Identity, read: (_ string) -> input)
        let preimage = await Driver(large, root).WriteAsync(Call("edit"), Path.Join(root, "large"), "edit",
            _ -> throw InvalidOperationException(), CancellationToken.None).WaitAsync(TestWatchdog.Timeout)
        Assert.Equal(InterfaceStrings.Format(StringKeys.S08_171), preimage.ToolResult.Error)
        Assert.Equal(int64(UnifiedDiff.MAX_DIFF_SIZE_BYTES + 1), input.Consumed)
    }

    @Fact
    public async func FailedWriteDoesNotRecordOrRewind() Task {
        let fake = RecordingExecutionTarget(resolve: Identity,
            openWrite: (_ string, _ bool, _ CancellationToken) -> throw IOException())
        let root = Root()
        let capture = RecordingCapture()
        let result = await Driver(fake, root).WriteAsync(Call("edit"), Path.Join(root, "file"), "edit",
            _ -> Plan(0, 0, "new"), CancellationToken.None, recordEdit: _ -> throw InvalidOperationException(),
            rewind: capture.Seam).WaitAsync(TestWatchdog.Timeout)
        Assert.Equal(InterfaceStrings.Format(StringKeys.S08_174), result.ToolResult.Error)
        Assert.Null(result.CommittedFileEdits)
        await capture.WaitForSettlementsAsync(1)
        Assert.Equal([]string{"stage:${Path.Join(root, "file")}", "skip:writeFailed"}, capture.Events)
    }

    @Theory
    @InlineData(true)
    @InlineData(false)
    public async func CaptureFaultsLeaveTheResultAndPathLockUnchanged(stageFault bool) Task {
        let root = Root()
        let path = Path.Join(root, "file")
        let outputs = List[MemoryStream]()
        let fake = RecordingExecutionTarget(resolve: Identity, openWrite: (_ string, _ bool, _ CancellationToken) -> {
            let output = MemoryStream()
            outputs.Add(output)
            return ValueTask.FromResult[Stream](output)
        })
        let capture = RecordingCapture(stageFault: stageFault, settleFault: !stageFault)
        for text in []string{"one", "two"} {
            let result = await Driver(fake, root).WriteAsync(Call("edit"), path, "edit", _ -> Plan(0, 0, text),
                CancellationToken.None, rewind: capture.Seam).WaitAsync(TestWatchdog.Timeout)
            Assert.Equal(ToolResultType.Success, result.ToolResult.ResultType)
            Assert.Single(result.CommittedFileEdits!!)
        }
        Assert.Equal(2, outputs.Count)
        if !stageFault {
            await capture.WaitForSettlementsAsync(2)
            // A faulted verification falls back to a skipped capture once.
            Assert.Equal([]string{"stage:$path", "verified:one", "skip:captureFailed", "stage:$path", "verified:two",
                "skip:captureFailed"}, capture.Events)
        } else {
            Assert.Equal([]string{"stage:$path", "stage:$path"}, capture.Events)
        }
    }

    private func Driver(target RecordingExecutionTarget, root string, gate IToolPermissionGate? = nil,
                        clock TimeProvider? = nil, onLockContended Action? = nil,
                        onWriteWaitInterrupted Action? = nil) FileEffectDriver[EffectCall, ToolFileEdit, ToolExecutionEnvelope] {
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
        let router = ExecutionRouter(registry, ExecutionLaunchers())
        let descriptor = ExecutionTargetDescriptor("container", "fixture", "file-effects", workdir: root)
        let resolver = LocalFileEffectPaths(() -> root, _ -> FileEffectTarget(
            router.Bind(ExecutionPlacement.Workspace, descriptor).Files(), root), () -> root)
        return CreateDriver(resolver, SessionToolInvoker(gate ?? FileGate((_ ToolPermissionRequest) ->
            ToolPermissionDecision.Approve())),
            clock ?? ManualTimeProvider(), onLockContended, onWriteWaitInterrupted)
    }

    private func Call(name string) EffectCall -> EffectCall("edit-id", EffectInput(name, "{}"))

    private func LocalDriver(root string) FileEffectDriver[EffectCall, ToolFileEdit, ToolExecutionEnvelope] {
        let router = ExecutionRouter(HostScopeFixture.CreateRegistry(), ExecutionLaunchers())
        let resolver = LocalFileEffectPaths(() -> root,
            _ -> FileEffectTarget(router.Bind(ExecutionPlacement.Workspace).Files(), "local"), () -> root)
        return CreateDriver(resolver, ApprovingInvoker(), ManualTimeProvider())
    }

    private func CreateDriver(paths IFileEffectPaths, invoker SessionToolInvoker, clock TimeProvider,
                              onLockContended Action? = nil, onWriteWaitInterrupted Action? = nil)
        FileEffectDriver[EffectCall, ToolFileEdit, ToolExecutionEnvelope] ->
        FileEffectDriver[EffectCall, ToolFileEdit, ToolExecutionEnvelope](paths, FileInvocation(invoker), clock,
            onLockContended, onWriteWaitInterrupted)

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

    private func ApprovingInvoker() SessionToolInvoker ->
        SessionToolInvoker(FileGate((_ ToolPermissionRequest) -> ToolPermissionDecision.Approve()))

    private func Plan(start int32, length int32, replacement string) FileEffectPlan ->
        FileEffectPlan([]FileTextChange{FileTextChange(start, length, replacement)}, "done")

    private func Root() string ->
        Path.Join(if OperatingSystem.IsWindows() { "C:\\" } else { "/" }, "file-effect-tests", Guid.NewGuid().ToString("N"))

    private func Identity(path string) string -> path

    private class FileGate(evaluate Func[ToolPermissionRequest, ToolPermissionDecision]) : IToolPermissionGate {
        public func Evaluate(request ToolPermissionRequest) ToolPermissionDecision -> evaluate(request)
    }

    private class ProviderPath(files IWorkspaceFiles) : IFileEffectPaths {
        public func ResolveAsync(toolName string?, path string, io FileEffectIo, token CancellationToken) Task[ResolvedFileEffectPath] {
            let full = "volume::$path"
            return Task.FromResult(ResolvedFileEffectPath(full, full, FileEffectTarget(files, "fixture-provider"), path, false,
                false, Array.Empty[FileAttributeSource]()))
        }
    }

    private class MemoryPaths(files MemoryFiles) : IFileEffectPaths {
        public func ResolveAsync(toolName string?, path string, io FileEffectIo, token CancellationToken) Task[ResolvedFileEffectPath] ->
            Task.FromResult(ResolvedFileEffectPath(path, files.Canonical(path), FileEffectTarget(files, "memory"), path, false,
                false, Array.Empty[FileAttributeSource]()))
    }

    private class FileTimerObservation : TimeProvider {
        private let inner ManualTimeProvider = ManualTimeProvider()
        internal var Firings int32

        internal func Advance(delta TimeSpan) { inner.Advance(delta) }
        public override prop TimestampFrequency int64 -> inner.TimestampFrequency
        public override func GetTimestamp() int64 -> inner.GetTimestamp()

        public override func CreateTimer(callback TimerCallback, state object?, dueTime TimeSpan, period TimeSpan) ITimer ->
            inner.CreateTimer(value -> {
                Firings++
                callback(value)
            }, state, dueTime, period)
    }

    private class GatedWrite(writing TaskCompletionSource, released TaskCompletionSource) : MemoryStream {
        public override func WriteAsync(buffer ReadOnlyMemory[uint8], token CancellationToken) ValueTask {
            Assert.False(token.CanBeCanceled)
            Write(buffer.Span)
            writing.SetResult()
            return ValueTask(released.Task)
        }
    }

    private sealed class RecordingCapture(stageFault bool = false, settleFault bool = false)
        : IFileChangeCapture[IWorkspaceFiles] {
        private let events List[string] = List[string]()
        private let settlements SemaphoreSlim = SemaphoreSlim(0)

        internal prop Seam IFileChangeCapture[IWorkspaceFiles] { get -> this }

        internal prop Events []string { get { lock events { return events.ToArray() } } }

        internal func Add(value string) { lock events { events.Add(value) } }

        internal func Settled() { let _ = settlements.Release() }

        internal async func WaitForSettlementsAsync(count int32) Task {
            for _ in 0 ... count { await settlements.WaitAsync(TestWatchdog.Timeout).ConfigureAwait(false) }
        }

        public func StageAsync(path string, files IWorkspaceFiles, token CancellationToken) Task[IFileCaptureLease?] {
            Add("stage:$path")
            if stageFault { throw InvalidOperationException() }
            return Task.FromResult[IFileCaptureLease?](RecordingLease(this, settleFault))
        }
    }

    private sealed class RecordingLease(owner RecordingCapture, fault bool) : IFileCaptureLease {
        private var settled int32

        public func ReleaseUnchanged() { Settle("release") }

        public func Skip(reason string) { Settle("skip:$reason") }

        public func RecordVerifiedAsync(expected []uint8) Task {
            let text = if expected.All(value -> value < 0x80) { Encoding.ASCII.GetString(expected) }
                else { "[${BitConverter.ToString(expected).Replace("-", " ")}]" }
            if fault {
                owner.Add("verified:$text")
                throw InvalidOperationException()
            }
            Settle("verified:$text")
            return Task.CompletedTask
        }

        private func Settle(value string) {
            if Interlocked.Exchange(ref settled, 1) != 0 { return }
            owner.Add(value)
            owner.Settled()
        }
    }

    private class TrackingInput : MemoryStream {
        internal var Consumed int64

        public init() : base(GC.AllocateArray[uint8](UnifiedDiff.MAX_DIFF_SIZE_BYTES + 131072)) {}

        public override func ReadAsync(buffer Memory[uint8], token CancellationToken) ValueTask[int32] {
            let count = Read(buffer.Span)
            Consumed += count
            return ValueTask.FromResult(count)
        }
    }
}
