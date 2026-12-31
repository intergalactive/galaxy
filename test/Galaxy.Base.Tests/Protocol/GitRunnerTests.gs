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
import System.Text
import System.Threading
import System.Threading.Tasks
import Xunit

@Collection("Process environment")
public class GitRunnerTests {
    @Fact
    public async func CommitNeverRunsRepositoryHook() Task {
        using let temp = TestTempDirectory("git-hooks")
        using let bound = CancellationTokenSource(TestWatchdog.Timeout)
        let token = bound.Token
        let local = Local(out let router)
        try {
            let git = GitExecutable()
            let env = RepositoryEnvironment(temp)
            let runner = GitExecution.Bind(local, git, EmptyDirectory(temp), EnvironmentKnobRegistry.Process, TimeProvider.System)
            (await runner.RunAsync(temp.Path, "init", token, environment: env)).EnsureSuccess()
            let hook = temp.ChildPath(".git/hooks/pre-commit")
            File.WriteAllText(hook, "#!/bin/sh\nprintf ran > hook-marker\n")
            if !OperatingSystem.IsWindows() {
                File.SetUnixFileMode(hook, UnixFileMode.UserRead | UnixFileMode.UserWrite | UnixFileMode.UserExecute)
            }
            // Prove the hook is runnable without an unhardened commit or an open stdin pipe.
            let control = ChildProcessOptions(git)
            control.WorkingDirectory = temp.Path
            control.Timeout = TestWatchdog.Timeout
            control.Arguments.AddRange([]string{"--no-pager", "-c", "core.hooksPath=.git/hooks", "hook", "run", "pre-commit"})
            for entry in env { control.EnvironmentVariables[entry.Key] = entry.Value }
            control.EnvironmentVariables["GIT_DIR"] = temp.ChildPath(".git")
            control.EnvironmentVariables["GIT_WORK_TREE"] = temp.Path
            for name in []string{"GIT_COMMON_DIR", "GIT_CONFIG_COUNT", "GIT_CONFIG_PARAMETERS"} {
                control.EnvironmentVariables[name] = nil
            }
            let result = await ChildProcessRunner.RunAsync(control).WaitAsync(token)
            Assert.False(result.TimedOut, result.StderrUtf8)
            Assert.True(result.ExitCode == 0, "Control hook exited ${result.ExitCode}: ${result.StderrUtf8}")
            let marker = temp.ChildPath("hook-marker")
            Assert.Equal("ran", File.ReadAllText(marker))
            File.Delete(marker)
            File.WriteAllText(temp.ChildPath("file with spaces"), "content")
            let _ = Directory.CreateDirectory(temp.ChildPath("app/[id]"))
            let _ = Directory.CreateDirectory(temp.ChildPath("app/i"))
            File.WriteAllText(temp.ChildPath("app/[id]/p"), "wanted")
            File.WriteAllText(temp.ChildPath("app/i/p"), "not requested")
            (await runner.RunAsync(temp.Path, "add", token, operands: []GitOperand{
                GitOperand(GitOperandKind.Path, "file with spaces"), GitOperand(GitOperandKind.Path, "app/[id]/p")},
                environment: env)).EnsureSuccess()
            let staged = await runner.RunAsync(temp.Path, "diff", token, []string{"--cached", "--name-only", "-z"}, environment: env)
            staged.EnsureSuccess()
            Assert.Equal([]string{"app/[id]/p", "file with spaces"}, staged.Stdout.Split('\0', StringSplitOptions.RemoveEmptyEntries))
            let interactive = env.Concat([]KeyValuePair[string, string]{
                Pair("GIT_CONFIG_COUNT", "2"), Pair("GIT_CONFIG_KEY_0", "commit.gpgsign"),
                Pair("GIT_CONFIG_VALUE_0", "true"), Pair("GIT_CONFIG_KEY_1", "gpg.program"),
                Pair("GIT_CONFIG_VALUE_1", temp.ChildPath("missing-signer")),
                Pair("GIT_EDITOR", temp.ChildPath("missing-editor"))})
            (await runner.RunAsync(temp.Path, "commit", token, []string{"--edit", "-m", "without hooks"},
                environment: interactive)).EnsureSuccess()
            Assert.False(File.Exists(marker))

            let included = temp.ChildPath("included-config")
            File.WriteAllText(included, "[remote \"origin\"]\n\turl = https://github.com/example/included.git\n")
            (await runner.RunAsync(temp.Path, "config", token, []string{"--local", "include.path", included}, environment: env)).EnsureSuccess()
            (await runner.RunAsync(temp.Path, "config", token, []string{"--local", "core.hooksPath", ".git/hooks"}, environment: env)).EnsureSuccess()
            (await runner.RunAsync(temp.Path, "config", token, []string{"--local", "core.fsmonitor", hook}, environment: env)).EnsureSuccess()
            let recorded = RecordingExecutionTarget(backing: local.Files(),
                spawnAsync: (request ExecutionSpawn, cancel CancellationToken) -> local.SpawnAsync(request, cancel))
            let (refreshRouter, target) = Recording(recorded, local: true)
            await using let engine = RefreshEngine()
            try {
                let context = await WorkingDirectoryGit.RefreshAsync(engine, target, temp.Path, token)
                await SamePathAsync(local, temp.Path, context.GitRoot!!, token)
                Assert.Null(context.Repository)
                Assert.False(File.Exists(marker))
                Assert.Equal(3, recorded.Requests.Count)
                let hooks = recorded.Requests[0].Argv[3]
                Assert.StartsWith("core.hooksPath=", hooks)
                Assert.NotEqual("core.hooksPath=.git/hooks", hooks)
                Assert.False(Directory.Exists(hooks.Substring("core.hooksPath=".Length)))
                Assert.All(recorded.Requests, (request ExecutionSpawn) -> {
                    Assert.Equal(GitExecutable(), request.Argv[0])
                    Assert.Equal(hooks, request.Argv[3])
                    Assert.Contains("core.fsmonitor=", request.Argv)
                })
                Assert.Equal([]string{"config", "--local", "--no-includes", "--null", "--get-regexp", "^remote\\..*\\.url$"},
                    recorded.Requests[2].Argv.TakeLast(6).ToArray())
            } finally { await refreshRouter.CloseAsync().WaitAsync(TestWatchdog.Timeout) }
        } finally { await router.CloseAsync().WaitAsync(TestWatchdog.Timeout) }
    }

