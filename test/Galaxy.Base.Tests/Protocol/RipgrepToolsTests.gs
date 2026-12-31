package Galaxy.Base.Tests.Protocol

import Galaxy.Base.Configuration
import Galaxy.Base.Strings
import Galaxy.Base.Time
import Galaxy.Base.Tools
import Galaxy.Runtime.Core
import Galaxy.Testing.Common
import System
import System.Collections.Generic
import System.Collections.Immutable
import System.IO
import System.Linq
import System.Text
import System.Text.Json
import System.Threading
import System.Threading.Tasks
import Xunit

public class RipgrepToolsTests {
    @Fact
    public async func LiveBuiltinSearchWithoutPermissionResponderDoesNotLaunch() Task {
        using let watchdog = CancellationTokenSource(TestWatchdog.Timeout)
        let target = RecordingExecutionTarget()
        let process = ProcessScope(HostScopeFixture.CreateRegistry(executionTarget: target))
        await using let engine = process.OpenEngine(LaunchConfiguration())
        using let session = engine.OpenSession(watchdog.Token, cwd: AppContext.BaseDirectory, suppressStart: true)
        let route = session.Route!!
        using let writer = route.Events.AdmitRun()!!
        let surface = SessionToolSurface(ImmutableArray.Create(SessionTool("grep", SessionToolSource.Builtin, JsonElement.Parse("{}"))),
            ImmutableArray[string].Empty)
        let result = await ExternalToolDispatch.InvokeTurnToolAsync(route, surface,
            TurnToolCall("search-call", "grep", "{\"pattern\":\"needle\"}", false, nil, nil), writer, nil, watchdog.Token)
        Assert.Equal(TurnToolResult.Denied, result.ResultType)
        Assert.Empty(target.Requests)
    }

    @Fact
    public async func ExactEmptyResultsAndMissingPathWarning() Task {
        let token = CancellationToken.None
        let requests = List[SearchReadRequest]()
        let failed = Fixture((_, _) -> Task.FromResult[IExecutionProcess](ShellTestProcess(1)),
            authorize: (request, _) -> {
                requests.Add(request)
                return Task.FromResult[TurnToolEffect?](nil)
            })
        let grep = await Call(failed, "grep", "{\"pattern\":\"needle\",\"paths\":[\"missing\",\"present\"]}", token)
        let warning = "\n\n(Warning: Some search paths were skipped because they do not exist: missing)"
        Assert.Equal("No matches found." + warning, grep.Text)
        Assert.Equal(InterfaceStrings.Format("S08-056") +
            InterfaceStrings.Format("S08-061", []StringSlot{StringSlot("joined paths", "missing")}), grep.Text)
        Assert.Equal("Search in path: " + Path.GetFullPath("missing", AppContext.BaseDirectory), requests[0].Intention)
        requests.Clear()
        let noRoots = await Call(failed, "grep", "{\"pattern\":\"needle\",\"paths\":\"missing\"}", token)
        Assert.Equal("missing", Path.GetFileName(Assert.Single(requests).Path))
        Assert.Equal(TurnToolResult.Failure, noRoots.ResultType)
        Assert.Equal("No search paths exist." + warning, noRoots.Text)
        let glob = await Call(failed, "glob", "{\"pattern\":\"*.gs\"}", token)
        Assert.Equal("No files matched the pattern.", glob.Text)
        Assert.Equal(InterfaceStrings.Format("S08-057"), glob.Text)
        let succeeded = Fixture((_, _) -> Task.FromResult[IExecutionProcess](ShellTestProcess(0)))
        let emptyGrep = await Call(succeeded, "rg", "{\"pattern\":\"needle\"}", token)
        Assert.Equal("Pattern matched but no output generated.", emptyGrep.Text)
        Assert.Equal(InterfaceStrings.Format("S08-058"), emptyGrep.Text)
        let emptyGlob = await Call(succeeded, "glob", "{\"pattern\":\"*.gs\"}", token)
        Assert.Equal("Pattern matched but no files found.", emptyGlob.Text)
        Assert.Equal(InterfaceStrings.Format("S08-059"), emptyGlob.Text)
    }

