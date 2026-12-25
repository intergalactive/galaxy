package Galaxy.Base.Tests

import Galaxy.Base.Processes
import Galaxy.Testing.Common
import System
import System.Collections.Generic
import System.IO
import System.IO.Pipes
import System.Text
import System.Threading
import System.Threading.Tasks
import Xunit

public class ProcessContainmentTests {
    @Fact
    public async func SupervisorThatExitsWithoutConnectingFailsStartup() Task {
        using let directory = TestTempDirectory("containment-missing-host")
        using let deadline = Watchdog()
        let supervisor = ContainmentLaunch(Fixture().FileName, []string{directory.ChildPath("missing.dll")})
        let ex = await Assert.ThrowsAsync[IOException](
            () -> ProcessContainment.StartAsync(Fixture(), supervisor, deadline.Token))
        Assert.Contains("The containment supervisor exited before opening its control pipe (exit code ", ex.Message,
                        StringComparison.Ordinal)
    }

    @Fact
    public async func NormalExitPreservesStatusAndBothOutputStreams() Task {
        using let watchdog = Watchdog()
        let run = await StartAsync("normal", watchdog.Token)
        try {
            using let stdout = StreamReader(run.StandardOutput)
            using let stderr = StreamReader(run.StandardError)
            let output = stdout.ReadToEndAsync(watchdog.Token)
            let error = stderr.ReadToEndAsync(watchdog.Token)
            let input = Encoding.UTF8.GetBytes("driver input\n")
            await run.StandardInput.WriteAsync(input.AsMemory(), watchdog.Token)
            await run.StandardInput.FlushAsync(watchdog.Token)
            Assert.Equal(17, await run.WaitForExitAsync(watchdog.Token))
            Assert.DoesNotContain(run.RootPid, await run.GetLiveMembersAsync(watchdog.Token))
            await Task.WhenAll(output, error)
            Assert.Equal("driver input", (await output).TrimEnd())
            Assert.Equal("stderr", (await error).TrimEnd())
        } finally {
            await run.DisposeAsync()
        }
    }

    @Fact
    public async func ImmediateExitDoesNotRaceTheStdioHandshake() Task {
        using let watchdog = Watchdog()
        let run = await StartAsync("exit", watchdog.Token)
        try {
            let output = run.StandardOutput.CopyToAsync(Stream.Null, watchdog.Token)
            let error = run.StandardError.CopyToAsync(Stream.Null, watchdog.Token)
            Assert.Equal(42, await run.WaitForExitAsync(watchdog.Token))
            await Task.WhenAll(output, error)
        } finally {
            await run.DisposeAsync()
        }
    }

    @OsFact(TestOs.Linux, "Linux exposes unreaped children in procfs until the supervisor collects their status.")
    public async func IdleSupervisorReapsItsDriverBeforeAnyLifecycleRequest() Task {
        using let watchdog = Watchdog()
        let run = await StartAsync("normal", watchdog.Token)
        try {
            using let stdout = StreamReader(run.StandardOutput)
            run.StandardInput.Dispose()
            let _ = await stdout.ReadToEndAsync(watchdog.Token)
            // Observe the kernel's reap, not a lifecycle API that may trigger it.
            // EOF distinguishes a still-running fixture from a dead child.
            using let timer = PeriodicTimer(TimeSpan.FromMilliseconds(20))
            let stat = "/proc/${run.RootPid}/stat"
            for File.Exists(stat) {
                let _ = await timer.WaitForNextTickAsync(watchdog.Token)
            }
            Assert.Equal(17, await run.WaitForExitAsync(watchdog.Token))
        } finally {
            await run.DisposeAsync()
        }
    }

    @OsFact(TestOs.Linux, "Linux exposes a zombie thread-group leader while the driver still has live workers.")
    public async func ZombieThreadGroupLeaderRemainsOwnedUntilItsWorkerExits() Task {
        using let watchdog = Watchdog()
        using let temp = TestTempDirectory("containment-zombie-leader")
        let exe = temp.ChildPath("zombie-leader")
        let source = Path.Combine(RepoPaths.FindRepoRoot(), "test", "Fixtures", "ContainmentFixture", "zombie-leader.c")
        let compile = ChildProcessOptions("cc")
        compile.Arguments.AddRange([]string{"-pthread", source, "-o", exe})
        compile.Timeout = TimeSpan.FromSeconds(15)
        let build = await ChildProcessRunner.RunAsync(compile)
        Assert.True(!build.TimedOut && build.ExitCode == 0, build.StderrUtf8)

        let run = await ProcessContainment.StartAsync(ContainmentLaunch(exe), Fixture(), watchdog.Token)
        try {
            let path = "/proc/${run.RootPid}/stat"
            using let timer = PeriodicTimer(TimeSpan.FromMilliseconds(20))
            for {
                let stat = Assert.IsType[string](LinuxProcfs.ReadText(path))
                if stat[stat.LastIndexOf(')') + 2] == 'Z' {
                    break
                }
                let _ = await timer.WaitForNextTickAsync(watchdog.Token)
            }
            Assert.Contains(run.RootPid, await run.GetLiveMembersAsync(watchdog.Token))
            await run.TerminateAsync(TimeSpan.Zero)
            Assert.Equal(137, await run.WaitForExitAsync(watchdog.Token))
            Assert.Empty(await run.GetLiveMembersAsync(watchdog.Token))
        } finally {
            await run.DisposeAsync()
        }
    }