    @Theory
    @InlineData("-cignored=true")
    @InlineData("--upload-pack=ignored")
    public async func WorkingDirectoryRefreshKeepsOptionLikeDirectoryOutOfArguments(name string) Task {
        using let temp = TestTempDirectory("git-probe-option-like")
        let cwd = Directory.CreateDirectory(temp.ChildPath(name)).FullName
        let recording = RecordingTarget(_ -> GitTestProcess("", exit: 128))
        let (router, selected) = Recording(recording, local: true)
        await using let engine = RefreshEngine()
        try {
            let context = await WorkingDirectoryGit.RefreshAsync(engine, selected, cwd, CancellationToken.None)
            Assert.Equal(cwd, context.Cwd)
            let request = Assert.Single(recording.Requests)
            Assert.Equal(cwd, request.Cwd)
            Assert.DoesNotContain(request.Argv, arg -> arg.Contains(name, StringComparison.Ordinal))
            Assert.Equal([]string{"rev-parse", "--show-toplevel"}, request.Argv.TakeLast(2).ToArray())
        } finally { await router.CloseAsync().WaitAsync(TestWatchdog.Timeout) }
    }

    @Theory
    @InlineData(true, "-x")
    @InlineData(false, "--upload-pack=x")
    public async func RefusesOptionLikeOperandBeforeLaunch(path bool, value string) Task {
        let target = RecordingTarget()
        let (_, selected) = Recording(target)
        let runner = GitExecution.Bind(selected, "/tools/git", "/private/empty", EnvironmentKnobRegistry.Process, TimeProvider.System)
        let kind = if path { GitOperandKind.Path } else { GitOperandKind.Ref }
        let ex = await Assert.ThrowsAsync[GitFailure](() -> runner.RunAsync("/workspace/member", "diff",
            CancellationToken.None, operands: []GitOperand{GitOperand(kind, value)}))
        Assert.Equal(GitFailureKind.Argument, ex.Kind)
        Assert.Empty(target.Calls)
    }

