package Galaxy.Base.Tests.Protocol

import Galaxy.Base.Configuration
import Galaxy.Base.Processes
import Galaxy.Base.Time
import Galaxy.Runtime.Core
import Galaxy.Testing.Common
import System
import System.Collections.Generic
import System.Diagnostics
import System.IO
import System.Linq
import System.Runtime.InteropServices
import System.Text.Json
import System.Threading
import System.Threading.Tasks
import Xunit

public class ExecutionTests {
    @Fact
    public async func LocalSpawnPreservesArgvCwdEnvironmentAndPipes() Task {
        using let cwd = TestTempDirectory("execution")
        using let deadline = CancellationTokenSource(TimeSpan.FromSeconds(40))
        let process = ProcessScope(HostScopeFixture.CreateRegistry())
        using let engine = process.OpenEngine(LaunchConfiguration(), executionLaunchers: LocalLaunchers())
        let local = engine.Execution.Bind(ExecutionPlacement.Workspace)
        var launchCwd = cwd.Path
        if !OperatingSystem.IsWindows() {
            let _ = Directory.CreateDirectory(cwd.ChildPath("real/child"))
            let _ = Directory.CreateSymbolicLink(cwd.ChildPath("alias"), "real/child")
            launchCwd = cwd.ChildPath("alias/..")
        }
        let args = []string{Dotnet(), Fixture(), "execution", "one \"quoted\" argument"}
        let environment = List[KeyValuePair[string, string]]{KeyValuePair[string, string]("GALAXY_EXECUTION_TEST", "explicit")}
        var systemRoot string? = nil
        var processorArchitecture string? = nil
        if OperatingSystem.IsWindows() {
            // Windows ARM64 adds processor architecture at startup; supply it explicitly along with SystemRoot.
            systemRoot = Path.GetDirectoryName(Environment.SystemDirectory)!!
            processorArchitecture = Environment.GetEnvironmentVariable("PROCESSOR_ARCHITECTURE") ??
                                    throw InvalidOperationException("The Windows test host did not report its processor architecture.")
            environment.Add(KeyValuePair[string, string]("SystemRoot", systemRoot))
            environment.Add(KeyValuePair[string, string]("PROCESSOR_ARCHITECTURE", processorArchitecture))
        }
        let child = await local.SpawnAsync(ExecutionSpawn(args, launchCwd, environment), deadline.Token)
        try {
            using let stdout = StreamReader(child.StandardOutput)
            using let stderr = StreamReader(child.StandardError)
            let output = stdout.ReadToEndAsync(deadline.Token)
            let error = stderr.ReadToEndAsync(deadline.Token)
            using let input = StreamWriter(child.StandardInput)
            await input.WriteLineAsync("stdin".AsMemory(), deadline.Token)
            await input.FlushAsync(deadline.Token)
            let lines = (await output).TrimEnd('\r', '\n').Split('\n')
            Assert.Equal(3, lines.Length)
            let observed = lines[0].TrimEnd('\r').Split('\t')
            Assert.Equal(4, observed.Length)
            let expectedNames = if systemRoot == nil { "GALAXY_EXECUTION_TEST" }
                                else { "GALAXY_EXECUTION_TEST,PROCESSOR_ARCHITECTURE,SystemRoot" }
            // CoreFoundation adds __CF_USER_TEXT_ENCODING to every macOS process at startup; the spawn did not pass it.
            let names = string.Join(",", observed[0].Split(',').Where(name ->
                !(OperatingSystem.IsMacOS() && name == "__CF_USER_TEXT_ENCODING")))
            Assert.Equal(expectedNames, names, ignoreCase: OperatingSystem.IsWindows())
            Assert.Equal("explicit", observed[1])
            Assert.Equal(systemRoot ?? "", observed[2])
            Assert.Equal(processorArchitecture ?? "", observed[3])
            let canonicalCwd = await local.Files().RealPathAsync(launchCwd, deadline.Token)
            Assert.Equal(canonicalCwd, lines[1].TrimEnd('\r'), ignoreCase: OperatingSystem.IsWindows())
            Assert.Equal("stdin", lines[2].TrimEnd('\r'))
            Assert.Equal("one \"quoted\" argument", (await error).TrimEnd('\r', '\n'))
            Assert.Equal(17, await child.WaitForExitAsync(deadline.Token))
        } finally { await child.DisposeAsync() }
    }