    @Theory
    @InlineData("missing")
    @InlineData("pipe")
    public async func DenialDoesNotRevealAnEarlierPathsStatus(path string) Task {
        let requests = List[string]()
        let tools = Fixture((_, _) -> throw InvalidOperationException("Search must not spawn."),
            authorize: (request, _) -> {
                let name = Path.GetFileName(request.Path)
                requests.Add(name)
                return Task.FromResult[TurnToolEffect?](if name == "denied" { RipgrepTools.Denied() } else { nil })
            })
        let result = await Call(tools, "grep", "{\"pattern\":\"x\",\"paths\":[\"$path\",\"denied\"]}", CancellationToken.None)
        Assert.Equal([]string{path, "denied"}, requests)
        Assert.Equal(RipgrepTools.Denied().Text, result.Text)
        Assert.Equal(TurnToolResult.Denied, result.ResultType)
    }

    @Fact
    public async func GrepPreservesPathSpellingAndBuildsArgumentsAfterPerPathReadDecisions() Task {
        let argv = List[string]()
        let requests = List[SearchReadRequest]()
        let tools = Fixture((request, _) -> {
            Assert.Equal(2, requests.Count)
            argv.AddRange(request.Argv)
            return Task.FromResult[IExecutionProcess](SearchProcess(2, "./file:1:needle\n",
                "first\nsecond\nthird\nfourth\n"))
        }, authorize: (request, _) -> {
            requests.Add(request)
            return Task.FromResult[TurnToolEffect?](nil)
        })
        let result = await Call(tools, "rg",
            "{\"pattern\":\"--needle\",\"paths\":[\"./file\",\"../sibling\"],\"output_mode\":\"content\",\"type\":\"tsx\"," +
                "\"glob\":\"*.{ts,tsx}\",\"A\":5,\"-B\":4,\"-C\":2,\"n\":true,\"i\":true,\"head_limit\":3}",
            CancellationToken.None)
        Assert.Equal(TurnToolResult.Success, result.ResultType)
        Assert.Equal("./file:1:needle\n\n(Warning: Partial search results after ripgrep errors:\nfirst\nsecond\nthird\n... and 1 more)", result.Text)
        Assert.Equal([]string{"--no-config", "--color", "never", "--no-heading", "-C", "2", "-n", "-i", "--crlf",
            "--type", "ts", "--glob", "*.{ts,tsx}", "--max-count", "3", "--hidden", "--glob", "!**/.git",
            "--with-filename", "--", "--needle", "./file", "../sibling"}, argv.Skip(1).ToArray())
        Assert.All(requests, request -> {
            Assert.Equal("read", request.Kind)
            Assert.Equal("search-call", request.ToolCallId)
        })
        Assert.Equal("Search in file: " + Path.GetFullPath("file", AppContext.BaseDirectory), requests[0].Intention)
        Assert.Equal("Search in directory: " + Path.GetFullPath("../sibling", AppContext.BaseDirectory), requests[1].Intention)
    }

    @Theory
    @InlineData("{\"pattern\":\"x\\\\r\"}", false)
    @InlineData("{\"pattern\":\"x\\\\x{000D}\"}", false)
    @InlineData("{\"pattern\":\"x\\\\\\\\r\"}", true)
    @InlineData("{\"pattern\":\"x\\ry\"}", false)
    @InlineData("{\"pattern\":\"x\",\"multiline\":true}", false)
    public async func CrLfSwitchHonorsRegexAndMultiline(input string, expected bool) Task {
        let tools = Fixture((request, _) -> {
            Assert.Equal(expected, request.Argv.Contains("--crlf"))
            return Task.FromResult[IExecutionProcess](ShellTestProcess(1))
        })
        Assert.Equal(TurnToolResult.Success, (await Call(tools, "grep", input, CancellationToken.None)).ResultType)
    }