    @Theory
    @InlineData("git version 2.17.0.windows.1\n", 17, 0)
    @InlineData("git version 2.39.5 (Apple Git-154)\n", 39, 5)
    public async func ParsesPlatformVersionSuffixes(output string, minor int32, patch int32) Task {
        let target = RecordingTarget(_ -> GitTestProcess(output))
        let (router, selected) = Recording(target)
        let runner = GitExecution.Bind(selected, "/tools/git", "/private/empty", EnvironmentKnobRegistry.Process, TimeProvider.System)
        let first = await runner.ProbeVersionAsync("/workspace/member-a", CancellationToken.None)
        let second = await runner.ProbeVersionAsync("/workspace/member-b", CancellationToken.None)
        Assert.Equal(Version(2, minor, patch), first.Number)
        Assert.Same(first, second)
        Assert.Single(target.Requests)
        await router.CloseAsync()
    }

    @Fact
    public async func DetectsBareAndLinkedRootsAcrossRepositories() Task {
        using let temp = TestTempDirectory("git-facts")
        using let bound = CancellationTokenSource(TestWatchdog.Timeout)
        let token = bound.Token
        let local = Local(out let router)
        try {
            let env = RepositoryEnvironment(temp)
            let runner = GitExecution.Bind(local, GitExecutable(), EmptyDirectory(temp), EnvironmentKnobRegistry.Process, TimeProvider.System)
            let main = Directory.CreateDirectory(temp.ChildPath("main root")).FullName
            let bare = Directory.CreateDirectory(Path.Combine(main, "inner.git")).FullName
            let linked = temp.ChildPath("linked tree")
            (await runner.RunAsync(bare, "init", token, []string{"--bare"}, environment: env)).EnsureSuccess()
            (await runner.RunAsync(main, "init", token, environment: env)).EnsureSuccess()
            (await runner.RunAsync(main, "commit", token, []string{"--allow-empty", "-m", "base"}, environment: env)).EnsureSuccess()
            (await runner.RunAsync(main, "worktree", token, []string{"add", "-b", "linked"}, []GitOperand{
                GitOperand(GitOperandKind.Path, linked), GitOperand(GitOperandKind.Ref, "HEAD")}, env)).EnsureSuccess()
            let _ = await Assert.ThrowsAsync[GitFailure](() -> runner.ProbeRepositoryAsync(bare, token))
            let bareFacts = await runner.ProbeConfiguredBareRepositoryAsync(bare, token)
            Assert.True(bareFacts.IsBare)
            await SamePathAsync(local, bare, bareFacts.Root, token)
            await SamePathAsync(local, bare, bareFacts.MainRoot, token)
            let _ = await Assert.ThrowsAsync[GitFailure](() -> runner.ProbeRepositoryAsync(bare, token))
            let subdirectory = Directory.CreateDirectory(Path.Combine(linked, "subdirectory")).FullName
            let linkedFacts = await runner.ProbeRepositoryAsync(subdirectory, token)
            Assert.False(linkedFacts.IsBare)
            await SamePathAsync(local, linked, linkedFacts.Root, token)
            await SamePathAsync(local, main, linkedFacts.MainRoot, token)
            Assert.Same(linkedFacts, await runner.ProbeRepositoryAsync(subdirectory, token))
            (await runner.RunAsync(main, "config", token,
                []string{"--local", "remote.origin.url", "git@github.com:example/fixture.git"}, environment: env)).EnsureSuccess()
            let context = await WorkingDirectoryGit.ProbeAsync(runner, subdirectory, token)
            await SamePathAsync(local, linked, context.GitRoot!!, token)
            Assert.Equal("example/fixture", context.Repository)
            Assert.Equal("github", context.HostType)
            Assert.Equal("linked", context.Branch)
        } finally { await router.CloseAsync().WaitAsync(TestWatchdog.Timeout) }
    }

    @Fact
    public async func MainRootProbeNeverParsesLegacyWorktreePorcelain() Task {
        let target = RecordingTarget((request ExecutionSpawn) -> {
            if request.Argv.Contains("--version") { return GitTestProcess("git version 2.35.3\n") }
            if request.Argv.Contains("--is-bare-repository") { return GitTestProcess("false\n") }
            return GitTestProcess("worktree /workspace/main\ncontinued\nHEAD deadbeef\n\n")
        })
        let (router, selected) = Recording(target)
        let runner = GitExecution.Bind(selected, "/tools/git", "/private/empty", EnvironmentKnobRegistry.Process, TimeProvider.System)
        let failure = await Assert.ThrowsAsync[GitFailure](() -> runner.ProbeRepositoryAsync("/workspace/member", CancellationToken.None))
        Assert.Equal(GitFailureKind.Probe, failure.Kind)
        Assert.Equal(2, target.Requests.Count)
        await router.CloseAsync()
    }

