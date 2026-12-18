package Galaxy.Base.Tests

import Galaxy.Base.Time
import Galaxy.Testing.Common
import System
import System.Collections.Generic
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
    public func Start_InvalidNegativeTimeout_ThrowsArgumentOutOfRangeWithoutLeakingClockHookServer() {
        let clock = ManualTimeProvider()
        let options = ChildProcessOptions(RepoPaths.ResolveDotnetPath())
        options.TimeProvider = clock
        options.EnableClockHook = true
        options.Timeout = TimeSpan.FromSeconds(-2)

        let _ = Assert.Throws[ArgumentOutOfRangeException](() -> ChildProcessRunner.Start(options))

        clock.Advance(TimeSpan.FromSeconds(1))
    }

    @Fact
    public async func TimeoutDisarmedOnCompletion_AdvancingClockBeforeWaitForExitDoesNotMarkTimedOut() Task {
        let root = RepoPaths.FindRepoRoot()
        using let temp = TestTempDirectory("child-disarm-timeout")
        let fixtureDll = await ChildProcessRunnerTests.BuildTestChildFixtureAsync(root, temp.ChildPath("artifacts"), "Debug", false)

        let clock = ManualTimeProvider()
        let options = ChildProcessOptions(RepoPaths.ResolveDotnetPath())
        options.WorkingDirectory = root
        options.Arguments.Add(fixtureDll)
        options.Arguments.Add("raw-bytes")
        options.Timeout = TimeSpan.FromSeconds(10)
        options.TimeProvider = clock

        await using let running = ChildProcessRunner.Start(options)

        let deadline = Stopwatch.StartNew()
        while !running.IsCompleted && deadline.Elapsed < TimeSpan.FromSeconds(15) {
            await Task.Delay(15)
        }
        Assert.True(running.IsCompleted, "Expected fast child process to complete before WaitForExitAsync.")

        // Advance the manual clock far past the timeout BEFORE calling WaitForExitAsync.
        clock.Advance(TimeSpan.FromSeconds(60))

        let result = await running.WaitForExitAsync().WaitAsync(TestLiveness.Watchdog)
        Assert.False(result.TimedOut)
        Assert.Equal(0, result.ExitCode)
        Assert.Equal([]uint8{0x00, 0x01, 0x02, 0xFF, 0xFE, 0x0D, 0x0A, 0x41}, result.StdoutBytes)
    }

    @Fact
    public async func OrphanDescendantHoldingPipes_WhenRootExitsEarly_TimesOutCleanlyAndCleansUpDescendant() Task {
        let root = RepoPaths.FindRepoRoot()
        using let temp = TestTempDirectory("child-orphan-pipe")
        let fixtureDll = await ChildProcessRunnerTests.BuildTestChildFixtureAsync(root, temp.ChildPath("artifacts"), "Debug", false)
        let readyFile = temp.ChildPath("orphan.ready")

        let clock = ManualTimeProvider()
        let orphanReady = TaskCompletionSource[int32](TaskCreationOptions.RunContinuationsAsynchronously)

        let options = ChildProcessOptions(RepoPaths.ResolveDotnetPath())
        options.WorkingDirectory = root
        options.Arguments.Add(fixtureDll)
        options.Arguments.Add("spawn-orphan-pipe")
        options.Arguments.Add(readyFile)
        options.Timeout = TimeSpan.FromSeconds(15)
        options.TimeProvider = clock
        options.OnStdoutLine = (line string) -> {
            if line.StartsWith("ORPHAN_PID=", StringComparison.Ordinal) {
                let text = line.Substring("ORPHAN_PID=".Length).Trim()
                if int32.TryParse(text, NumberStyles.Integer, CultureInfo.InvariantCulture, out let pid) {
                    let _ = orphanReady.TrySetResult(pid)
                }
            }
        }

        var orphanPid = 0
        try {
            await using let running = ChildProcessRunner.Start(options)
            let rootPid = running.ProcessId
            orphanPid = await orphanReady.Task.WaitAsync(TimeSpan.FromSeconds(30))

            let rootExited = await WaitForRootExitAsync(running, TimeSpan.FromSeconds(15))
            Assert.True(rootExited, "Expected root child $rootPid to exit immediately after spawning orphan.")
            Assert.True(IsProcessRunning(orphanPid), "Expected orphan descendant $orphanPid to remain running holding pipes.")
            Assert.False(running.IsCompleted, "Runner should still wait for inherited stdout/stderr pipes to close.")

            // Advance the controllable clock past timeout while only the orphan holds pipes open.
            await TestLiveness.RunDedicated(() -> clock.Advance(TimeSpan.FromSeconds(15)))

            let result = await running.WaitForExitAsync().WaitAsync(TestLiveness.Watchdog)
            Assert.True(result.TimedOut)

            let orphanDead = await WaitForProcessExitAsync(orphanPid, TimeSpan.FromSeconds(10))
            Assert.True(orphanDead, "Expected orphan descendant $orphanPid to be killed on timeout across all OSes.")
        } finally {
            if orphanPid > 0 {
                try {
                    using let proc = Process.GetProcessById(orphanPid)
                    if !proc.HasExited {
                        proc.Kill(true)
                    }
                } catch (Exception) { }
            }
        }
    }

    @Fact
    public async func OrphanDescendantHoldingStdinAndPipes_WithLargeStdin_TimesOutCleanly() Task {
        let root = RepoPaths.FindRepoRoot()
        using let temp = TestTempDirectory("child-orphan-large-stdin")
        let fixtureDll = await ChildProcessRunnerTests.BuildTestChildFixtureAsync(root, temp.ChildPath("artifacts"), "Debug", false)
        let readyFile = temp.ChildPath("orphan-stdin.ready")

        // 4 MiB exceeds OS pipe buffers so PumpStdinAsync remains blocked until timeout cancels/closes stdin.
        let largeStdin = [4 * 1024 * 1024]uint8
        for i in 0 ... largeStdin.Length {
            largeStdin[i] = uint8(i & 0xFF)
        }

        let clock = ManualTimeProvider()
        let orphanReady = TaskCompletionSource[int32](TaskCreationOptions.RunContinuationsAsynchronously)

        let options = ChildProcessOptions(RepoPaths.ResolveDotnetPath())
        options.WorkingDirectory = root
        options.Arguments.Add(fixtureDll)
        options.Arguments.Add("spawn-orphan-pipe")
        options.Arguments.Add(readyFile)
        options.StdinBytes = largeStdin
        // Caller-supplied override must not clobber the runner's internal run id tag.
        options.EnvironmentVariables["GALAXY_TEST_CHILD_RUN_ID"] = "caller-override"
        options.Timeout = TimeSpan.FromSeconds(15)
        options.TimeProvider = clock
        options.OnStdoutLine = (line string) -> {
            if line.StartsWith("ORPHAN_PID=", StringComparison.Ordinal) {
                let text = line.Substring("ORPHAN_PID=".Length).Trim()
                if int32.TryParse(text, NumberStyles.Integer, CultureInfo.InvariantCulture, out let pid) {
                    let _ = orphanReady.TrySetResult(pid)
                }
            }
        }

        var orphanPid = 0
        try {
            await using let running = ChildProcessRunner.Start(options)
            let rootPid = running.ProcessId
            orphanPid = await orphanReady.Task.WaitAsync(TimeSpan.FromSeconds(30))

            let rootExited = await WaitForRootExitAsync(running, TimeSpan.FromSeconds(15))
            Assert.True(rootExited, "Expected root child $rootPid to exit immediately after spawning orphan.")
            Assert.True(IsProcessRunning(orphanPid), "Expected orphan descendant $orphanPid to remain running holding stdin/pipes.")

            await TestLiveness.RunDedicated(() -> clock.Advance(TimeSpan.FromSeconds(15)))

            let result = await running.WaitForExitAsync().WaitAsync(TestLiveness.Watchdog)
            Assert.True(result.TimedOut)

            let orphanDead = await WaitForProcessExitAsync(orphanPid, TimeSpan.FromSeconds(10))
            Assert.True(orphanDead, "Expected orphan descendant $orphanPid to be killed on timeout even with caller override.")
        } finally {
            if orphanPid > 0 {
                try {
                    using let proc = Process.GetProcessById(orphanPid)
                    if !proc.HasExited {
                        proc.Kill(true)
                    }
                } catch (Exception) { }
            }
        }
    }

    @Fact
    public async func OnStdoutLineCallbackThrows_FailsPromptlyWithoutDeadlockAndKillsChild() Task {
        let root = RepoPaths.FindRepoRoot()
        using let temp = TestTempDirectory("child-callback-fault")
        let fixtureDll = await ChildProcessRunnerTests.BuildTestChildFixtureAsync(root, temp.ChildPath("artifacts"), "Debug", false)

        let options = ChildProcessOptions(RepoPaths.ResolveDotnetPath())
        options.WorkingDirectory = root
        options.Arguments.Add(fixtureDll)
        options.Arguments.Add("spam-lines")
        options.OnStdoutLine = (_) -> {
            throw InvalidOperationException("callback failed on first line")
        }

        var childPid = 0
        await using let running = ChildProcessRunner.Start(options)
        childPid = running.ProcessId

        let ex = await Assert.ThrowsAsync[InvalidOperationException](() ->
            running.WaitForExitAsync()
        ).WaitAsync(TestLiveness.Watchdog)
        Assert.Equal("callback failed on first line", ex.Message)

        let childDead = await WaitForRootExitAsync(running, TimeSpan.FromSeconds(10))
        Assert.True(childDead, "Expected child process $childPid to be terminated after drain callback failure.")
    }

    @Fact
    public async func Timeout_PreservesBufferedStdoutAndStderrSentinelBytes() Task {
        let root = RepoPaths.FindRepoRoot()
        using let temp = TestTempDirectory("child-timeout-buffered")
        let fixtureDll = await ChildProcessRunnerTests.BuildTestChildFixtureAsync(root, temp.ChildPath("artifacts"), "Debug", false)

        let clock = ManualTimeProvider()
        let sentinelObserved = TaskCompletionSource[bool](TaskCreationOptions.RunContinuationsAsynchronously)
        let errObserved = TaskCompletionSource[bool](TaskCreationOptions.RunContinuationsAsynchronously)

        let options = ChildProcessOptions(RepoPaths.ResolveDotnetPath())
        options.WorkingDirectory = root
        options.Arguments.Add(fixtureDll)
        options.Arguments.Add("sentinel-and-hang")
        options.Timeout = TimeSpan.FromSeconds(10)
        options.TimeProvider = clock
        options.OnStdoutLine = (line string) -> {
            if line == "SENTINEL_LINE_2" {
                let _ = sentinelObserved.TrySetResult(true)
            }
        }
        options.OnStderrLine = (line string) -> {
            if line == "SENTINEL_ERR" {
                let _ = errObserved.TrySetResult(true)
            }
        }

        await using let running = ChildProcessRunner.Start(options)
        let _ = await sentinelObserved.Task.WaitAsync(TimeSpan.FromSeconds(30))
        let _ = await errObserved.Task.WaitAsync(TimeSpan.FromSeconds(30))

        await TestLiveness.RunDedicated(() -> clock.Advance(TimeSpan.FromSeconds(10)))

        let result = await running.WaitForExitAsync().WaitAsync(TestLiveness.Watchdog)
        Assert.True(result.TimedOut)
        Assert.Equal("SENTINEL_LINE_1\nSENTINEL_LINE_2\n", result.StdoutUtf8)
        Assert.Equal("SENTINEL_ERR\n", result.StderrUtf8)
    }

    @Fact
    public async func PostExitOrphanStderrCallbackThrows_PropagatesExceptionAndKillsOrphan() Task {
        let root = RepoPaths.FindRepoRoot()
        using let temp = TestTempDirectory("child-post-exit-stderr-fault")
        let fixtureDll = await ChildProcessRunnerTests.BuildTestChildFixtureAsync(root, temp.ChildPath("artifacts"), "Debug", false)
        let readyFile = temp.ChildPath("orphan-stderr.ready")
        let triggerFile = temp.ChildPath("orphan-stderr.go")

        let orphanReady = TaskCompletionSource[int32](TaskCreationOptions.RunContinuationsAsynchronously)
        let options = ChildProcessOptions(RepoPaths.ResolveDotnetPath())
        options.WorkingDirectory = root
        options.Arguments.Add(fixtureDll)
        options.Arguments.Add("spawn-orphan-stderr")
        options.Arguments.Add(readyFile)
        options.Arguments.Add(triggerFile)
        options.OnStdoutLine = (line string) -> {
            if line.StartsWith("ORPHAN_PID=", StringComparison.Ordinal) {
                let text = line.Substring("ORPHAN_PID=".Length).Trim()
                if int32.TryParse(text, NumberStyles.Integer, CultureInfo.InvariantCulture, out let pid) {
                    let _ = orphanReady.TrySetResult(pid)
                }
            }
        }
        options.OnStderrLine = (line string) -> {
            if line == "ORPHAN_STDERR_LINE" {
                throw InvalidOperationException("post-exit orphan stderr callback failure")
            }
        }

        var orphanPid = 0
        try {
            await using let running = ChildProcessRunner.Start(options)
            let rootPid = running.ProcessId
            orphanPid = await orphanReady.Task.WaitAsync(TimeSpan.FromSeconds(30))

            let rootExited = await WaitForRootExitAsync(running, TimeSpan.FromSeconds(15))
            Assert.True(rootExited, "Expected root child $rootPid to exit before orphan emits stderr.")
            Assert.True(IsProcessRunning(orphanPid), "Expected orphan $orphanPid to remain alive holding stdout/stderr.")

            // Trigger orphan stderr output AFTER root has already exited.
            File.WriteAllText(triggerFile, "go")

            let ex = await Assert.ThrowsAsync[InvalidOperationException](() ->
                running.WaitForExitAsync()
            ).WaitAsync(TestLiveness.Watchdog)
            Assert.Equal("post-exit orphan stderr callback failure", ex.Message)

            let orphanDead = await WaitForProcessExitAsync(orphanPid, TimeSpan.FromSeconds(10))
            Assert.True(orphanDead, "Expected orphan descendant $orphanPid to be killed after post-exit callback fault.")
        } finally {
            if orphanPid > 0 {
                try {
                    using let proc = Process.GetProcessById(orphanPid)
                    if !proc.HasExited {
                        proc.Kill(true)
                    }
                } catch (Exception) { }
            }
        }
    }

    @Fact
    public async func StartFollowedImmediatelyByDispose_RepeatedlyCompletesCleanlyWithoutStallOrErrors() Task {
        let root = RepoPaths.FindRepoRoot()
        using let temp = TestTempDirectory("child-immediate-dispose")
        let fixtureDll = await ChildProcessRunnerTests.BuildTestChildFixtureAsync(root, temp.ChildPath("artifacts"), "Debug", false)

        for _ in 0 ... 15 {
            let options = ChildProcessOptions(RepoPaths.ResolveDotnetPath())
            options.WorkingDirectory = root
            options.Arguments.Add(fixtureDll)
            options.Arguments.Add("raw-bytes")
            options.StdinBytes = []uint8{1, 2, 3, 4}

            let running = ChildProcessRunner.Start(options)
            await TestLiveness.RunDedicated(() -> running.Dispose()).WaitAsync(TestLiveness.Watchdog)
            let _ = await running.WaitForExitAsync().WaitAsync(TestLiveness.Watchdog)
        }
    }

    @Fact
    public func Win32Structs_HaveExactAbiSizes() {
        let is64 = IntPtr.Size == 8
        Assert.Equal(if is64 { 24 } else { 12 }, ChildProcessRunner.GetWin32SecurityAttributesSize())
        Assert.Equal(if is64 { 104 } else { 68 }, ChildProcessRunner.GetWin32StartupInfoWSize())
        Assert.Equal(if is64 { 112 } else { 72 }, ChildProcessRunner.GetWin32StartupInfoExWSize())
        Assert.Equal(if is64 { 24 } else { 16 }, ChildProcessRunner.GetWin32ProcessInformationSize())
        Assert.Equal(if is64 { 144 } else { 112 }, ChildProcessRunner.GetWin32JobObjectExtendedLimitInfoSize())
    }

    @Fact
    public func WindowsCommandLine_QuotesArgumentsAndBuildsSortedUnicodeEnvironmentBlock() {
        let args = List[string]{
            "plain",
            "",
            "has space",
            "quote\"inside",
            "trailing\\slash\\",
            "slash-before-quote\\\"end",
            "a\\b c\\"
        }
        let cmdLine = WindowsCommandLine.BuildCommandLine("C:\\Program Files\\dotnet\\dotnet.exe", args)
        let expected =
            "\"C:\\Program Files\\dotnet\\dotnet.exe\" " +
            "plain " +
            "\"\" " +
            "\"has space\" " +
            "\"quote\\\"inside\" " +
            "trailing\\slash\\ " +
            "\"slash-before-quote\\\\\\\"end\" " +
            "\"a\\b c\\\\\""
        Assert.Equal(expected, cmdLine)

        let env = Dictionary[string, string](StringComparer.OrdinalIgnoreCase)
        env["Z_KEY"] = "last"
        env["a_key"] = "first"
        env["M_KEY"] = "middle=value"
        let block = WindowsCommandLine.BuildUnicodeEnvironmentBlock(env)
        Assert.Equal("a_key=first\0M_KEY=middle=value\0Z_KEY=last\0\0", block)

        let emptyBlock = WindowsCommandLine.BuildUnicodeEnvironmentBlock(Dictionary[string, string]())
        Assert.Equal("\0\0", emptyBlock)
    }

    @Fact
    public async func EchoStdin_RoundTripsBinaryBytesAndCleanEof() Task {
        let root = RepoPaths.FindRepoRoot()
        using let temp = TestTempDirectory("child-echo-stdin-binary")
        let fixtureDll = await ChildProcessRunnerTests.BuildTestChildFixtureAsync(root, temp.ChildPath("artifacts"), "Debug", false)

        let payload = []uint8{0x00, 0x01, 0xFF, 0x0D, 0x0A, 0x0D, 0x0A, 0x80, 0xC0, 0xFE, 0x42, 0x00}
        let options = ChildProcessOptions(RepoPaths.ResolveDotnetPath())
        options.WorkingDirectory = root
        options.Arguments.Add(fixtureDll)
        options.Arguments.Add("echo-stdin")
        options.StdinBytes = payload

        let result = await ChildProcessRunner.RunAsync(options).WaitAsync(TimeSpan.FromSeconds(30))

        Assert.Equal(0, result.ExitCode)
        Assert.False(result.TimedOut)
        Assert.Equal(payload, result.StdoutBytes)
        Assert.Empty(result.StderrBytes)
    }

    @Fact
    public async func EchoStdin_RoundTripsLarge256KiBPayloadWithoutDeadlock() Task {
        let root = RepoPaths.FindRepoRoot()
        using let temp = TestTempDirectory("child-echo-stdin-large")
        let fixtureDll = await ChildProcessRunnerTests.BuildTestChildFixtureAsync(root, temp.ChildPath("artifacts"), "Debug", false)

        let payload = [256 * 1024]uint8
        for i in 0 ... payload.Length {
            payload[i] = uint8((i * 31 + 7) & 0xFF)
        }

        let options = ChildProcessOptions(RepoPaths.ResolveDotnetPath())
        options.WorkingDirectory = root
        options.Arguments.Add(fixtureDll)
        options.Arguments.Add("echo-stdin")
        options.StdinBytes = payload

        let result = await ChildProcessRunner.RunAsync(options).WaitAsync(TimeSpan.FromSeconds(30))

        Assert.Equal(0, result.ExitCode)
        Assert.False(result.TimedOut)
        Assert.Equal(payload, result.StdoutBytes)
        Assert.Empty(result.StderrBytes)
    }

    @Fact
    public async func EchoStdin_EmptyAndNullStdin_DeliversImmediateEof() Task {
        let root = RepoPaths.FindRepoRoot()
        using let temp = TestTempDirectory("child-echo-stdin-eof")
        let fixtureDll = await ChildProcessRunnerTests.BuildTestChildFixtureAsync(root, temp.ChildPath("artifacts"), "Debug", false)

        let emptyOptions = ChildProcessOptions(RepoPaths.ResolveDotnetPath())
        emptyOptions.WorkingDirectory = root
        emptyOptions.Arguments.Add(fixtureDll)
        emptyOptions.Arguments.Add("echo-stdin")
        emptyOptions.StdinBytes = []uint8{}

        let emptyResult = await ChildProcessRunner.RunAsync(emptyOptions).WaitAsync(TestLiveness.Watchdog)
        Assert.Equal(0, emptyResult.ExitCode)
        Assert.False(emptyResult.TimedOut)
        Assert.Empty(emptyResult.StdoutBytes)
        Assert.Empty(emptyResult.StderrBytes)

        let nullOptions = ChildProcessOptions(RepoPaths.ResolveDotnetPath())
        nullOptions.WorkingDirectory = root
        nullOptions.Arguments.Add(fixtureDll)
        nullOptions.Arguments.Add("echo-stdin")
        nullOptions.StdinBytes = nil

        let nullResult = await ChildProcessRunner.RunAsync(nullOptions).WaitAsync(TestLiveness.Watchdog)
        Assert.Equal(0, nullResult.ExitCode)
        Assert.False(nullResult.TimedOut)
        Assert.Empty(nullResult.StdoutBytes)
        Assert.Empty(nullResult.StderrBytes)
    }

    @OsFact(TestOs.Linux, "Verifying zero leftover /proc/<pid> zombie after Dispose inspects Linux /proc.")
    public async func Dispose_ReapsUnixChildCleanlyLeavingNoZombieInProc() Task {
        let options = ChildProcessOptions("/bin/sh")
        options.Arguments.Add("-c")
        options.Arguments.Add("exit 0")

        var childPid = 0
        {
            let running = ChildProcessRunner.Start(options)
            childPid = running.ProcessId
            try {
                let result = await running.WaitForExitAsync().WaitAsync(TestLiveness.Watchdog)
                Assert.Equal(0, result.ExitCode)
                Assert.False(result.TimedOut)
                // Before Dispose(), leader PID stays reserved (zombie in /proc) so PGID cannot be recycled.
                Assert.True(Directory.Exists("/proc/$childPid"))
            } finally {
                await TestLiveness.RunDedicated(() -> running.Dispose()).WaitAsync(TestLiveness.Watchdog)
            }
        }

        // After Dispose(), waitpid has reaped the leader zombie completely.
        Assert.False(Directory.Exists("/proc/$childPid"), "Expected /proc/$childPid to be reaped after Dispose().")
    }

    @OsFact(TestOs.Unix, "Detached stdio-redirected descendant cleanup on Dispose uses Unix process groups and /bin/sh.")
    public async func RunAsync_NormalExitWithDetachedStdioDescendant_CleansUpDescendantOnDispose() Task {
        let options = ChildProcessOptions("/bin/sh")
        options.Arguments.Add("-c")
        options.Arguments.Add("/bin/sleep 600 </dev/null >/dev/null 2>&1 & echo $!")

        let result = await ChildProcessRunner.RunAsync(options).WaitAsync(TestLiveness.Watchdog)

        Assert.Equal(0, result.ExitCode)
        Assert.False(result.TimedOut)

        let pidText = result.StdoutUtf8.Trim()
        Assert.True(int32.TryParse(pidText, NumberStyles.Integer, CultureInfo.InvariantCulture, out let detachedPid), "Expected detached PID, got '$pidText'.")

        try {
            let detachedDead = await WaitForProcessExitAsync(detachedPid, TimeSpan.FromSeconds(10))
            Assert.True(detachedDead, "Expected detached descendant $detachedPid to be killed when RunAsync disposed the runner.")
        } finally {
            try {
                using let proc = Process.GetProcessById(detachedPid)
                if !proc.HasExited {
                    proc.Kill(true)
                }
            } catch (Exception) { }
        }
    }

    @OsFact(TestOs.Unix, "Process-group containment of cleared-environment (env -i) descendants uses posix_spawnp/kill(-pgid) on Unix.")
    public async func ClearedEnvironmentOrphanDescendant_KilledByProcessGroupOnTimeout() Task {
        let clock = ManualTimeProvider()
        let orphanReady = TaskCompletionSource[int32](TaskCreationOptions.RunContinuationsAsynchronously)

        // Root shell spawns a sleep descendant with `env -i` (completely stripping GALAXY_TEST_CHILD_RUN_ID)
        // holding inherited stdout/stderr pipes open, prints its PID, and exits immediately.
        let options = ChildProcessOptions("/bin/sh")
        options.Arguments.Add("-c")
        options.Arguments.Add("env -i /bin/sleep 600 & echo ORPHAN_PID=$!")
        options.Timeout = TimeSpan.FromSeconds(10)
        options.TimeProvider = clock
        options.OnStdoutLine = (line string) -> {
            if line.StartsWith("ORPHAN_PID=", StringComparison.Ordinal) {
                let text = line.Substring("ORPHAN_PID=".Length).Trim()
                if int32.TryParse(text, NumberStyles.Integer, CultureInfo.InvariantCulture, out let pid) {
                    let _ = orphanReady.TrySetResult(pid)
                }
            }
        }

        var orphanPid = 0
        try {
            await using let running = ChildProcessRunner.Start(options)
            let rootPid = running.ProcessId
            orphanPid = await orphanReady.Task.WaitAsync(TestLiveness.Watchdog)

            let rootExited = await WaitForRootExitAsync(running, TimeSpan.FromSeconds(15))
            Assert.True(rootExited, "Expected root /bin/sh process $rootPid to exit immediately.")
            Assert.True(IsProcessRunning(orphanPid), "Expected cleared-env orphan $orphanPid to remain alive holding pipes.")

            await TestLiveness.RunDedicated(() -> clock.Advance(TimeSpan.FromSeconds(10)))

            let result = await running.WaitForExitAsync().WaitAsync(TestLiveness.Watchdog)
            Assert.True(result.TimedOut)

            let orphanDead = await WaitForProcessExitAsync(orphanPid, TimeSpan.FromSeconds(10))
            Assert.True(orphanDead, "Expected cleared-env orphan $orphanPid to be killed by process-group SIGKILL.")
        } finally {
            if orphanPid > 0 {
                try {
                    using let proc = Process.GetProcessById(orphanPid)
                    if !proc.HasExited {
                        proc.Kill(true)
                    }
                } catch (Exception) { }
            }
        }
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

        let diagnostics = ChildClockDiagnostics(options)
        await using let running = ChildProcessRunner.Start(options)
        let grandchildPid = await diagnostics.WaitAsync("grandchild PID stdout readiness", grandchildReady.Task,
            TimeSpan.FromSeconds(30))
        let childPid = running.ProcessId

        Assert.True(IsProcessRunning(childPid), "Expected child process $childPid to be running before timeout.")
        Assert.True(IsProcessRunning(grandchildPid), "Expected grandchild process $grandchildPid to be running before timeout.")

        // Advance the controllable clock past the runner's timeout (no wall-clock wait).
        await TestLiveness.RunDedicated(() -> clock.Advance(TimeSpan.FromSeconds(30)))

        let result = await diagnostics.WaitAsync("child exit and pipe drain after timeout clock advance",
            running.WaitForExitAsync(), TestLiveness.Watchdog)
        Assert.True(result.TimedOut)

        let grandchildExit = Stopwatch.StartNew()
        let grandchildDead = await WaitForProcessExitAsync(grandchildPid, TimeSpan.FromSeconds(10))
        Assert.True(grandchildDead, diagnostics.Describe("grandchild $grandchildPid exit after tree kill", grandchildExit.Elapsed))
    }

    @Fact
    public async func ChildClockTimeoutIdentifiesPhaseAndIncludesBoundedOutputTails() Task {
        let options = ChildProcessOptions("unused")
        var ready = false
        options.OnStdoutLine = line -> { ready = line == "WAITING" }
        let diagnostics = ChildClockDiagnostics(options)
        options.OnStdoutLine!!("discard this prefix" + "".PadLeft(2048, 'x'))
        options.OnStdoutLine!!("WAITING")
        options.OnStderrLine!!("fixture stderr")
        Assert.True(ready)

        let pending = TaskCompletionSource[bool](TaskCreationOptions.RunContinuationsAsynchronously)
        let error = await Assert.ThrowsAsync[TimeoutException](async () -> {
            let _ = await diagnostics.WaitAsync("fixture readiness", pending.Task, TimeSpan.Zero)
        })
        Assert.Contains("fixture readiness", error.Message, StringComparison.Ordinal)
        Assert.Contains("elapsed=", error.Message, StringComparison.Ordinal)
        Assert.Contains("WAITING", error.Message, StringComparison.Ordinal)
        Assert.Contains("fixture stderr", error.Message, StringComparison.Ordinal)
        Assert.DoesNotContain("discard this prefix", error.Message, StringComparison.Ordinal)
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
        if OperatingSystem.IsLinux() {
            let statPath = "/proc/$pid/stat"
            if !File.Exists(statPath) {
                return false
            }
            try {
                let stat = File.ReadAllText(statPath)
                let closeParen = stat.LastIndexOf(')')
                if closeParen >= 0 && closeParen + 2 < stat.Length {
                    let stateChar = stat[closeParen + 2]
                    if stateChar == 'Z' || stateChar == 'X' || stateChar == 'x' {
                        return false
                    }
                }
            } catch (Exception) {
                return false
            }
        }
        try {
            using let proc = Process.GetProcessById(pid)
            return !proc.HasExited
        } catch (ArgumentException) {
            return false
        } catch (InvalidOperationException) {
            return false
        }
    }

    private async func WaitForRootExitAsync(running RunningChildProcess, maxWait TimeSpan) Task[bool] {
        let deadline = Stopwatch.StartNew()
        while deadline.Elapsed < maxWait {
            if running.HasRootExited {
                return true
            }
            await Task.Delay(25)
        }
        return running.HasRootExited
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

internal class ChildClockDiagnostics {
    private const TailLimit int32 = 2048
    private var stdout string = ""
    private var stderr string = ""

    internal init(options ChildProcessOptions) {
        let onStdout = options.OnStdoutLine
        options.OnStdoutLine = line -> {
            Volatile.Write(ref stdout, AppendTail(stdout, line))
            onStdout?.Invoke(line)
        }
        let onStderr = options.OnStderrLine
        options.OnStderrLine = line -> {
            Volatile.Write(ref stderr, AppendTail(stderr, line))
            onStderr?.Invoke(line)
        }
    }

    internal async func WaitAsync[T](phase string, task Task[T], bound TimeSpan) Task[T] {
        let watch = Stopwatch.StartNew()
        try {
            return await task.WaitAsync(bound)
        } catch (error TimeoutException) {
            throw TimeoutException(Describe("$phase (limit $bound)", watch.Elapsed), error)
        }
    }

    internal func Describe(phase string, elapsed TimeSpan) string ->
        "$phase; elapsed=$elapsed\nchild stdout tail:\n${Volatile.Read(in stdout)}\nchild stderr tail:\n${Volatile.Read(in stderr)}"

    private func AppendTail(previous string, line string) string {
        let text = previous + line + "\n"
        return text.Substring(Math.Max(0, text.Length - TailLimit))
    }
}
