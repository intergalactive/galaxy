package Galaxy.Base.Tests

import Galaxy.Base.Time
import Galaxy.Testing.Common
import System
import System.Diagnostics
import System.Globalization
import System.IO
import System.Threading
import System.Threading.Tasks
import Xunit

public class ChildProcessRunnerTests {
    @Fact
    public async func RawBytes_PreservesExactStdoutAndStderrBytes() Task {
        let root = RepoPaths.FindRepoRoot()
        using let temp = TestTempDirectory("child-raw-bytes")
        let fixtureDll = await ChildProcessRunnerTests.BuildTestChildFixtureAsync(root, temp.ChildPath("artifacts"), "Debug", false)

        let options = ChildProcessOptions(RepoPaths.ResolveDotnetPath())
        options.WorkingDirectory = root
        options.Arguments.Add(fixtureDll)
        options.Arguments.Add("raw-bytes")

        let result = await ChildProcessRunner.RunAsync(options)

        Assert.Equal(0, result.ExitCode)
        Assert.False(result.TimedOut)
        Assert.Equal([]uint8{0x00, 0x01, 0x02, 0xFF, 0xFE, 0x0D, 0x0A, 0x41}, result.StdoutBytes)
        Assert.Equal([]uint8{0xDE, 0xAD, 0xBE, 0xEF, 0x0A}, result.StderrBytes)
    }

    @Fact
    public async func LargeStdin_WhenChildExitsWithoutReading_CompletesCleanlyWithoutDeadlock() Task {
        let root = RepoPaths.FindRepoRoot()
        using let temp = TestTempDirectory("child-large-stdin")
        let fixtureDll = await ChildProcessRunnerTests.BuildTestChildFixtureAsync(root, temp.ChildPath("artifacts"), "Debug", false)

        // 4 MiB exceeds standard OS pipe buffers (64 KiB on Linux/Windows).
        let largeStdin = [4 * 1024 * 1024]uint8
        for i in 0 ... largeStdin.Length {
            largeStdin[i] = uint8(i & 0xFF)
        }

        let options = ChildProcessOptions(RepoPaths.ResolveDotnetPath())
        options.WorkingDirectory = root
        options.Arguments.Add(fixtureDll)
        options.Arguments.Add("raw-bytes")
        options.StdinBytes = largeStdin

        let result = await ChildProcessRunner.RunAsync(options).WaitAsync(TimeSpan.FromSeconds(30))

        Assert.Equal(0, result.ExitCode)
        Assert.False(result.TimedOut)
        Assert.Equal([]uint8{0x00, 0x01, 0x02, 0xFF, 0xFE, 0x0D, 0x0A, 0x41}, result.StdoutBytes)
        Assert.Equal([]uint8{0xDE, 0xAD, 0xBE, 0xEF, 0x0A}, result.StderrBytes)
    }

    @Fact
    public func Start_NonexistentExecutable_ThrowsAndCleansUpClockHookServer() {
        let clock = ManualTimeProvider()
        let options = ChildProcessOptions("galaxy-nonexistent-executable-${Guid.NewGuid():N}")
        options.TimeProvider = clock
        options.EnableClockHook = true

        let _ = Assert.ThrowsAny[Exception](() -> ChildProcessRunner.Start(options))

        // Advancing the clock after failed Start must remain clean with no lingering subscription errors.
        clock.Advance(TimeSpan.FromSeconds(1))
    }