    @Fact
    public async func BuildsExplicitEnvironmentAndSeparatesPathsPerCall() Task {
        let source = GitTestKnobs()
        let knobs = EnvironmentKnobRegistry(source, TimeProvider.System)
        let target = RecordingTarget(_ -> GitTestProcess("git version 2.53.0\n"))
        let (router, selected) = Recording(target)
        let runner = GitExecution.Bind(selected, "/tools/git", "/private/empty", knobs, TimeProvider.System)
        let token = CancellationToken.None
        let previous = Environment.GetEnvironmentVariable("GIT_DIR")
        try {
            Environment.SetEnvironmentVariable("GIT_DIR", "/ambient")
            let _ = await runner.ProbeVersionAsync("/workspace/member-a", token)
            let _ = await runner.RunAsync("/workspace/member-a", "status", token)
            source.PathValue = "/second/bin"
            let _ = await runner.RunAsync("/workspace/member-b", "commit", token, []string{"-m", "literal ; message"},
                []GitOperand{GitOperand(GitOperandKind.Path, "hello world")}, []KeyValuePair[string, string]{
                Pair("GIT_DIR", "/overridden"), Pair("GIT_CONFIG_COUNT", "1"), Pair("GIT_CONFIG_KEY_0", "user.name"),
                Pair("GIT_CONFIG_VALUE_0", "Test"), Pair("GIT_ASKPASS", "must-not-run"), Pair("GIT_INDEX_FILE", "/index"),
                Pair("GIT_LITERAL_PATHSPECS", "0"), Pair("GIT_EDITOR", "must-not-run"),
                Pair("GIT_SEQUENCE_EDITOR", "must-not-run")})
        } finally {
            Environment.SetEnvironmentVariable("GIT_DIR", previous)
            await router.CloseAsync()
        }
        Assert.Equal(3, target.Requests.Count)
        let first = target.Requests[1].Environment.ToDictionary(pair -> pair.Key, pair -> pair.Value)
        Assert.False(first.ContainsKey("GIT_DIR"))
        Assert.Equal("/first/bin", first["PATH"])
        let second = target.Requests[2]
        Assert.Equal("/workspace/member-b", second.Cwd)
        Assert.Equal([]string{"/tools/git", "--no-pager", "-c", "core.hooksPath=/private/empty", "commit", "-m",
            "literal ; message", "--no-verify", "--no-gpg-sign", "--", "hello world"}, second.Argv.ToArray())
        let expected = Dictionary[string, string]{
            ["PATH"] = "/second/bin", ["GIT_DIR"] = "/overridden", ["GIT_INDEX_FILE"] = "/index",
            ["GIT_CONFIG_COUNT"] = "4", ["GIT_CONFIG_KEY_0"] = "user.name", ["GIT_CONFIG_VALUE_0"] = "Test",
            ["GIT_CONFIG_KEY_1"] = "safe.bareRepository", ["GIT_CONFIG_VALUE_1"] = "explicit",
            ["GIT_CONFIG_KEY_2"] = "credential.interactive", ["GIT_CONFIG_VALUE_2"] = "never",
            ["GIT_CONFIG_KEY_3"] = "core.fsmonitor", ["GIT_CONFIG_VALUE_3"] = "false",
            ["GIT_LITERAL_PATHSPECS"] = "1", ["GIT_OPTIONAL_LOCKS"] = "0", ["GIT_TERMINAL_PROMPT"] = "0", ["GCM_INTERACTIVE"] = "Never",
            ["GIT_ASKPASS"] = "", ["SSH_ASKPASS"] = "", ["GIT_EDITOR"] = ":", ["GIT_SEQUENCE_EDITOR"] = ":"}
        Assert.Equal(expected.OrderBy(pair -> pair.Key), second.Environment.OrderBy(pair -> pair.Key))
        Assert.All(target.Descriptors, descriptor -> Assert.Equal("container", descriptor.Kind))
    }

