package Galaxy.Base.Tests.Protocol

import Galaxy.Base.IO
import Galaxy.Base.Strings
import Galaxy.Base.Time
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
        var published = false
        let fake = RecordingExecutionTarget(
            resolve: (_ string) -> path,
            read: (_ string) -> MemoryStream(if published { firstOutput.ToArray() } else { Encoding.UTF8.GetBytes("original") }),
            openWrite: (_ string, _ bool, _ CancellationToken) -> {
                writes++
                if writes == 1 {
                    firstWriting.SetResult()
                    return ValueTask[Stream](permitFirst.Task)
                }
                return ValueTask.FromResult[Stream](secondOutput)
            }, rename: (_ string, _ string, _ bool, _ CancellationToken) -> {
                published = true
                return ValueTask.CompletedTask
            })
        let driver = Driver(fake, root)
        let first = driver.WriteAsync(Call("edit"), path, "replace", text -> Plan(0, text!!.Text.Length, "first"),
            CancellationToken.None)
        try {
            await firstWriting.Task.WaitAsync(TestWatchdog.Timeout)
            let second = Driver(fake, root, onLockContended: () -> secondWaiting.SetResult()).WriteAsync(Call("edit"), alias, "append",
                text -> Plan(text!!.Text.Length, 0, " second"), CancellationToken.None)
            await secondWaiting.Task.WaitAsync(TestWatchdog.Timeout)
            permitFirst.SetResult(firstOutput)
            Assert.Equal(ToolResultType.Success, (await first.WaitAsync(TestWatchdog.Timeout)).ToolResult.ResultType)
            Assert.Equal(ToolResultType.Success, (await second.WaitAsync(TestWatchdog.Timeout)).ToolResult.ResultType)
            Assert.Equal("first second", Encoding.UTF8.GetString(secondOutput.ToArray()))
            Assert.Equal([]string{"realpath:$path", "read:$path", "stage", "realpath:$alias", "publish", "read:$path",
                "stage", "publish"}, Effects(fake))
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
        let result = Driver(fake, root, clock: clock).WriteAsync(Call("edit"), Path.Join(root, "file"),
            "edit", _ -> throw InvalidOperationException(), CancellationToken.None)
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
        } finally { let _ = finish.TrySetResult(Stream.Null) }
    }

    @Fact
    public async func NonUtf8EditRetainsUntouchedBytesAndUsesExecutionTarget() Task {
        let input = []uint8{0x93, 0x0a, 0x61, 0x0a, 0x96, 0x0a}
        using let output = MemoryStream()
        let path = Path.Join(Root(), "file")
        let observed = List[string]()
        let gate = FileGate((request ToolPermissionRequest) -> {
            let write = Assert.IsType[WritePermissionRequest](request)
            Assert.Equal(path, write.FileName)
            Assert.Contains("-a\n+b\n", write.Diff)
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
        let result = await Driver(fake, Path.GetDirectoryName(path)!!, gate).WriteAsync(Call("edit"), path, "edit",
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
            rewindPostimage: _ -> observed.Add("rewind")).WaitAsync(TestWatchdog.Timeout)
        Assert.Equal(ToolResultType.Success, result.ToolResult.ResultType)
        Assert.Contains("-a\n+b\n", result.ToolResult.SessionLog)
        Assert.Single(result.CommittedFileEdits!!)
        Assert.Equal([]string{"plan", "permission", "write", "record", "rewind"}, observed)
        Assert.Equal([]string{"realpath:$path", "read:$path", "stage", "publish"}, Effects(fake))
        Assert.Contains(fake.Calls, entry -> entry.StartsWith("rename:" + Path.Join(Path.GetDirectoryName(path)!!, ".galaxy-write-")) &&
            entry.EndsWith(":$path:True"))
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
            if p == marker { WorkspaceStat(WorkspaceEntryKind.File, nil, DateTimeOffset.UnixEpoch) } else { nil }),
            read: (p string) -> {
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
        Assert.Equal([]string{"realpath:$path", "realpath:$sub", "read:$path", "stat:$childMarker", "stat:$marker",
            "read:$attr", "read:$childAttr", "stage", "publish"}, Effects(fake))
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
        let driver = FileEffectDriver(paths, SessionToolInvoker(), ManualTimeProvider())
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

        let custom = FileEffectDriver(ProviderPath(right), SessionToolInvoker(FileGate((_ ToolPermissionRequest) ->
            ToolPermissionDecision.Approve())), ManualTimeProvider())
        Assert.Equal("right", (await custom.ReadAsync("view", "file", token).WaitAsync(TestWatchdog.Timeout))!!.Text)
        Assert.Equal("read:volume::file", right.Calls[right.Calls.Count - 1])
        let edited = await custom.WriteAsync(Call("edit"), "file", "edit", _ -> Plan(0, 5, "new"), token)
            .WaitAsync(TestWatchdog.Timeout)
        Assert.Equal(ToolResultType.Success, edited.ToolResult.ResultType)
        Assert.Equal([]string{"read:volume::file", "write:volume::stage:False", "rename:volume::stage:volume::file:True"},
            right.Calls.TakeLast(3))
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
        let router = ExecutionRouter(HostScopeFixture.CreateRegistry(), ExecutionLaunchers())
        let resolver = LocalFileEffectPaths(() -> dir.Path,
            _ -> FileEffectTarget(router.Bind(ExecutionPlacement.Workspace).Files(), "local"), () -> dir.Path)
        let driver = FileEffectDriver(resolver, SessionToolInvoker(), ManualTimeProvider())
        let text = await driver.ReadAsync("view", "link/../file", CancellationToken.None).WaitAsync(TestWatchdog.Timeout)
        Assert.Equal("physical", text!!.Text)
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
    public func AttributeEolUsesGitWildmatchRatherThanGalaxyGlobs() {
        let rules = "* eol=lf\n*.{txt,md} eol=crlf\npre**post eol=crlf\n**/nested.txt eol=crlf\n"
        Assert.Equal("\n", FileEffectEndings.ApplyAttributes(rules, "file.txt", nil))
        Assert.Equal("\r\n", FileEffectEndings.ApplyAttributes(rules, "file.{txt,md}", nil))
        Assert.Equal("\n", FileEffectEndings.ApplyAttributes(rules, "pre/a/post", nil))
        Assert.Equal("\r\n", FileEffectEndings.ApplyAttributes(rules, "nested.txt", nil))
    }

    @Fact
    public async func CancellationDuringStagingDoesNotPublishOrRecord() Task {
        let staged = TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously)
        let released = TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously)
        let cleaned = TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously)
        let root = Root()
        let path = Path.Join(root, "file")
        using let cancellation = CancellationTokenSource()
        let fake = RecordingExecutionTarget(resolve: Identity,
            read: (_ string) -> MemoryStream(Encoding.UTF8.GetBytes("original")),
            openWrite: (stage string, overwrite bool, token CancellationToken) -> {
                Assert.NotEqual(path, stage)
                Assert.False(overwrite)
                return ValueTask.FromResult[Stream](GatedStage(staged, released, cleaned))
            })
        let result = Driver(fake, root).WriteAsync(Call("edit"), path, "edit", _ -> Plan(0, 8, "replacement"),
            cancellation.Token, recordEdit: _ -> throw InvalidOperationException())
        try {
            await staged.Task.WaitAsync(TestWatchdog.Timeout)
            cancellation.Cancel()
            let _ = await Assert.ThrowsAnyAsync[OperationCanceledException](async () -> {
                let _ = await result.WaitAsync(TestWatchdog.Timeout)
            })
        } finally { let _ = released.TrySetResult() }
        await cleaned.Task.WaitAsync(TestWatchdog.Timeout)
        let settled = await Driver(fake, root).WriteAsync(Call("edit"), path, "observe", _ -> Plan(0, 0, ""),
            CancellationToken.None).WaitAsync(TestWatchdog.Timeout)
        Assert.Null(settled.CommittedFileEdits)
        Assert.DoesNotContain("publish", Effects(fake))
        Assert.Contains(fake.Calls, call -> call.StartsWith("delete:"))
    }

    @Fact
    public async func CancellationAfterPublicationStartsStillRecordsTheCommit() Task {
        let publishing = TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously)
        let released = TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously)
        let root = Root()
        let path = Path.Join(root, "file")
        using let cancellation = CancellationTokenSource()
        let fake = RecordingExecutionTarget(resolve: Identity,
            rename: (_ string, destination string, _ bool, token CancellationToken) -> {
                Assert.Equal(path, destination)
                Assert.False(token.CanBeCanceled)
                publishing.SetResult()
                return ValueTask(released.Task)
            })
        let recorded = List[ToolFileEdit]()
        let result = Driver(fake, root).WriteAsync(Call("edit"), path, "edit", _ -> Plan(0, 0, "new"),
            cancellation.Token, recordEdit: edit -> recorded.Add(edit))
        try {
            await publishing.Task.WaitAsync(TestWatchdog.Timeout)
            cancellation.Cancel()
            released.SetResult()
            let outcome = await result.WaitAsync(TestWatchdog.Timeout)
            Assert.Equal(ToolResultType.Success, outcome.ToolResult.ResultType)
            Assert.Same(Assert.Single(recorded), Assert.Single(outcome.CommittedFileEdits!!))
        } finally { let _ = released.TrySetResult() }
    }

    @Fact
    public async func DenialDoesNotWriteRecordOrRewind() Task {
        let fake = RecordingExecutionTarget(resolve: Identity)
        let root = Root()
        let result = await Driver(fake, root, FileGate((_ ToolPermissionRequest) -> ToolPermissionDecision.Deny("denied")))
            .WriteAsync(Call("edit"), Path.Join(root, "file"), "edit", _ -> Plan(0, 0, "new"), CancellationToken.None,
                recordEdit: _ -> throw InvalidOperationException(), rewindPostimage: _ -> throw InvalidOperationException())
            .WaitAsync(TestWatchdog.Timeout)
        Assert.Equal(ToolResultType.Denied, result.ToolResult.ResultType)
        Assert.Null(result.CommittedFileEdits)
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
        let result = await Driver(fake, root).WriteAsync(Call("edit"), Path.Join(root, "file"), "edit",
            _ -> Plan(0, 0, "new"), CancellationToken.None, recordEdit: _ -> throw InvalidOperationException(),
            rewindPostimage: _ -> throw InvalidOperationException()).WaitAsync(TestWatchdog.Timeout)
        Assert.Equal(InterfaceStrings.Format(StringKeys.S08_174), result.ToolResult.Error)
        Assert.Null(result.CommittedFileEdits)
    }

    private func Driver(target RecordingExecutionTarget, root string, gate IToolPermissionGate? = nil,
                        clock TimeProvider? = nil, onLockContended Action? = nil) FileEffectDriver {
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
        return FileEffectDriver(resolver, SessionToolInvoker(gate ?? FileGate((_ ToolPermissionRequest) ->
            ToolPermissionDecision.Approve())),
            clock ?? ManualTimeProvider(), onLockContended)
    }

    private func Call(name string) EffectCall -> EffectCall("edit-id", EffectInput(name, "{}"))

    private func Plan(start int32, length int32, replacement string) FileEffectPlan ->
        FileEffectPlan([]FileTextChange{FileTextChange(start, length, replacement)}, "done")

    private func Root() string ->
        Path.Join(if OperatingSystem.IsWindows() { "C:\\" } else { "/" }, "file-effect-tests", Guid.NewGuid().ToString("N"))

    private func Effects(target RecordingExecutionTarget) []string ->
        target.Calls.Select(entry -> if entry.StartsWith("write:") { "stage" }
            else if entry.StartsWith("rename:") { "publish" } else { entry }).ToArray()

    private func Identity(path string) string -> path

    private class FileGate(evaluate Func[ToolPermissionRequest, ToolPermissionDecision]) : IToolPermissionGate {
        public func Evaluate(request ToolPermissionRequest) ToolPermissionDecision -> evaluate(request)
    }

    private class ProviderPath(files IWorkspaceFiles) : IFileEffectPaths {
        public func ResolveAsync(toolName string?, path string, io FileEffectIo, token CancellationToken) Task[ResolvedFileEffectPath] {
            let full = "volume::$path"
            return Task.FromResult(ResolvedFileEffectPath(full, full, FileEffectTarget(files, "fixture-provider"), path, false,
                false, Array.Empty[FileAttributeSource](), "volume::stage"))
        }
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

    private class GatedStage(staged TaskCompletionSource, released TaskCompletionSource,
                            cleaned TaskCompletionSource) : MemoryStream {
        public override func WriteAsync(buffer ReadOnlyMemory[uint8], token CancellationToken) ValueTask {
            WriteByte(buffer.Span[0])
            staged.SetResult()
            return ValueTask(released.Task)
        }

        protected override func Dispose(disposing bool) {
            base.Dispose(disposing)
            let _ = cleaned.TrySetResult()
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