    @Fact
    public async func TimeoutOnControllableClock_KillsChildAndGrandchildProcessTree() Task {
        let root = RepoPaths.FindRepoRoot()
        using let temp = TestTempDirectory("child-tree-kill")
        let fixtureDll = await ChildProcessRunnerTests.BuildTestChildFixtureAsync(root, temp.ChildPath("artifacts"), "Debug", false)

        let clock = ManualTimeProvider()
        let grandchildReady = TaskCompletionSource[int32](TaskCreationOptions.RunContinuationsAsynchronously)

        let options = ChildProcessOptions(RepoPaths.ResolveDotnetPath())
        options.WorkingDirectory = root
        options.Arguments.Add(fixtureDll)
        options.Arguments.Add("spawn-grandchild")
        options.Timeout = TimeSpan.FromSeconds(30)
        options.TimeProvider = clock
        options.OnStdoutLine = (line string) -> {
            if line.StartsWith("GRANDCHILD_PID=", StringComparison.Ordinal) {
                let text = line.Substring("GRANDCHILD_PID=".Length).Trim()
                if int32.TryParse(text, NumberStyles.Integer, CultureInfo.InvariantCulture, out let pid) {
                    let _ = grandchildReady.TrySetResult(pid)
                }
            }
        }

        using let running = ChildProcessRunner.Start(options)
        let grandchildPid = await grandchildReady.Task.WaitAsync(TimeSpan.FromSeconds(30))
        let childPid = running.ProcessId

        Assert.True(IsProcessRunning(childPid), "Expected child process $childPid to be running before timeout.")
        Assert.True(IsProcessRunning(grandchildPid), "Expected grandchild process $grandchildPid to be running before timeout.")

        // Advance the controllable clock past the runner's timeout (no wall-clock wait).
        clock.Advance(TimeSpan.FromSeconds(30))

        let result = await running.WaitForExitAsync().WaitAsync(TimeSpan.FromSeconds(15))
        Assert.True(result.TimedOut)

        let grandchildDead = await WaitForProcessExitAsync(grandchildPid, TimeSpan.FromSeconds(10))
        Assert.True(grandchildDead, "Expected grandchild process $grandchildPid to be killed with the child process tree.")
    }

    shared {
        internal async func BuildTestChildFixtureAsync(
            repoRoot string,
            artifactsDir string,
            configuration string,
            enableTestHooks bool
        ) Task[string] {
            let projectPath = Path.Combine(
                repoRoot,
                "test",
                "Fixtures",
                "TestChildFixture",
                "TestChildFixture.gsproj"
            )
            let options = ChildProcessOptions(RepoPaths.ResolveDotnetPath())
            options.WorkingDirectory = repoRoot
            options.EnvironmentVariables["MSBUILDDISABLENODEREUSE"] = "1"
            options.Arguments.Add("build")
            options.Arguments.Add(projectPath)
            options.Arguments.Add("-c")
            options.Arguments.Add(configuration)
            options.Arguments.Add("--nologo")
            options.Arguments.Add("-nr:false")
            options.Arguments.Add("-p:UseArtifactsOutput=true")
            options.Arguments.Add("-p:ArtifactsPath=$artifactsDir")
            if enableTestHooks {
                options.Arguments.Add("-p:GalaxyTestHooks=true")
            }

            let result = await ChildProcessRunner.RunAsync(options)
            Assert.True(
                result.ExitCode == 0,
                "Failed to build TestChildFixture ($configuration, hooks=$enableTestHooks):\n${result.StdoutUtf8}\n${result.StderrUtf8}"
            )

            let binRoot = Path.Combine(artifactsDir, "bin", "TestChildFixture")
            let matches = Directory.GetFiles(binRoot, "TestChildFixture.dll", SearchOption.AllDirectories)
            Assert.True(matches.Length > 0, "Could not locate built TestChildFixture.dll under '$binRoot'.")
            return matches[0]
        }
    }

    private func IsProcessRunning(pid int32) bool {
        try {
            using let proc = Process.GetProcessById(pid)
            return !proc.HasExited
        } catch (ArgumentException) {
            return false
        } catch (InvalidOperationException) {
            return false
        }
    }

    private async func WaitForProcessExitAsync(pid int32, maxWait TimeSpan) Task[bool] {
        let deadline = Stopwatch.StartNew()
        while deadline.Elapsed < maxWait {
            if !IsProcessRunning(pid) {
                return true
            }
            await Task.Delay(25)
        }
        return !IsProcessRunning(pid)
    }
}