    @Theory
    @InlineData(false)
    @InlineData(true)
    public async func TimeoutReapsFakeGitAndItsChildren(refresh bool) Task {
        using let temp = TestTempDirectory("git-timeout")
        using let watchdog = CancellationTokenSource(TestWatchdog.Timeout)
        let token = watchdog.Token
        let local = Local(out let localRouter)
        let pidsReady = TaskCompletionSource[[]int32](TaskCreationOptions.RunContinuationsAsynchronously)
        let fake = RecordingTarget(async (request ExecutionSpawn, cancel CancellationToken) -> {
            let fixture = Path.Combine(AppContext.BaseDirectory, "ContainmentFixture.dll")
            let child = await local.SpawnAsync(ExecutionSpawn([]string{ExecutionTests.Dotnet(), fixture, "shell-tree"},
                request.Cwd, request.Environment), cancel)
            try {
                child.StandardInput.Dispose()
                pidsReady.SetResult(await ShellManagerTests.ReadTreePidsAsync(child, cancel))
                return child
            } catch (ex Exception) {
                let _ = pidsReady.TrySetException(ex)
                await child.DisposeAsync()
                rethrow
            }
        })
        let (router, selected) = Recording(fake, local: refresh)
        let clock = ManualTimeProvider()
        await using let engine = RefreshEngine(clock)
        let runner = GitExecution.Bind(selected, "/tools/fake-git", "/private/empty", EnvironmentKnobRegistry.Process, clock)
        let probing = if refresh { WorkingDirectoryGit.RefreshAsync(engine, selected, temp.Path, token) } else { nil }
        let running = if refresh { nil } else { runner.RunAsync(temp.Path, "status", token) }
        try {
            let pids = await pidsReady.Task.WaitAsync(token)
            using let root = Process.GetProcessById(pids[0])
            using let child = Process.GetProcessById(pids[1])
            using let grandchild = Process.GetProcessById(pids[2])
            Assert.All([]Process{root, child, grandchild}, member -> Assert.False(member.HasExited))
            clock.Advance(GitRunner.MaximumTimeout + TimeSpan.FromSeconds(1))
            if probing != nil {
                let context = await probing.WaitAsync(token)
                Assert.Null(context.GitRoot)
                Assert.Equal(temp.Path, context.Cwd)
            } else {
                let result = await running!!.WaitAsync(token)
                Assert.True(result.TimedOut)
                Assert.Equal(GitFailureKind.Timeout, Assert.Throws[GitFailure](result.EnsureSuccess).Kind)
            }
            for member in []Process{root, child, grandchild} { await member.WaitForExitAsync(token) }
        } finally {
            await watchdog.CancelAsync()
            await router.CloseAsync().WaitAsync(TestWatchdog.Timeout)
            await localRouter.CloseAsync().WaitAsync(TestWatchdog.Timeout)
        }
    }

    @Fact
    public async func CapturesBoundedIndependentStreamsAndNonzeroExit() Task {
        let target = RecordingTarget(_ -> GitTestProcess(String('o', GitRunner.CaptureLimit + 1), "error\n", 17))
        let (router, selected) = Recording(target)
        let runner = GitExecution.Bind(selected, "/tools/git", "/private/empty", EnvironmentKnobRegistry.Process, TimeProvider.System)
        let result = await runner.RunAsync("/workspace", "status", CancellationToken.None)
        Assert.Equal(17, result.ExitCode)
        Assert.Equal(GitRunner.CaptureLimit, result.Stdout.Length)
        Assert.True(result.StdoutTruncated)
        Assert.False(result.StderrTruncated)
        Assert.Equal("error\n", result.Stderr)
        Assert.False(result.TimedOut)
        Assert.Same(result, Assert.Throws[GitFailure](result.EnsureSuccess).Result)
        await router.CloseAsync()
    }