    @Fact
    public async func ShutdownJoinsTerminalLaunchReservedBeforeClose() Task {
        using let deadline = CancellationTokenSource(TestLiveness.Watchdog)
        let canceled = TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously)
        let ready = TaskCompletionSource[IExecutionProcess](TaskCreationOptions.RunContinuationsAsynchronously)
        let expected = ExecutionTerminal(80, 24)
        let launchers = ExecutionLaunchers(terminal: async (request, token) -> {
            Assert.Same(expected, request.Terminal)
            using let cancellation = token.Register(() -> canceled.SetResult())
            return await ready.Task.WaitAsync(deadline.Token)
        })
        let router = ExecutionRouter(HostScopeFixture.CreateRegistry(), launchers)
        let local = router.Bind(ExecutionPlacement.Workspace)
        let launching = local.SpawnAsync(ExecutionSpawn([]string{Dotnet()}, AppContext.BaseDirectory, EmptyEnvironment(),
                                                        terminal: expected), deadline.Token)
        let close = router.CloseAsync()
        await canceled.Task.WaitAsync(deadline.Token)
        Assert.False(close.IsCompleted)
        let calls = List[string]()
        ready.SetResult(RecordingExecutionProcess(calls))
        let child = await launching.WaitAsync(deadline.Token)
        await close.WaitAsync(deadline.Token)
        await child.DisposeAsync()
        Assert.Equal("dispose", Assert.Single(calls))
    }

    @Theory
    @InlineData(false)
    @InlineData(true)
    public async func ShutdownCannotForgetAnUnconfirmedLaunch(cleaned bool) Task {
        let exit = TaskCompletionSource[int32](TaskCreationOptions.RunContinuationsAsynchronously)
        let failure = ContainmentCleanupUnconfirmedException(IOException("Launch failed."), TimeoutException(),
                                                              () -> exit.Task)
        let launchers = ExecutionLaunchers(terminal: (_, _) -> Task.FromException[IExecutionProcess](failure))
        let router = ExecutionRouter(HostScopeFixture.CreateRegistry(), launchers)
        let local = router.Bind(ExecutionPlacement.Workspace)
        let request = ExecutionSpawn([]string{Dotnet()}, AppContext.BaseDirectory, EmptyEnvironment(),
                                     terminal: ExecutionTerminal(80, 24))
        let raised = await Assert.ThrowsAsync[ContainmentCleanupUnconfirmedException](
            () -> local.SpawnAsync(request, CancellationToken.None))
        Assert.Same(failure, raised)
        let close = router.CloseAsync()
        Assert.False(close.IsCompleted)
        exit.SetResult(if cleaned { 0 } else { 1 })
        if cleaned { await close }
        else {
            let shutdownFailure = await Assert.ThrowsAsync[ContainmentCleanupUnconfirmedException](() -> close)
            Assert.Same(failure, shutdownFailure)
        }
    }

    @Theory
    @InlineData(false)
    @InlineData(true)
    public async func StalledExitObservationIsBoundedAndDisposalCanInterruptIt(expire bool) Task {
        using let watchdog = CancellationTokenSource(TestLiveness.Watchdog)
        let clock = ManualTimeProvider()
        let backend = StalledObservationBackend()
        let child = ContainedExecutionProcess(ProcessContainment(backend), clock)
        let waiting = child.WaitForExitAsync(CancellationToken.None)
        await backend.Entered.Task.WaitAsync(watchdog.Token)
        if expire {
            clock.Advance(TimeSpan.FromSeconds(5))
            let _ = await Assert.ThrowsAsync[TimeoutException](() -> waiting.WaitAsync(watchdog.Token))
            await child.DisposeAsync()
        } else {
            let closing = child.DisposeAsync().AsTask()
            let _ = await Assert.ThrowsAnyAsync[OperationCanceledException](() -> waiting.WaitAsync(watchdog.Token))
            Assert.True(waiting.IsCanceled)
            await closing.WaitAsync(watchdog.Token)
        }
        Assert.True(backend.Released)
    }

    @Fact
    public async func RuntimeShutdownKillsAnUnreleasedChildAndRejectsLateSpawns() Task {
        using let deadline = CancellationTokenSource(TimeSpan.FromSeconds(40))
        let process = ProcessScope(HostScopeFixture.CreateRegistry())
        using let engine = process.OpenEngine(LaunchConfiguration(), executionLaunchers: LocalLaunchers())
        let host = engine.Execution.Bind(ExecutionPlacement.Host)
        let request = ExecutionSpawn([]string{Dotnet(), Fixture(), "execution-hold"}, AppContext.BaseDirectory, EmptyEnvironment())
        let child = await host.SpawnAsync(request, deadline.Token)
        using let stdout = StreamReader(child.StandardOutput)
        let ready = await stdout.ReadLineAsync(deadline.Token)
        using let handle = Process.GetProcessById(int32.Parse(ready!!))
        Assert.False(handle.HasExited)
        let direct = engine.OpenDirectConnection()
        let reply = Assert.IsType[NativeResult](direct.Dispatch("runtime.shutdown", default(JsonElement), nil, deadline.Token))
        let _ = await reply.Response.WaitAsync(deadline.Token)
        Assert.True(handle.HasExited)
        let _ = await Assert.ThrowsAsync[InvalidOperationException](() -> host.SpawnAsync(request, deadline.Token))
    }

    @Fact
    public async func RuntimeShutdownCancelsLaunchBeforeDrainingAdmittedSessionRequest() Task {
        using let deadline = CancellationTokenSource(TestLiveness.Watchdog)
        let started = TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously)
        let pending = TaskCompletionSource[IExecutionProcess](TaskCreationOptions.RunContinuationsAsynchronously)
        let launchers = ExecutionLaunchers(terminal: (request, token) -> {
            started.SetResult()
            return pending.Task.WaitAsync(token)
        })
        let process = ProcessScope(HostScopeFixture.CreateRegistry())
        using let engine = process.OpenEngine(LaunchConfiguration(), executionLaunchers: launchers)
        using let session = engine.OpenSession(CancellationToken.None)
        var admission IDisposable
        lock engine.SessionGate { admission = session.TryLeaseRequest(false)!! }
        let request = ExecutionSpawn([]string{Dotnet()}, AppContext.BaseDirectory, EmptyEnvironment(),
                                     terminal: ExecutionTerminal(80, 24))
        let launch = engine.Execution.Bind(ExecutionPlacement.Workspace).SpawnAsync(request, CancellationToken.None)
        let settle = SettleCancelledLaunchAsync(launch, admission)
        try {
            await started.Task.WaitAsync(deadline.Token)
            let direct = engine.OpenDirectConnection()
            let shutdown = Assert.IsType[NativeResult](direct.Dispatch("runtime.shutdown", default(JsonElement), nil, deadline.Token))
            let _ = await shutdown.Response.WaitAsync(deadline.Token)
        } finally {
            await engine.Execution.CloseAsync()
            await settle
        }
    }

    @Fact
    public async func LocalFileOperationsAndChangeProbeRoundTrip() Task {
        using let dir = TestTempDirectory("execution-files")
        let router = ExecutionRouter(HostScopeFixture.CreateRegistry(), ExecutionLaunchers())
        let files = router.Bind(ExecutionPlacement.Workspace).Files()
        let token = CancellationToken.None
        let original = dir.ChildPath("original")
        let renamed = dir.ChildPath("renamed")
        Assert.Null(await files.StatAsync(original, token))
        Assert.Null(await files.ProbeChangeAsync(original, token))
        await WriteByteAsync(files, original, false, 42, token)
        let before = await files.ProbeChangeAsync(original, token)
        Assert.NotNull(before)
        Assert.Equal(before, await files.ProbeChangeAsync(original, token))
        let stat = (await files.StatAsync(original, token))!!
        Assert.Equal(WorkspaceEntryKind.File, stat.Kind)
        Assert.Equal(1L, stat.Length!!)
        await WriteByteAsync(files, original, true, 43, token)
        File.SetLastWriteTimeUtc(original, stat.LastWriteUtc.UtcDateTime)
        Assert.NotEqual(before, await files.ProbeChangeAsync(original, token))
        Assert.Equal(43, await ReadByteAsync(files, original, token))
        Assert.Equal("original", Assert.Single(await files.ListAsync(dir.Path, token)))
        await files.RenameAsync(original, renamed, false, token)
        Assert.Null(await files.StatAsync(original, token))
        Assert.Equal("renamed", Assert.Single(await files.ListAsync(dir.Path, token)))
        await files.DeleteAsync(renamed, token)
        Assert.Empty(await files.ListAsync(dir.Path, token))
    }

    @OsFact(TestOs.Unix, "Uses the native FIFO file type.")
    public async func WorkspaceFileOpensRejectFifosWithoutWaitingForAPeer() Task {
        using let dir = TestTempDirectory("execution-fifo")
        let fifo = dir.ChildPath("pipe")
        Assert.Equal(0, if OperatingSystem.IsMacOS() { ExecutionFifo.Darwin(fifo, 0x180) } else { ExecutionFifo.Linux(fifo, 0x180) })
        let files = ExecutionRouter(HostScopeFixture.CreateRegistry(), ExecutionLaunchers()).Bind(ExecutionPlacement.Workspace).Files()
        let check = Task.Run(async () -> {
            let read = await Assert.ThrowsAsync[IOException](() -> files.OpenReadAsync(fifo, CancellationToken.None).AsTask())
            let write = await Assert.ThrowsAsync[IOException](() -> files.OpenWriteAsync(fifo, true, CancellationToken.None).AsTask())
            Assert.Contains("not a regular file", read.Message, StringComparison.Ordinal)
            Assert.Contains("not a regular file", write.Message, StringComparison.Ordinal)
        })
        await check.WaitAsync(TestLiveness.Watchdog)
    }

    @Fact
    public async func WorkspacePathsRejectNulInOpenAndBothRenameOperands() Task {
        using let dir = TestTempDirectory("execution-nul")
        let files = ExecutionRouter(HostScopeFixture.CreateRegistry(), ExecutionLaunchers()).Bind(ExecutionPlacement.Workspace).Files()
        let token = CancellationToken.None
        let source = dir.ChildPath("source")
        let destination = dir.ChildPath("destination")
        File.WriteAllText(source, "unchanged")
        let _ = await Assert.ThrowsAsync[ArgumentException](() -> files.OpenWriteAsync(source + "\0suffix", true, token).AsTask())
        let _ = await Assert.ThrowsAsync[ArgumentException](() -> files.RenameAsync(source + "\0suffix", destination, false, token).AsTask())
        let _ = await Assert.ThrowsAsync[ArgumentException](() -> files.RenameAsync(source, destination + "\0suffix", false, token).AsTask())
        Assert.Equal("unchanged", File.ReadAllText(source))
        Assert.False(File.Exists(destination))
    }

    @OsFact(TestOs.Unix, "Creating symbolic links on Windows can require developer mode or elevated privileges.")
    public async func WorkspaceOverwriteCreatesMissingLinkReferent() Task {
        using let dir = TestTempDirectory("execution-dangling")
        let files = ExecutionRouter(HostScopeFixture.CreateRegistry(), ExecutionLaunchers()).Bind(ExecutionPlacement.Workspace).Files()
        let link = dir.ChildPath("link")
        let referent = dir.ChildPath("referent")
        let _ = File.CreateSymbolicLink(link, "referent")
        await WriteByteAsync(files, link, true, 42, CancellationToken.None)
        Assert.Equal(42, await ReadByteAsync(files, referent, CancellationToken.None))
        Assert.Equal("referent", await files.ReadLinkAsync(link, CancellationToken.None))
    }

    @OsFact(TestOs.Unix, "Exercises the atomic Unix no-replace modes.")
    public async func WorkspaceRenameDoesNotReplaceAnExistingFileOrDirectory() Task {
        using let dir = TestTempDirectory("execution-rename")
        let files = ExecutionRouter(HostScopeFixture.CreateRegistry(), ExecutionLaunchers()).Bind(ExecutionPlacement.Workspace).Files()
        let token = CancellationToken.None
        let from = dir.ChildPath("from")
        let to = dir.ChildPath("to")
        File.WriteAllText(from, "source")
        File.WriteAllText(to, "destination")
        let _ = await Assert.ThrowsAsync[IOException](() -> files.RenameAsync(from, to, false, token).AsTask())
        Assert.Equal("source", File.ReadAllText(from))
        Assert.Equal("destination", File.ReadAllText(to))
        let fromDir = Directory.CreateDirectory(dir.ChildPath("source")).FullName
        let toDir = Directory.CreateDirectory(dir.ChildPath("destination")).FullName
        File.WriteAllText(Path.Combine(fromDir, "child"), "source")
        let _ = await Assert.ThrowsAsync[IOException](() -> files.RenameAsync(fromDir, toDir, true, token).AsTask())
        Assert.Empty(Directory.GetFileSystemEntries(toDir))
        Directory.Delete(toDir)
        await files.RenameAsync(fromDir, toDir, false, token)
        Assert.Equal("source", File.ReadAllText(Path.Combine(toDir, "child")))
    }

    @OsFact(TestOs.Unix, "Creating symbolic links on Windows can require developer mode or elevated privileges.")
    public async func LinkReadsResolveRelativeTargetsAndPhysicalParents() Task {
        using let dir = TestTempDirectory("execution-links")
        let files = ExecutionRouter(HostScopeFixture.CreateRegistry(), ExecutionLaunchers()).Bind(ExecutionPlacement.Workspace).Files()
        let _ = Directory.CreateDirectory(dir.ChildPath("real/child"))
        File.WriteAllText(dir.ChildPath("real/file"), "contents")
        let _ = Directory.CreateSymbolicLink(dir.ChildPath("alias"), "real/child")
        let _ = File.CreateSymbolicLink(dir.ChildPath("link"), "alias/../file")
        let token = CancellationToken.None
        Assert.Equal(WorkspaceEntryKind.Link, (await files.StatAsync(dir.ChildPath("link"), token))!!.Kind)
        Assert.Equal("alias/../file", await files.ReadLinkAsync(dir.ChildPath("link"), token))
        Assert.Equal(WorkspaceEntryKind.Link, (await files.StatAsync(dir.ChildPath("alias"), token))!!.Kind)
        Assert.Equal(WorkspaceEntryKind.Directory, (await files.StatAsync(dir.ChildPath("alias/."), token))!!.Kind)
        Assert.Null(await files.ReadLinkAsync(dir.ChildPath("alias/."), token))
        let _ = await Assert.ThrowsAsync[DirectoryNotFoundException](
            () -> files.OpenReadAsync(dir.ChildPath("real/file/."), token).AsTask())
        let root = await files.RealPathAsync(dir.Path, token)
        Assert.Equal(Path.Combine(root, "real", "file"), await files.RealPathAsync(dir.ChildPath("link"), token))
        let viaParent = dir.ChildPath("alias/../file")
        File.WriteAllText(dir.ChildPath("file"), "shadow")
        Assert.Equal(int32('c'), await ReadByteAsync(files, viaParent, token))
        await WriteByteAsync(files, viaParent, true, 42, token)
        Assert.Equal(42, await ReadByteAsync(files, dir.ChildPath("real/file"), token))
        await files.DeleteAsync(viaParent, token)
        Assert.Equal("shadow", File.ReadAllText(dir.ChildPath("file")))
        Assert.Null(await files.StatAsync(dir.ChildPath("real/file"), token))
    }

    internal sealed class StalledObservationBackend : ContainmentBackend {
        internal let Entered TaskCompletionSource = TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously)
        private let stall TaskCompletionSource[ContainmentSnapshot] =
            TaskCompletionSource[ContainmentSnapshot](TaskCreationOptions.RunContinuationsAsynchronously)
        internal var Released bool = false
        public prop RootPid int32 -> 1
        public prop StandardInput Stream -> Stream.Null
        public prop StandardOutput Stream -> Stream.Null
        public prop StandardError Stream -> Stream.Null
        public prop Limitation string? -> nil

        public func SnapshotAsync(token CancellationToken) Task[ContainmentSnapshot] {
            if Entered.TrySetResult() { return stall.Task.WaitAsync(token) }
            return Task.FromResult(ContainmentSnapshot(0, Array.Empty[int32](), false))
        }

        public func SignalAsync(hard bool, token CancellationToken) Task -> Task.CompletedTask
        public func ReleaseAsync() Task {
            Released = true
            return Task.CompletedTask
        }
    }

    internal shared class ExecutionFifo {
        @DllImport("libc", EntryPoint: "mkfifo", CharSet: CharSet.Ansi, SetLastError: true)
        internal func Linux(path string, mode uint32) int32;
        @DllImport("/usr/lib/libSystem.B.dylib", EntryPoint: "mkfifo", CharSet: CharSet.Ansi, SetLastError: true)
        internal func Darwin(path string, mode uint16) int32;
    }

    @Fact
    public async func ExplicitPlacementRoutesWorkspaceAndHostOperationsSeparately() Task {
        let fake = RecordingExecutionTarget()
        let registry = SeamRegistry()
        let hooks = ExecutionSessionHooks()
        registry.SessionConstruction.Register(hooks)
        registry.SessionControl.Register(hooks)
        registry.NativeSessionExecution.Register(hooks)
        registry.MethodInvocation.Register(hooks)
        registry.LifecycleProvider.Register(hooks)
        registry.ExecutionTargets.Register(RuntimeCore.CreateLocalExecutionTarget())
        registry.ExecutionTargets.Register(fake)
        registry.Build()
        let router = ExecutionRouter(registry, ExecutionLaunchers())
        let descriptor = ExecutionTargetDescriptor("container", "test-engine", "test-container", workdir: "/work")
        let argv = ExecutionSpawn([]string{"/test/command", "literal"}, "/work", EmptyEnvironment())
        let token = CancellationToken.None
        let table = [](string, ExecutionPlacement){
            ("view", ExecutionPlacement.Workspace), ("edit", ExecutionPlacement.Workspace),
            ("shell", ExecutionPlacement.Workspace), ("grep", ExecutionPlacement.Workspace),
            ("git", ExecutionPlacement.Workspace), ("attachment", ExecutionPlacement.Workspace),
            ("language server", ExecutionPlacement.Workspace), ("verifier", ExecutionPlacement.Workspace),
            ("rewind", ExecutionPlacement.Workspace), ("spill", ExecutionPlacement.Workspace),
            ("workspace process", ExecutionPlacement.Workspace), ("apiKeyCommand", ExecutionPlacement.Host),
            ("plan", ExecutionPlacement.Host), ("managed hook", ExecutionPlacement.Host),
            ("session MCP", ExecutionPlacement.Host)
        }
        for (name, placement) in table {
            let chosen = router.Bind(placement, descriptor)
            if placement == ExecutionPlacement.Workspace {
                Assert.Same(descriptor, chosen.Descriptor)
                Assert.Same(fake, chosen.Files())
            } else {
                Assert.Same(ExecutionTargetDescriptor.Local, chosen.Descriptor)
                let _ = Assert.IsType[LocalWorkspaceFiles](chosen.Files())
            }
            switch name {
                case "view": { using let input = await chosen.Files().OpenReadAsync("/work/virtual", token) }
                case "edit": { using let output = await chosen.Files().OpenWriteAsync("/work/virtual", false, token) }
                case "shell": {
                    let child = await chosen.SpawnAsync(argv, token)
                    await child.DisposeAsync()
                }
                case "grep": { let _ = await chosen.Files().ListAsync("/work", token) }
            }
        }
        let selected = router.Bind(ExecutionPlacement.Workspace, descriptor).Files()
        Assert.Equal("relative", await selected.ReadLinkAsync("/work/virtual", token))
        Assert.Equal("/work/canonical", await selected.RealPathAsync("/work/virtual", token))
        let _ = await selected.StatAsync("/work/virtual", token)
        await selected.RenameAsync("/work/virtual", "/work/new", true, token)
        let _ = await selected.ProbeChangeAsync("/work/new", token)
        await selected.DeleteAsync("/work/new", token)
        Assert.Equal([]string{"read:/work/virtual", "write:/work/virtual:False", "spawn", "dispose", "list:/work",
            "readlink:/work/virtual", "realpath:/work/virtual", "stat:/work/virtual", "rename:/work/virtual:/work/new:True",
            "probe:/work/new", "delete:/work/new"}, fake.Calls.ToArray())
        Assert.Same(argv, Assert.Single(fake.Requests))
        Assert.All(fake.Descriptors, chosen -> Assert.Same(descriptor, chosen))
        let unknown = Assert.Throws[StructuredRequestException](() -> {
            let _ = router.Bind(ExecutionPlacement.Workspace, ExecutionTargetDescriptor("unregistered"))
        })
        Assert.Equal(-32602, unknown.Error.Code)
        await router.CloseAsync()
    }

    shared {
        private async func SettleCancelledLaunchAsync(launch Task[IExecutionProcess], admission IDisposable) Task {
            using let lease = admission
            let _ = await Assert.ThrowsAnyAsync[OperationCanceledException](async () -> {
                let _ = await launch
            })
        }

        private async func WriteByteAsync(files IWorkspaceFiles, path string, overwrite bool, value uint8,
                                         token CancellationToken) Task {
            using let output = await files.OpenWriteAsync(path, overwrite, token)
            output.WriteByte(value)
        }

        private async func ReadByteAsync(files IWorkspaceFiles, path string, token CancellationToken) Task[int32] {
            using let input = await files.OpenReadAsync(path, token)
            return input.ReadByte()
        }

        private func Fixture() string -> Path.Combine(AppContext.BaseDirectory, "ContainmentFixture.dll")
        private func EmptyEnvironment() []KeyValuePair[string, string] -> Array.Empty[KeyValuePair[string, string]]()
        internal func LocalLaunchers() ExecutionLaunchers ->
            ExecutionLaunchers(ContainmentLaunch(Dotnet(), []string{Path.Combine(AppContext.BaseDirectory, "galaxy-runtime.dll")}),
                               unixPipeDirectory: Path.GetFullPath(Path.GetTempPath()))

        internal func Dotnet() string {
            let path = RepoPaths.ResolveDotnetPath()
            if Path.IsPathFullyQualified(path) { return path }
            let name = if OperatingSystem.IsWindows() { "dotnet.exe" } else { "dotnet" }
            for entry in (Environment.GetEnvironmentVariable("PATH") ?? "").Split(Path.PathSeparator, StringSplitOptions.RemoveEmptyEntries) {
                let candidate = Path.GetFullPath(Path.Combine(entry, name))
                if File.Exists(candidate) { return candidate }
            }
            throw FileNotFoundException("Could not resolve the absolute dotnet fixture host.")
        }
    }
}