    @OsFact(TestOs.Linux | TestOs.Windows, "Linux subreaping and Windows jobs guarantee containment across early driver exit.")
    public async func OrphanRemainsOwnedAfterDriverExitAndUnrelatedProcessSurvives() Task {
        using let watchdog = Watchdog()
        let signal = "gx-pc-orphan-${Guid.NewGuid():N}"
        using let release = NamedPipeServerStream(signal, PipeDirection.Out, 1, PipeTransmissionMode.Byte,
                                                 PipeOptions.Asynchronous | PipeOptions.CurrentUserOnly)
        let start = Fixture("orphan", if OperatingSystem.IsLinux() { "detach" } else { "inherit" }, signal)
        let unrelated = await StartAsync("child", watchdog.Token)
        try {
            using let unrelatedOut = StreamReader(unrelated.StandardOutput)
            let unrelatedPid = await ReadPidAsync(unrelatedOut, watchdog.Token)
            let run = await ProcessContainment.StartAsync(start, Fixture(), watchdog.Token)
            try {
                using let stdout = StreamReader(run.StandardOutput)
                using let stderr = StreamReader(run.StandardError)
                let error = stderr.ReadToEndAsync(watchdog.Token)
                let orphan = await ReadPidAsync(stdout, watchdog.Token)
                run.StandardInput.Dispose()
                Assert.Equal(23, await run.WaitForExitAsync(watchdog.Token))
                let members = await run.GetLiveMembersAsync(watchdog.Token)
                Assert.Contains(orphan, members)
                Assert.DoesNotContain(run.RootPid, members)
                Assert.DoesNotContain(unrelatedPid, members)
                await release.WaitForConnectionAsync(watchdog.Token)
                let marker = []byte{1}
                await release.WriteAsync(marker.AsMemory(), watchdog.Token)
                Assert.Equal("orphan stdout", await stdout.ReadLineAsync(watchdog.Token))
                let output = stdout.ReadToEndAsync(watchdog.Token)
                await run.TerminateAsync(TimeSpan.Zero)
                await Task.WhenAll(output, error)
                Assert.Empty(await run.GetLiveMembersAsync(watchdog.Token))
                Assert.Contains(unrelatedPid, await unrelated.GetLiveMembersAsync(watchdog.Token))
            } finally {
                await run.DisposeAsync()
            }
        } finally {
            await unrelated.DisposeAsync()
        }
    }

    @OsFact(TestOs.Unix, "SIGTERM handlers and Unix SIGKILL exit status do not apply on Windows.")
    public async func TermIgnoringProcessEscalatesToSigkill() Task {
        using let watchdog = Watchdog()
        let run = await StartAsync("ignore-term", watchdog.Token)
        try {
            using let stdout = StreamReader(run.StandardOutput)
            let pid = await ReadPidAsync(stdout, watchdog.Token)
            Assert.Equal(run.RootPid, pid)
            // Readiness confirms that the SIGTERM handler was already installed.
            await run.TerminateAsync(TimeSpan.FromMilliseconds(100))
            Assert.Equal(137, await run.WaitForExitAsync(watchdog.Token))
            Assert.Empty(await run.GetLiveMembersAsync(watchdog.Token))
        } finally {
            await run.DisposeAsync()
        }
    }

    @OsFact(TestOs.MacOS, "The Darwin backend only guarantees a best-effort snapshot.")
    public async func MacTracksAnObservedDetachedChildAcrossDriverExit() Task {
        using let watchdog = Watchdog()
        let start = Fixture("orphan", "detach")
        let run = await ProcessContainment.StartAsync(start, Fixture(), watchdog.Token)
        try {
            using let stdout = StreamReader(run.StandardOutput)
            let child = await ReadPidAsync(stdout, watchdog.Token)
            Assert.NotNull(run.Limitation)
            Assert.Contains(child, await run.GetLiveMembersAsync(watchdog.Token))
            run.StandardInput.Dispose()
            Assert.Equal(23, await run.WaitForExitAsync(watchdog.Token))
            await run.TerminateAsync(TimeSpan.Zero)
            Assert.Empty(await run.GetLiveMembersAsync(watchdog.Token))
        } finally {
            await run.DisposeAsync()
        }
    }

    shared {
        // The orphan test starts two supervisors; this bounds failures without
        // imposing a shorter cold-start limit than the production launcher.
        private func Watchdog() CancellationTokenSource -> CancellationTokenSource(TimeSpan.FromSeconds(75))

        private func Fixture(mode string = "", detail string = "", signal string = "") ContainmentLaunch {
            let args = List[string]{Path.Combine(AppContext.BaseDirectory, "ContainmentFixture.dll")}
            if mode.Length != 0 {
                args.Add(mode)
            }
            if detail.Length != 0 {
                args.Add(detail)
            }
            if signal.Length != 0 {
                args.Add(signal)
            }
            return ContainmentLaunch(DotnetPath(), args)
        }

        private func DotnetPath() string {
            let candidate = RepoPaths.ResolveDotnetPath()
            if Path.IsPathFullyQualified(candidate) {
                return candidate
            }
            let paths = Environment.GetEnvironmentVariable("PATH") ?? ""
            let executable = if OperatingSystem.IsWindows() { "dotnet.exe" } else { "dotnet" }
            for directory in paths.Split(Path.PathSeparator, StringSplitOptions.RemoveEmptyEntries) {
                let path = Path.GetFullPath(Path.Combine(directory, executable))
                if File.Exists(path) {
                    return path
                }
            }
            throw FileNotFoundException("Could not find the dotnet fixture host.")
        }

        private func StartAsync(mode string, token CancellationToken) Task[ProcessContainment] {
            return ProcessContainment.StartAsync(Fixture(mode), Fixture(), token)
        }

        private async func ReadPidAsync(reader StreamReader, token CancellationToken) Task[int32] {
            let ready = await reader.ReadLineAsync(token)
            Assert.True(Int32.TryParse(ready, out let pid), "Expected readiness PID, received '$ready'.")
            return pid
        }
    }
}