    @Fact
    public async func GlobDoesNotRunIfAnyRootIsDeniedAndRefusesNullPaths() Task {
        let approved = List[string]()
        let tools = Fixture((_, _) -> throw InvalidOperationException("Search must not spawn."), authorize: (request, _) -> {
            approved.Add(request.Intention)
            return Task.FromResult[TurnToolEffect?](if approved.Count == 2 { RipgrepTools.Denied() } else { nil })
        })
        let result = await Call(tools, "glob", "{\"pattern\":\"src\\\\*.gs\",\"paths\":[\"one\",\"../two\"]}",
            CancellationToken.None)
        Assert.Equal(TurnToolResult.Denied, result.ResultType)
        Assert.Equal([]string{
            "Search for files matching pattern in: " + Path.GetFullPath("one", AppContext.BaseDirectory),
            "Search for files matching pattern in: " + Path.GetFullPath("../two", AppContext.BaseDirectory)}, approved.ToArray())
        Assert.Equal(TurnToolResult.Failure,
            (await Call(tools, "glob", "{\"pattern\":\"*\",\"paths\":null}", CancellationToken.None)).ResultType)
    }

    @OsFact(TestOs.Windows, "Windows UNC path rules.")
    public async func UncPathFailsBeforeLookupOrPermission() Task {
        let tools = RipgrepTools(_ -> throw InvalidOperationException("Unexpected file lookup."),
            (_, _) -> throw InvalidOperationException("Unexpected process."), () -> nil, TimeProvider.System,
            (_, _) -> throw InvalidOperationException("Unexpected permission request."), AppContext.BaseDirectory, Empty())
        let result = await Call(tools, "grep", "{\"pattern\":\"needle\",\"paths\":\"\\\\\\\\host\\\\share\"}", CancellationToken.None)
        Assert.Equal(TurnToolResult.Failure, result.ResultType)
        Assert.Contains("UNC", result.Text, StringComparison.Ordinal)
    }

    @Fact
    public async func TwentySecondSearchDeadlineKillsAndDisposesTheProcess() Task {
        using let watchdog = CancellationTokenSource(TestWatchdog.Timeout)
        let clock = ManualTimeProvider()
        let process = SearchProcess(nil)
        let tools = Fixture((_, _) -> Task.FromResult[IExecutionProcess](process), clock)
        let running = Call(tools, "grep", "{\"pattern\":\"needle\"}", watchdog.Token)
        await process.Waiting.Task.WaitAsync(watchdog.Token)
        clock.Advance(TimeSpan.FromMilliseconds(19999))
        Assert.False(running.IsCompleted)
        Assert.Empty(process.Cleanup)
        clock.Advance(TimeSpan.FromMilliseconds(1))
        let result = await running.WaitAsync(watchdog.Token)
        Assert.Equal(TurnToolResult.Timeout, result.ResultType)
        Assert.Equal([]string{"kill", "dispose"}, process.Cleanup.ToArray())
    }

    @Theory
    @InlineData(false)
    @InlineData(true)
    public async func OutputLimitKillsAndDisposesTheProcess(stderr bool) Task {
        using let watchdog = CancellationTokenSource(TestWatchdog.Timeout)
        let excess = String('x', RipgrepTools.OutputLimit + 1)
        let process = if stderr { SearchProcess(nil, error: excess) } else { SearchProcess(nil, output: excess) }
        let tools = Fixture((_, _) -> Task.FromResult[IExecutionProcess](process))
        let result = await Call(tools, "grep", "{\"pattern\":\"\"}", watchdog.Token).WaitAsync(watchdog.Token)
        Assert.Equal(TurnToolResult.Failure, result.ResultType)
        Assert.Contains("exceeded its output limit", result.Text)
        Assert.Equal([]string{"kill", "dispose"}, process.Cleanup.ToArray())
    }