internal sealed class ExecutionSessionHooks : ISessionConstruction, ISessionControl, INativeSessionExecution, IMethodInvocation, ILifecycleProvider {
    public prop FeatureId string -> "execution-tests"
}

internal sealed class RecordingExecutionTarget(backing IWorkspaceFiles? = nil,
    stat Func[string, CancellationToken, ValueTask[WorkspaceStat?]]? = nil,
    read Func[string, Stream]? = nil,
    openRead Func[string, CancellationToken, ValueTask[Stream]]? = nil,
    openWrite Func[string, bool, CancellationToken, ValueTask[Stream]]? = nil,
    resolve Func[string, string]? = nil,
    readNoFollow Func[string, Stream?]? = nil,
    spawn Func[ExecutionSpawn, IExecutionProcess]? = nil,
    spawnAsync Func[ExecutionSpawn, CancellationToken, Task[IExecutionProcess]]? = nil,
    kind string = "container") : IExecutionTarget, IWorkspaceFiles, IWorkspaceNoFollowReads {
    internal let Calls List[string] = List[string]()
    internal let Descriptors List[ExecutionTargetDescriptor] = List[ExecutionTargetDescriptor]()
    internal let Requests List[ExecutionSpawn] = List[ExecutionSpawn]()
    public prop Kind string -> kind
    public prop FeatureId string -> "recording-execution"

    public func Files(descriptor ExecutionTargetDescriptor) IWorkspaceFiles {
        Descriptors.Add(descriptor)
        return this
    }
    public func SpawnAsync(descriptor ExecutionTargetDescriptor, request ExecutionSpawn,
                           launchers ExecutionLaunchers, token CancellationToken) Task[IExecutionProcess] {
        Descriptors.Add(descriptor)
        Requests.Add(request)
        Calls.Add("spawn")
        if let launch = spawnAsync { return launch(request, token) }
        return Task.FromResult[IExecutionProcess](spawn?.Invoke(request) ?? RecordingExecutionProcess(Calls))
    }
    public func StatAsync(path string, token CancellationToken) ValueTask[WorkspaceStat?] {
        Calls.Add("stat:$path")
        if let inspect = stat { return inspect(path, token) }
        if let files = backing { return files.StatAsync(path, token) }
        return ValueTask.FromResult[WorkspaceStat?](nil)
    }
    public func OpenReadAsync(path string, token CancellationToken) ValueTask[Stream] {
        Calls.Add("read:$path")
        if let handler = openRead { return handler(path, token) }
        return ValueTask.FromResult[Stream](read?.Invoke(path) ?? Stream.Null)
    }
    public func OpenRegularReadNoFollowAsync(path string, token CancellationToken) ValueTask[Stream?] {
        Calls.Add("read-no-follow:$path")
        return ValueTask.FromResult[Stream?](readNoFollow?.Invoke(path))
    }
    public func OpenWriteAsync(path string, overwrite bool, token CancellationToken) ValueTask[Stream] {
        Calls.Add("write:$path:$overwrite")
        if let handler = openWrite { return handler(path, overwrite, token) }
        return ValueTask.FromResult[Stream](Stream.Null)
    }
    public func ListAsync(path string, token CancellationToken) ValueTask[IReadOnlyList[string]] {
        Calls.Add("list:$path")
        if let files = backing { return files.ListAsync(path, token) }
        return ValueTask.FromResult[IReadOnlyList[string]](Array.Empty[string]())
    }
    public func RenameAsync(source string, destination string, overwrite bool, token CancellationToken) ValueTask {
        Calls.Add("rename:$source:$destination:$overwrite")
        return ValueTask.CompletedTask
    }
    public func DeleteAsync(path string, token CancellationToken) ValueTask {
        Calls.Add("delete:$path")
        return ValueTask.CompletedTask
    }
    public func ReadLinkAsync(path string, token CancellationToken) ValueTask[string?] {
        Calls.Add("readlink:$path")
        return ValueTask.FromResult[string?]("relative")
    }
    public func RealPathAsync(path string, token CancellationToken) ValueTask[string] {
        Calls.Add("realpath:$path")
        if let handler = resolve { return ValueTask.FromResult(handler(path)) }
        return ValueTask.FromResult("/work/canonical")
    }
    public func ProbeChangeAsync(path string, token CancellationToken) ValueTask[string?] {
        Calls.Add("probe:$path")
        return ValueTask.FromResult[string?]("changed")
    }
}

internal sealed class RecordingExecutionProcess(calls List[string]) : IExecutionProcess {
    public prop StandardInput Stream -> Stream.Null
    public prop StandardOutput Stream -> Stream.Null
    public prop StandardError Stream -> Stream.Null
    public func WaitForExitAsync(token CancellationToken) Task[int32] -> Task.FromResult(0)
    public func KillTreeAsync() Task {
        calls.Add("kill")
        return Task.CompletedTask
    }
    public func DisposeAsync() ValueTask {
        calls.Add("dispose")
        return ValueTask.CompletedTask
    }
}
