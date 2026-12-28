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
import System.Text
import System.Threading
import System.Threading.Tasks
import Xunit

public class FileEffectDriverTests {
    @Fact
    public async func ConcurrentWritesPlanAgainstTheCommittedPreimage() Task {
        let firstWriting = TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously)
        let permitFirst = TaskCompletionSource[Stream](TaskCreationOptions.RunContinuationsAsynchronously)
        using let firstOutput = MemoryStream()
        using let secondOutput = MemoryStream()
        var writes = 0
        let fake = RecordingExecutionTarget(
            read: (_ string) -> MemoryStream(if writes == 0 { Encoding.UTF8.GetBytes("original") } else { firstOutput.ToArray() }),
            openWrite: (_ string, _ bool, _ CancellationToken) -> {
                writes++
                if writes == 1 {
                    firstWriting.SetResult()
                    return ValueTask[Stream](permitFirst.Task)
                }
                return ValueTask.FromResult[Stream](secondOutput)
            })
        let root = Root()
        let path = Path.Join(root, "file")
        let driver = Driver(fake, root)
        let first = driver.WriteAsync(Call("edit"), path, "replace", text -> Plan(0, text!!.Text.Length, "first"),
            CancellationToken.None)
        try {
            await firstWriting.Task.WaitAsync(TestWatchdog.Timeout)
            let second = Driver(fake, root).WriteAsync(Call("edit"), Path.Join(root, ".", "file"), "append",
                text -> Plan(text!!.Text.Length, 0, " second"), CancellationToken.None)
            permitFirst.SetResult(firstOutput)
            Assert.Equal(ToolResultType.Success, (await first.WaitAsync(TestWatchdog.Timeout)).ToolResult.ResultType)
            Assert.Equal(ToolResultType.Success, (await second.WaitAsync(TestWatchdog.Timeout)).ToolResult.ResultType)
            Assert.Equal("first second", Encoding.UTF8.GetString(secondOutput.ToArray()))
            Assert.Equal([]string{"read:$path", "write:$path:True", "read:$path", "write:$path:True"}, fake.Calls)
        } finally { let _ = permitFirst.TrySetResult(firstOutput) }
    }

    @Fact
    public async func MissingRelativeEditFailsBeforePlanning() Task {
        let fake = RecordingExecutionTarget()
        let root = Root()
        let driver = Driver(fake, root)
        let result = await driver.WriteAsync(Call("edit"), "missing", "edit",
            _ -> throw InvalidOperationException(), CancellationToken.None).WaitAsync(TestWatchdog.Timeout)
        Assert.Equal(ToolResultType.Failure, result.ToolResult.ResultType)
        Assert.Equal(InterfaceStrings.Format(StringKeys.S08_165), result.ToolResult.Error)
        Assert.Equal("stat:" + Path.Join(root, "missing"), Assert.Single(fake.Calls))
    }

    @Fact
    public async func HungReadTimesOutOnInjectedClock() Task {
        let clock = ManualTimeProvider()
        let reading = TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously)
        let finish = TaskCompletionSource[Stream](TaskCreationOptions.RunContinuationsAsynchronously)
        let fake = RecordingExecutionTarget(openRead: (_ string, _ CancellationToken) -> {
            reading.SetResult()
            return ValueTask[Stream](finish.Task)
        })
        let root = Root()
        let result = Driver(fake, root, clock: clock).WriteAsync(Call("edit"), Path.Join(root, "file"),
            "edit", _ -> throw InvalidOperationException(), CancellationToken.None)
        try {
            await reading.Task.WaitAsync(TestWatchdog.Timeout)
            clock.Advance(TimeSpan.FromSeconds(29))
            Assert.False(result.IsCompleted)
            clock.Advance(TimeSpan.FromSeconds(1))
            let timedOut = await result.WaitAsync(TestWatchdog.Timeout)
            Assert.Equal(ToolResultType.Timeout, timedOut.ToolResult.ResultType)
            Assert.Equal(InterfaceStrings.Format(StringKeys.S08_167), timedOut.ToolResult.Error)
            Assert.Single(fake.Calls)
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
        let fake = RecordingExecutionTarget(read: (_ string) -> MemoryStream(input),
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
        Assert.Equal([]string{"read:$path", "write:$path:True"}, fake.Calls)
        Assert.Single(fake.Descriptors)
        Assert.Equal([]uint8{0x93, 0x0a, 0x62, 0x0a, 0x96, 0x0a}, output.ToArray())
    }

    @Fact
    public async func BomAndMixedUntouchedEndingsSurviveCrlfInsertion() Task {
        let original = "\ufefffirst\r\nsecond\r\nthird\n"
        using let output = MemoryStream()
        let fake = RecordingExecutionTarget(read: (_ string) -> MemoryStream(Encoding.UTF8.GetBytes(original)),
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
        let fake = RecordingExecutionTarget(stat: (p string, _ CancellationToken) -> ValueTask.FromResult[WorkspaceStat?](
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
        Assert.Equal([]string{"read:$path", "stat:$childMarker", "stat:$marker", "read:$attr",
            "read:$childAttr", "write:$path:False"}, fake.Calls)
    }

    @Fact
    public async func PathResolutionUsesLiveCwdAndSelectedProvider() Task {
        let first = Root()
        let second = Root()
        let temporary = Root()
        var cwd = first
        let left = RecordingExecutionTarget(read: (_ string) -> MemoryStream(Encoding.UTF8.GetBytes("left")))
        let right = RecordingExecutionTarget(read: (_ string) -> MemoryStream(Encoding.UTF8.GetBytes("right")))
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
        Assert.Equal("read:" + Path.Join(first, "file"), Assert.Single(left.Calls))
        Assert.Equal([]string{"read:" + Path.Join(second, "file"), "read:" + Path.Join(second, "another"),
            "read:" + Path.Join(temporary, "temp"), "read:" + Path.Join(temporary, "temp2")}, right.Calls)

        let custom = FileEffectDriver(ProviderPath(right), SessionToolInvoker(), ManualTimeProvider())
        Assert.Equal("right", (await custom.ReadAsync("view", "file", token).WaitAsync(TestWatchdog.Timeout))!!.Text)
        Assert.Equal("read:volume::file", right.Calls[right.Calls.Count - 1])
    }

    @Fact
    public async func UncRefusedBeforeProviderAccess() Task {
        if !OperatingSystem.IsWindows() { return }
        let fake = RecordingExecutionTarget()
        let result = await Driver(fake, Root()).WriteAsync(Call("create"), "\\\\server\\share\\file",
            "write", _ -> throw InvalidOperationException(), CancellationToken.None).WaitAsync(TestWatchdog.Timeout)
        Assert.Equal(InterfaceStrings.Format(StringKeys.S08_166), result.ToolResult.Error)
        Assert.Empty(fake.Descriptors)
        Assert.Empty(fake.Calls)
    }

    @Fact
    public async func DenialDoesNotWriteRecordOrRewind() Task {
        let fake = RecordingExecutionTarget()
        let root = Root()
        let result = await Driver(fake, root, FileGate((_ ToolPermissionRequest) -> ToolPermissionDecision.Deny("denied")))
            .WriteAsync(Call("edit"), Path.Join(root, "file"), "edit", _ -> Plan(0, 0, "new"), CancellationToken.None,
                recordEdit: _ -> throw InvalidOperationException(), rewindPostimage: _ -> throw InvalidOperationException())
            .WaitAsync(TestWatchdog.Timeout)
        Assert.Equal(ToolResultType.Denied, result.ToolResult.ResultType)
        Assert.Null(result.CommittedFileEdits)
        Assert.Single(fake.Calls)
    }

    @Fact
    public async func OversizedDiffFailsBeforePermissionOrWrite() Task {
        let fake = RecordingExecutionTarget()
        let root = Root()
        let driver = Driver(fake, root, FileGate((_ ToolPermissionRequest) -> throw InvalidOperationException()))
        let result = await driver.WriteAsync(Call("edit"), Path.Join(root, "file"), "edit",
            _ -> Plan(0, 0, String('x', UnifiedDiff.MAX_DIFF_SIZE_BYTES + 1)), CancellationToken.None)
            .WaitAsync(TestWatchdog.Timeout)
        Assert.Equal(InterfaceStrings.Format(StringKeys.S08_168), result.ToolResult.Error)
        Assert.Single(fake.Calls)
    }

    @Fact
    public async func FailedWriteDoesNotRecordOrRewind() Task {
        let fake = RecordingExecutionTarget(openWrite: (_ string, _ bool, _ CancellationToken) -> throw IOException())
        let root = Root()
        let result = await Driver(fake, root).WriteAsync(Call("edit"), Path.Join(root, "file"), "edit",
            _ -> Plan(0, 0, "new"), CancellationToken.None, recordEdit: _ -> throw InvalidOperationException(),
            rewindPostimage: _ -> throw InvalidOperationException()).WaitAsync(TestWatchdog.Timeout)
        Assert.Equal(InterfaceStrings.Format(StringKeys.S08_169), result.ToolResult.Error)
        Assert.Null(result.CommittedFileEdits)
    }

    private func Driver(target RecordingExecutionTarget, root string, gate IToolPermissionGate? = nil,
                        clock TimeProvider? = nil) FileEffectDriver {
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
            clock ?? ManualTimeProvider())
    }

    private func Call(name string) EffectCall -> EffectCall("edit-id", EffectInput(name, "{}"))

    private func Plan(start int32, length int32, replacement string) FileEffectPlan ->
        FileEffectPlan([]FileTextChange{FileTextChange(start, length, replacement)}, "done")

    private func Root() string ->
        Path.Join(if OperatingSystem.IsWindows() { "C:\\" } else { "/" }, "file-effect-tests", Guid.NewGuid().ToString("N"))

    private class FileGate(evaluate Func[ToolPermissionRequest, ToolPermissionDecision]) : IToolPermissionGate {
        public func Evaluate(request ToolPermissionRequest) ToolPermissionDecision -> evaluate(request)
    }

    private class ProviderPath(files IWorkspaceFiles) : IFileEffectPaths {
        public func Resolve(toolName string?, path string) ResolvedFileEffectPath {
            let full = "volume::$path"
            return ResolvedFileEffectPath(full, full, FileEffectTarget(files, "fixture-provider"), path, false,
                false, Array.Empty[FileAttributeSource]())
        }
    }
}