    @Fact
    public async func LiveSearchRefusesPathsOnAnotherTarget() Task {
        using let watchdog = CancellationTokenSource(TestWatchdog.Timeout)
        let target = RecordingExecutionTarget()
        let process = ProcessScope(HostScopeFixture.CreateRegistry(executionTarget: target))
        await using let engine = process.OpenEngine(LaunchConfiguration())
        using let session = engine.OpenSession(watchdog.Token, cwd: AppContext.BaseDirectory, suppressStart: true)
        let route = session.Route!!
        route.Permissions.SearchReadAuthorizer = (_ SearchReadRequest, _ CancellationToken) -> Task.FromResult[TurnToolEffect?](nil)
        route.WorkingDirectory.Workspace.SetOrThrow(OtherTargetWorkspace())
        using let writer = route.Events.AdmitRun()!!
        let surface = SessionToolSurface(ImmutableArray.Create(SessionTool("grep", SessionToolSource.Builtin, JsonElement.Parse("{}"))),
            ImmutableArray[string].Empty)
        let result = await ExternalToolDispatch.InvokeTurnToolAsync(route, surface,
            TurnToolCall("search-call", "grep", "{\"pattern\":\"x\",\"paths\":\"other-target\"}", false, nil, nil),
            writer, nil, watchdog.Token)
        Assert.Equal(TurnToolResult.Failure, result.ResultType)
        Assert.Equal(RipgrepTools.DifferentTarget, result.Text)
        Assert.Empty(target.Requests)
    }

    private sealed class OtherTargetWorkspace : IResolvedSessionWorkspace {
        public func TargetForPath(path string) ExecutionTargetDescriptor ->
            if Path.GetFileName(path) == "other-target" { ExecutionTargetDescriptor("container", "docker", "fixture", workdir: "/work") }
            else { ExecutionTargetDescriptor.Local }
    }

    @Fact
    public func ExplicitBundleNeverFallsBackButAnImplicitBundleDoes() {
        using let bundle = TestTempDirectory("rg-bundle", AppContext.BaseDirectory)
        using let fallback = TestTempDirectory("rg-path", AppContext.BaseDirectory)
        let name = BundledSearchBinaries.RipgrepName
        let fallbackBinary = fallback.ChildPath(name)
        Executable(fallbackBinary)
        Assert.Null(RipgrepTools.ResolveExecutable(bundle.Path, true, fallback.Path))
        Assert.Equal(fallbackBinary, RipgrepTools.ResolveExecutable(bundle.Path, false, fallback.Path))
        let bundledBinary = bundle.ChildPath(name)
        Executable(bundledBinary)
        Assert.Equal(bundledBinary, RipgrepTools.ResolveExecutable(bundle.Path, false, fallback.Path))
    }

    private func Executable(path string) {
        File.WriteAllText(path, "")
        if !OperatingSystem.IsWindows() { File.SetUnixFileMode(path, UnixFileMode.UserRead | UnixFileMode.UserExecute) }
    }

    @SkippableFact
    public async func InstalledRipgrepUsesDotPathsPerFileLimitAndExcludesGit() Task {
        let path = Environment.GetEnvironmentVariable("PATH")
        let binary = RipgrepTools.ResolveExecutable(nil, false, path)
        Skip.If(binary == nil, "ripgrep is not on PATH.")
        using let watchdog = CancellationTokenSource(TestWatchdog.Timeout)
        using let directory = TestTempDirectory("ripgrep", AppContext.BaseDirectory)
        let _ = Directory.CreateDirectory(directory.ChildPath(".git"))
        File.WriteAllText(directory.ChildPath(".git/hidden.txt"), "needle")
        File.WriteAllText(directory.ChildPath("one.txt"), "needle\r\nneedle\r\n")
        File.WriteAllText(directory.ChildPath(".two.txt"), "needle\r\nneedle\r\n")
        let router = ExecutionRouter(HostScopeFixture.CreateRegistry(), ExecutionTests.LocalLaunchers())
        try {
            let target = router.Bind(ExecutionPlacement.Workspace)
            let tools = RipgrepTools(_ -> target.Files(), target.SpawnAsync, () -> binary, TimeProvider.System,
                (_, _) -> Task.FromResult[TurnToolEffect?](nil), directory.Path, ShellResolver.ProbeEnvironment(EnvironmentKnobRegistry.Process))
            let grep = await Call(tools, "grep", "{\"pattern\":\"needle$$\",\"output_mode\":\"content\",\"head_limit\":1,\"-n\":true}",
                watchdog.Token, directory.Path)
            Assert.Equal(TurnToolResult.Success, grep.ResultType)
            Assert.Equal([]string{"./.two.txt:1:needle", "./one.txt:1:needle"},
                grep.Text.Split('\n').Select(line -> line.TrimEnd('\r')).Order(StringComparer.Ordinal).ToArray())
            let found = await Call(tools, "glob", "{\"pattern\":\"**\\\\*.txt\"}", watchdog.Token, directory.Path)
            Assert.Equal(TurnToolResult.Success, found.ResultType)
            Assert.Equal([]string{"./.two.txt", "./one.txt"},
                found.Text.Split('\n').Select(line -> line.TrimEnd('\r')).Order(StringComparer.Ordinal).ToArray())
            let gitOnly = await Call(tools, "glob", "{\"pattern\":\"**/*.txt\",\"paths\":\".git\"}", watchdog.Token, directory.Path)
            Assert.Equal(InterfaceStrings.Format("S08-057"), gitOnly.Text)
        } finally { await router.CloseAsync().WaitAsync(watchdog.Token) }
    }

