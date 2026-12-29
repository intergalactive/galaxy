package Galaxy.Base.Tests

import Galaxy.Base.Processes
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
import Xunit.Abstractions

public class ChildProcessRunnerTests {
    private let output ITestOutputHelper

    public init(output ITestOutputHelper) {
        this.output = output
    }

    @Fact
    public async func RawBytes_PreservesExactStdoutAndStderrBytes() Task {
        let root = RepoPaths.FindRepoRoot()
        let fixtureDll = ChildFixtureDll()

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
        let fixtureDll = ChildFixtureDll()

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
        let fixtureDll = ChildFixtureDll()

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
        let fixtureDll = ChildFixtureDll()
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

        let diagnostics = ChildClockDiagnostics(options, output)
        var orphanPid = 0
        try {
            await using let running = diagnostics.Attach(ChildProcessRunner.Start(options))
            let rootPid = running.ProcessId
            orphanPid = await diagnostics.WaitAsync("orphan PID stdout readiness", orphanReady.Task, TimeSpan.FromSeconds(30))

            let rootExit = Stopwatch.StartNew()
            let rootExited = await WaitForRootExitAsync(running, TimeSpan.FromSeconds(15))
            Assert.True(rootExited, diagnostics.Describe("root child $rootPid exit after spawning orphan", rootExit.Elapsed))
            Assert.True(IsProcessRunning(orphanPid), "Expected orphan descendant $orphanPid to remain running holding pipes.")
            Assert.False(running.IsCompleted, "Runner should still wait for inherited stdout/stderr pipes to close.")

            // Advance the controllable clock past timeout while only the orphan holds pipes open.
            await diagnostics.AdvanceAsync(clock, TimeSpan.FromSeconds(15), TestLiveness.Watchdog)

            let result = await diagnostics.WaitAsync("runner timeout and pipe drain after clock advance",
                running.WaitForExitAsync(), TestLiveness.Watchdog)
            Assert.True(result.TimedOut)

            let orphanExit = Stopwatch.StartNew()
            let orphanDead = await WaitForProcessExitAsync(orphanPid, TimeSpan.FromSeconds(10))
            Assert.True(orphanDead, diagnostics.Describe("orphan descendant $orphanPid exit after timeout kill", orphanExit.Elapsed))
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
        let fixtureDll = ChildFixtureDll()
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

        let diagnostics = ChildClockDiagnostics(options, output)
        var orphanPid = 0
        try {
            await using let running = diagnostics.Attach(ChildProcessRunner.Start(options))
            let rootPid = running.ProcessId
            orphanPid = await diagnostics.WaitAsync("orphan PID stdout readiness", orphanReady.Task, TimeSpan.FromSeconds(30))

            let rootExit = Stopwatch.StartNew()
            let rootExited = await WaitForRootExitAsync(running, TimeSpan.FromSeconds(15))
            Assert.True(rootExited, diagnostics.Describe("root child $rootPid exit after spawning orphan", rootExit.Elapsed))
            Assert.True(IsProcessRunning(orphanPid), "Expected orphan descendant $orphanPid to remain running holding stdin/pipes.")

            await diagnostics.AdvanceAsync(clock, TimeSpan.FromSeconds(15), TestLiveness.Watchdog)

            let result = await diagnostics.WaitAsync("runner timeout and pipe drain after clock advance",
                running.WaitForExitAsync(), TestLiveness.Watchdog)
            Assert.True(result.TimedOut)

            let orphanExit = Stopwatch.StartNew()
            let orphanDead = await WaitForProcessExitAsync(orphanPid, TimeSpan.FromSeconds(10))
            Assert.True(orphanDead, diagnostics.Describe("orphan descendant $orphanPid exit after timeout kill", orphanExit.Elapsed))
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
        let fixtureDll = ChildFixtureDll()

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
        let fixtureDll = ChildFixtureDll()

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

        let diagnostics = ChildClockDiagnostics(options, output)
        await using let running = diagnostics.Attach(ChildProcessRunner.Start(options))
        let _ = await diagnostics.WaitAsync("stdout sentinel readiness", sentinelObserved.Task, TimeSpan.FromSeconds(30))
        let _ = await diagnostics.WaitAsync("stderr sentinel readiness", errObserved.Task, TimeSpan.FromSeconds(30))

        await diagnostics.AdvanceAsync(clock, TimeSpan.FromSeconds(10), TestLiveness.Watchdog)

        let result = await diagnostics.WaitAsync("runner timeout and pipe drain after clock advance",
            running.WaitForExitAsync(), TestLiveness.Watchdog)
        Assert.True(result.TimedOut)
        Assert.Equal("SENTINEL_LINE_1\nSENTINEL_LINE_2\n", result.StdoutUtf8)
        Assert.Equal("SENTINEL_ERR\n", result.StderrUtf8)
    }

    @Fact
    public async func PostExitOrphanStderrCallbackThrows_PropagatesExceptionAndKillsOrphan() Task {
        let root = RepoPaths.FindRepoRoot()
        using let temp = TestTempDirectory("child-post-exit-stderr-fault")
        let fixtureDll = ChildFixtureDll()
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

        let diagnostics = ChildClockDiagnostics(options, output)
        var orphanPid = 0
        try {
            await using let running = diagnostics.Attach(ChildProcessRunner.Start(options))
            let rootPid = running.ProcessId
            orphanPid = await diagnostics.WaitAsync("orphan PID stdout readiness", orphanReady.Task, TimeSpan.FromSeconds(30))

            let rootExit = Stopwatch.StartNew()
            let rootExited = await WaitForRootExitAsync(running, TimeSpan.FromSeconds(15))
            Assert.True(rootExited, diagnostics.Describe("root child $rootPid exit before orphan stderr", rootExit.Elapsed))
            Assert.True(IsProcessRunning(orphanPid), "Expected orphan $orphanPid to remain alive holding stdout/stderr.")

            // Trigger orphan stderr output AFTER root has already exited.
            File.WriteAllText(triggerFile, "go")

            let ex = await diagnostics.WaitAsync("callback fault propagation after orphan stderr",
                Assert.ThrowsAsync[InvalidOperationException](() -> running.WaitForExitAsync()), TestLiveness.Watchdog)
            Assert.Equal("post-exit orphan stderr callback failure", ex.Message)

            let orphanExit = Stopwatch.StartNew()
            let orphanDead = await WaitForProcessExitAsync(orphanPid, TimeSpan.FromSeconds(10))
            Assert.True(orphanDead, diagnostics.Describe("orphan descendant $orphanPid exit after callback fault", orphanExit.Elapsed))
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
        let fixtureDll = ChildFixtureDll()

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
        let fixtureDll = ChildFixtureDll()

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
        let fixtureDll = ChildFixtureDll()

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
        let fixtureDll = ChildFixtureDll()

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

        let diagnostics = ChildClockDiagnostics(options, output)
        var orphanPid = 0
        try {
            await using let running = diagnostics.Attach(ChildProcessRunner.Start(options))
            let rootPid = running.ProcessId
            orphanPid = await diagnostics.WaitAsync("orphan PID stdout readiness", orphanReady.Task, TestLiveness.Watchdog)

            let rootExit = Stopwatch.StartNew()
            let rootExited = await WaitForRootExitAsync(running, TimeSpan.FromSeconds(15))
            Assert.True(rootExited, diagnostics.Describe("root /bin/sh process $rootPid exit", rootExit.Elapsed))
            Assert.True(IsProcessRunning(orphanPid), "Expected cleared-env orphan $orphanPid to remain alive holding pipes.")

            await diagnostics.AdvanceAsync(clock, TimeSpan.FromSeconds(10), TestLiveness.Watchdog)

            let result = await diagnostics.WaitAsync("runner timeout and pipe drain after clock advance",
                running.WaitForExitAsync(), TestLiveness.Watchdog)
            Assert.True(result.TimedOut)

            let orphanExit = Stopwatch.StartNew()
            let orphanDead = await WaitForProcessExitAsync(orphanPid, TimeSpan.FromSeconds(10))
            Assert.True(orphanDead, diagnostics.Describe("cleared-env orphan $orphanPid exit after process-group SIGKILL", orphanExit.Elapsed))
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
        let fixtureDll = ChildFixtureDll()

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

        let diagnostics = ChildClockDiagnostics(options, output)
        await using let running = diagnostics.Attach(ChildProcessRunner.Start(options))
        let grandchildPid = await diagnostics.WaitAsync("grandchild PID stdout readiness", grandchildReady.Task,
            TimeSpan.FromSeconds(30))
        let childPid = running.ProcessId

        Assert.True(IsProcessRunning(childPid), "Expected child process $childPid to be running before timeout.")
        Assert.True(IsProcessRunning(grandchildPid), "Expected grandchild process $grandchildPid to be running before timeout.")

        // Advance the controllable clock past the runner's timeout (no wall-clock wait).
        await diagnostics.AdvanceAsync(clock, TimeSpan.FromSeconds(30), TestLiveness.Watchdog)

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
        await diagnostics.AdvanceAsync(ManualTimeProvider(), TimeSpan.FromSeconds(60), TestLiveness.Watchdog)

        let pending = TaskCompletionSource[bool](TaskCreationOptions.RunContinuationsAsynchronously)
        let error = await Assert.ThrowsAsync[TimeoutException](async () -> {
            let _ = await diagnostics.WaitAsync("fixture exit after clock advance", pending.Task, TimeSpan.Zero)
        })
        Assert.Contains("Phase 'fixture exit after clock advance (limit 00:00:00)'", error.Message, StringComparison.Ordinal)
        Assert.Contains("elapsed=", error.Message, StringComparison.Ordinal)
        Assert.Contains("sinceClockAdvance=", error.Message, StringComparison.Ordinal)
        Assert.Contains("Environment.ProcessorCount=${Environment.ProcessorCount}", error.Message, StringComparison.Ordinal)
        Assert.Contains("completed phases (newest last):\n  virtual clock advance by 00:01:00", error.Message, StringComparison.Ordinal)
        Assert.Contains("WAITING", error.Message, StringComparison.Ordinal)
        Assert.Contains("fixture stderr", error.Message, StringComparison.Ordinal)
        Assert.DoesNotContain("discard this prefix", error.Message, StringComparison.Ordinal)
    }

    shared {
        private func ChildFixtureDll() string {
            let path = Path.Combine(AppContext.BaseDirectory, "child-fixture", "TestChildFixture.dll")
            Assert.True(File.Exists(path), "Child fixture missing at '$path'; build Galaxy.Base.Tests before running it.")
            return path
        }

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
            let stat = LinuxProcfs.ReadText("/proc/$pid/stat")
            if stat == nil { return false }
            let closeParen = stat.LastIndexOf(')')
            if closeParen >= 0 && closeParen + 2 < stat.Length {
                let stateChar = stat[closeParen + 2]
                if stateChar == 'Z' || stateChar == 'X' || stateChar == 'x' {
                    return false
                }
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