    shared {
        private func Local(out router ExecutionRouter) BoundExecutionTarget {
            router = ExecutionRouter(HostScopeFixture.CreateRegistry(), ExecutionTests.LocalLaunchers())
            return router.Bind(ExecutionPlacement.Workspace)
        }

        private func RecordingTarget(handler Func[ExecutionSpawn, IExecutionProcess]? = nil) RecordingExecutionTarget ->
            RecordingExecutionTarget(stat: (_ string, _ CancellationToken) -> ValueTask.FromResult[WorkspaceStat?](
                WorkspaceStat(WorkspaceEntryKind.Directory, nil, DateTimeOffset.UnixEpoch)), spawn: handler)

        private func RecordingTarget(handler Func[ExecutionSpawn, CancellationToken, Task[IExecutionProcess]]) RecordingExecutionTarget ->
            RecordingExecutionTarget(stat: (_ string, _ CancellationToken) -> ValueTask.FromResult[WorkspaceStat?](
                WorkspaceStat(WorkspaceEntryKind.Directory, nil, DateTimeOffset.UnixEpoch)), spawnAsync: handler)

        private func Recording(target RecordingExecutionTarget, local bool = false) (ExecutionRouter, BoundExecutionTarget) {
            let router = ExecutionRouter(HostScopeFixture.CreateRegistry(), ExecutionLaunchers())
            let descriptor = if local { ExecutionTargetDescriptor.Local }
                else { ExecutionTargetDescriptor("container", "test-engine", "test-container", workdir: "/workspace") }
            return (router, BoundExecutionTarget(router, target, descriptor))
        }

        private func RefreshEngine(clock TimeProvider? = nil) EngineScope {
            let source = GitTestKnobs()
            source.PathValue = Path.GetDirectoryName(GitExecutable())!!
            let knobs = EnvironmentKnobRegistry(source, TimeProvider.System)
            let process = ProcessScope(HostScopeFixture.CreateRegistry())
            return process.OpenEngine(LaunchConfiguration(), clock: clock, knobs: knobs)
        }

        private func EmptyDirectory(temp TestTempDirectory) string ->
            Directory.CreateDirectory(temp.ChildPath("empty hooks")).FullName

        private func Pair(name string, value string) KeyValuePair[string, string] -> KeyValuePair[string, string](name, value)

        private func RepositoryEnvironment(temp TestTempDirectory) []KeyValuePair[string, string] {
            let config = temp.ChildPath("empty-git-config")
            File.WriteAllText(config, "")
            let env = List[KeyValuePair[string, string]]{
                Pair("GIT_CONFIG_NOSYSTEM", "1"), Pair("GIT_CONFIG_GLOBAL", config),
                Pair("GIT_AUTHOR_NAME", "Test"), Pair("GIT_AUTHOR_EMAIL", "test@example.invalid"),
                Pair("GIT_COMMITTER_NAME", "Test"), Pair("GIT_COMMITTER_EMAIL", "test@example.invalid")}
            if let path = EnvironmentKnobRegistry.Process.ReadExact("PATH") { env.Add(Pair("PATH", path)) }
            if let root = EnvironmentKnobRegistry.Process.ReadExact("SystemRoot") { env.Add(Pair("SystemRoot", root)) }
            return env.ToArray()
        }

        private func GitExecutable() string {
            let name = if OperatingSystem.IsWindows() { "git.exe" } else { "git" }
            for entry in (EnvironmentKnobRegistry.Process.ReadExact("PATH") ?? "").Split(Path.PathSeparator) {
                let directory = entry.Trim('"')
                if Path.IsPathFullyQualified(directory) {
                    let candidate = Path.Combine(directory, name)
                    if File.Exists(candidate) { return candidate }
                }
            }
            throw FileNotFoundException("Git is required on PATH for the Git runner integration tests.")
        }

        private async func SamePathAsync(target BoundExecutionTarget, expected string, actual string,
                                        token CancellationToken) Task {
            let files = target.Files()
            let left = await files.RealPathAsync(expected, token)
            let right = await files.RealPathAsync(actual, token)
            Assert.Equal(left, right, ignoreCase: OperatingSystem.IsWindows())
        }
    }
}

internal sealed class GitTestKnobs : IEnvironmentKnobSource {
    internal var PathValue string = "/first/bin"
    public func Read(name string) string? -> if name == "PATH" { PathValue } else { nil }
    public func TakeConnectionToken() string? -> nil
}

internal sealed class GitTestProcess(stdout string, stderr string = "", exit int32 = 0) : IExecutionProcess {
    private let output MemoryStream = MemoryStream(Encoding.UTF8.GetBytes(stdout))
    private let errors MemoryStream = MemoryStream(Encoding.UTF8.GetBytes(stderr))
    public prop StandardInput Stream -> Stream.Null
    public prop StandardOutput Stream -> output
    public prop StandardError Stream -> errors
    public func WaitForExitAsync(token CancellationToken) Task[int32] -> Task.FromResult(exit)
    public func KillTreeAsync() Task -> Task.CompletedTask
    public func DisposeAsync() ValueTask {
        output.Dispose()
        errors.Dispose()
        return ValueTask.CompletedTask
    }
}