    private func Empty() []KeyValuePair[string, string] -> Array.Empty[KeyValuePair[string, string]]()

    private func Fixture(spawn Func[ExecutionSpawn, CancellationToken, Task[IExecutionProcess]], clock TimeProvider? = nil,
        authorize Func[SearchReadRequest, CancellationToken, Task[TurnToolEffect?]]? = nil) RipgrepTools {
        let files = RecordingExecutionTarget(resolve: (path string) -> Path.GetFullPath(path),
            stat: (path string, _ CancellationToken) -> ValueTask.FromResult[WorkspaceStat?](switch Path.GetFileName(path) {
                case "missing": nil
                case "pipe": WorkspaceStat(WorkspaceEntryKind.Pipe, nil, DateTimeOffset.UnixEpoch)
                case "file": WorkspaceStat(WorkspaceEntryKind.File, 0, DateTimeOffset.UnixEpoch)
                default: WorkspaceStat(WorkspaceEntryKind.Directory, nil, DateTimeOffset.UnixEpoch)
            }))
        let gate Func[SearchReadRequest, CancellationToken, Task[TurnToolEffect?]] =
            authorize ?? ((_ SearchReadRequest, _ CancellationToken) -> Task.FromResult[TurnToolEffect?](nil))
        return RipgrepTools((_ string) -> files, spawn, () -> Path.Combine(AppContext.BaseDirectory, "rg"),
            clock ?? TimeProvider.System, gate,
            AppContext.BaseDirectory, Empty())
    }

    private func Call(tools RipgrepTools, name string, input string, token CancellationToken, cwd string? = nil) Task[TurnToolEffect] ->
        tools.InvokeAsync(TurnToolCall("search-call", name, input, false, nil, nil), cwd ?? AppContext.BaseDirectory, token)

    private sealed class SearchProcess(code int32?, output string = "", error string = "") : IExecutionProcess {
        internal let Waiting TaskCompletionSource = TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously)
        internal let Cleanup List[string] = List[string]()
        private let pending TaskCompletionSource[int32] = TaskCompletionSource[int32](TaskCreationOptions.RunContinuationsAsynchronously)
        private let stdout Stream = MemoryStream(Encoding.UTF8.GetBytes(output))
        private let stderr Stream = MemoryStream(Encoding.UTF8.GetBytes(error))
        public prop StandardInput Stream -> Stream.Null
        public prop StandardOutput Stream -> stdout
        public prop StandardError Stream -> stderr
        public func WaitForExitAsync(token CancellationToken) Task[int32] {
            Waiting.SetResult()
            return if let status = code { Task.FromResult(status) } else { pending.Task.WaitAsync(token) }
        }
        public func KillTreeAsync() Task {
            Cleanup.Add("kill")
            return Task.CompletedTask
        }
        public func DisposeAsync() ValueTask {
            Cleanup.Add("dispose")
            stdout.Dispose()
            stderr.Dispose()
            return ValueTask.CompletedTask
        }
    }
}
