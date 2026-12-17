package Spike.S3.UnixPty

import Galaxy.Base.Time
import System
import System.Collections.Generic
import System.Diagnostics
import System.IO
import System.Linq
import System.Runtime.CompilerServices
import System.Runtime.InteropServices
import System.Threading
import System.Threading.Tasks

public shared class SpikeS3AcceptanceChecks {
    public func ResolveExecutable(candidates []string) string {
        for candidate in candidates {
            if File.Exists(candidate) {
                return candidate
            }
        }
        throw FileNotFoundException("Could not find any executable among: ${string.Join(", ", candidates)}")
    }

    public func NormalizePtyLines(raw string) []string {
        let normalized = raw.Replace("\r\n", "\n").Replace('\r', '\n')
        return normalized
            .Split('\n', StringSplitOptions.RemoveEmptyEntries)
            .Select(line -> line.Trim())
            .Where(line -> line.Length > 0)
            .ToArray()
    }

    // Verifies @LibraryImport SetLastError, StringMarshalling.Utf8, and ioctl(TIOCSWINSZ/TIOCGWINSZ) round-trip.
    public func VerifyLibraryImportBindings(workingDir string) {
        // 1. Verify SetLastError: true propagates errno via Marshal.GetLastPInvokeError().
        let killRc = UnixPtyNative.Kill(2147483640, 0)
        let killErr = Marshal.GetLastPInvokeError()
        if killRc != -1 || killErr != UnixPtyNative.Esrch {
            throw InvalidOperationException(
                "Expected kill(2147483640, 0) to return -1 with ESRCH (${UnixPtyNative.Esrch}), got rc=$killRc errno=$killErr."
            )
        }

        // 2. Verify StringMarshalling.Utf8 via @LibraryImport realpath.
        let resolved = UnixPtyNative.ResolveRealPath(workingDir)
        if string.IsNullOrWhiteSpace(resolved) || !Directory.Exists(resolved) {
            throw InvalidOperationException("ResolveRealPath('$workingDir') returned invalid path '$resolved'.")
        }

        // 3. Verify posix_openpt/grantpt/unlockpt/ptsname[_r]/ioctl(TIOCSWINSZ -> TIOCGWINSZ) at 120x40.
        let fd = UnixPtyNative.PosixOpenPt(UnixPtyNative.OReadWrite | UnixPtyNative.GetONoCtty())
        if fd < 0 {
            throw InvalidOperationException("posix_openpt failed with errno ${Marshal.GetLastPInvokeError()}.")
        }
        var slaveFd = -1
        try {
            if UnixPtyNative.SetFdCloExec(fd) != 0 {
                throw InvalidOperationException("fcntl(FD_CLOEXEC) failed with errno ${Marshal.GetLastPInvokeError()}.")
            }
            if UnixPtyNative.GrantPt(fd) != 0 {
                throw InvalidOperationException("grantpt failed with errno ${Marshal.GetLastPInvokeError()}.")
            }
            if UnixPtyNative.UnlockPt(fd) != 0 {
                throw InvalidOperationException("unlockpt failed with errno ${Marshal.GetLastPInvokeError()}.")
            }
            let slave = UnixPtyNative.GetSlavePath(fd)
            if !slave.StartsWith("/dev/", StringComparison.Ordinal) {
                throw InvalidOperationException("Expected slave PTY path under /dev/, got '$slave'.")
            }
            slaveFd = UnixPtyNative.OpenPath(slave, UnixPtyNative.OReadWrite | UnixPtyNative.GetONoCtty())
            if slaveFd < 0 {
                throw InvalidOperationException("open('$slave') failed with errno ${Marshal.GetLastPInvokeError()}.")
            }

            var setWs = default(UnixWinSize)
            setWs.Rows = uint16(40)
            setWs.Cols = uint16(120)
            if UnixPtyNative.IoctlWinSize(fd, UnixPtyNative.GetTiocSWinsz(), ref setWs) != 0 {
                throw InvalidOperationException("ioctl(TIOCSWINSZ) failed with errno ${Marshal.GetLastPInvokeError()}.")
            }

            var getWs = default(UnixWinSize)
            if UnixPtyNative.IoctlWinSize(fd, UnixPtyNative.GetTiocGWinsz(), ref getWs) != 0 {
                throw InvalidOperationException("ioctl(TIOCGWINSZ) failed with errno ${Marshal.GetLastPInvokeError()}.")
            }
            if getWs.Rows != uint16(40) || getWs.Cols != uint16(120) {
                throw InvalidOperationException("Expected TIOCGWINSZ 40x120, got ${getWs.Rows}x${getWs.Cols}.")
            }
        } finally {
            if slaveFd >= 0 {
                let _ = UnixPtyNative.Close(slaveFd)
            }
            let _ = UnixPtyNative.Close(fd)
        }
    }

    // Acceptance Test 1: tty prints slave PTY path; stty size prints "40 120"; output streams through master fd.
    public async func VerifyTtyAndSttySizeAsync(workingDir string) Task {
        let sh = ResolveExecutable([]string{"/bin/sh"})
        let streamedChunks = List[string]()
        let chunkLock = Object()

        let options = UnixPtyOptions(sh, workingDir)
        options.Arguments.Add("-c")
        options.Arguments.Add("echo TTY=$(tty); echo SIZE=$(stty size)")
        options.OnOutputChunk = (chunk string) -> {
            lock chunkLock {
                streamedChunks.Add(chunk)
            }
        }

        using let session = UnixPtySession.Start(options)
        let exitStatus = await session.WaitForExitAsync().WaitAsync(TimeSpan.FromSeconds(10))
        let output = await session.ReadAllOutputAsync().WaitAsync(TimeSpan.FromSeconds(10))

        if exitStatus.ExitCode != 0 {
            throw InvalidOperationException("tty/stty command failed with exit code ${exitStatus.ExitCode}. Output:\n$output")
        }

        let lines = NormalizePtyLines(output)
        let expectedTty = "TTY=${session.SlavePath}"
        let expectedSize = "SIZE=40 120"

        if !lines.Contains(expectedTty, StringComparer.Ordinal) {
            throw InvalidOperationException("Expected '$expectedTty' in PTY output, got:\n$output")
        }
        if !lines.Contains(expectedSize, StringComparer.Ordinal) {
            throw InvalidOperationException("Expected '$expectedSize' in PTY output, got:\n$output")
        }

        var totalStreamed = 0
        lock chunkLock {
            for c in streamedChunks {
                totalStreamed += c.Length
            }
        }
        if totalStreamed == 0 {
            throw InvalidOperationException("Expected streamed master-fd output chunks, got 0 characters.")
        }
    }

    public async func VerifyDelayedDescendantOutputAsync(workingDir string) Task {
        using let lease = LinuxSubreaperLease.Acquire()
        let options = UnixPtyOptions("/bin/sh", workingDir)
        // XNU revokes a session leader's controlling terminal on exit. Keep the
        // slave as stdio without making it the controlling terminal in this case.
        options.AcquireControllingTerminal = !OperatingSystem.IsMacOS()
        options.Arguments.Add("-c")
        // The child closes the readiness pipe only after installing its own HUP
        // disposition and attaching stdout to the slave. The root then exits immediately.
        options.Arguments.Add(
            "trap '' HUP; exec 3>&1; " +
            "pid=$( (trap '' HUP; exec 1>&3; sleep 1; echo LATE_DESCENDANT_OUTPUT) & echo $! ); " +
            "echo $" + "pid; exit 0"
        )

        using let session = UnixPtySession.Start(options)
        let status = await session.WaitForExitAsync().WaitAsync(TimeSpan.FromSeconds(5))
        if session.GetCapturedOutputUtf8().Contains("LATE_DESCENDANT_OUTPUT", StringComparison.Ordinal) {
            throw InvalidOperationException("The root must exit before its descendant prints the marker.")
        }
        let output = await session.ReadAllOutputAsync().WaitAsync(TimeSpan.FromSeconds(5))
        let lines = NormalizePtyLines(output)
        if OperatingSystem.IsLinux() && lines.Length > 0 && int32.TryParse(lines[0], out let pid) && pid > 1 {
            let _ = UnixPtyNative.WaitPid(pid, out _, 0)
        }
        if status.ExitCode != 0 || !lines.Contains("LATE_DESCENDANT_OUTPUT", StringComparer.Ordinal) {
            throw InvalidOperationException("Expected descendant output before PTY EOF; root=$status, output:\n$output")
        }
    }

    // Acceptance Test 2: /usr/bin/env prints EXACTLY TERM=dumb, COLUMNS=120, LINES=40; pwd prints explicit cwd.
    public async func VerifyCleanEnvAndExplicitCwdAsync(workingDir string) Task {
        let envBin = ResolveExecutable([]string{"/usr/bin/env", "/bin/env"})
        let pwdBin = ResolveExecutable([]string{"/bin/pwd", "/usr/bin/pwd"})

        // 2a. Exact environment check (direct execve of /usr/bin/env, no shell-added PWD/SHLVL).
        let envOptions = UnixPtyOptions(envBin, workingDir)
        using let envSession = UnixPtySession.Start(envOptions)
        let envExit = await envSession.WaitForExitAsync().WaitAsync(TimeSpan.FromSeconds(10))
        let envOutput = await envSession.ReadAllOutputAsync().WaitAsync(TimeSpan.FromSeconds(10))
        if envExit.ExitCode != 0 {
            throw InvalidOperationException("env exited with ${envExit.ExitCode}. Output:\n$envOutput")
        }

        let envLines = NormalizePtyLines(envOutput)
        Array.Sort(envLines, StringComparer.Ordinal)
        let expected = []string{"COLUMNS=120", "LINES=40", "TERM=dumb"}
        if envLines.Length != expected.Length ||
           envLines[0] != expected[0] ||
           envLines[1] != expected[1] ||
           envLines[2] != expected[2] {
            throw InvalidOperationException(
                "Expected exact env [COLUMNS=120, LINES=40, TERM=dumb], got [${string.Join(", ", envLines)}]."
            )
        }

        // 2b. Explicit working directory check (canonicalized for macOS /var -> /private/var symlink).
        let pwdOptions = UnixPtyOptions(pwdBin, workingDir)
        using let pwdSession = UnixPtySession.Start(pwdOptions)
        let pwdExit = await pwdSession.WaitForExitAsync().WaitAsync(TimeSpan.FromSeconds(10))
        let pwdOutput = await pwdSession.ReadAllOutputAsync().WaitAsync(TimeSpan.FromSeconds(10))
        if pwdExit.ExitCode != 0 {
            throw InvalidOperationException("pwd exited with ${pwdExit.ExitCode}. Output:\n$pwdOutput")
        }

        let pwdLines = NormalizePtyLines(pwdOutput)
        let expectedCwd = UnixPtyNative.ResolveRealPath(workingDir)
        if pwdLines.Length != 1 || pwdLines[0] != expectedCwd {
            throw InvalidOperationException(
                "Expected pwd '$expectedCwd', got '${string.Join(" | ", pwdLines)}'."
            )
        }
    }

    // Acceptance Test 3 (Linux only): child's /proc/<pid>/oom_score_adj > parent's /proc/self/oom_score_adj.
    public async func VerifyLinuxOomScoreAdjAsync(workingDir string) Task {
        if !OperatingSystem.IsLinux() {
            throw PlatformNotSupportedException("Linux-only acceptance check.")
        }

        let sh = ResolveExecutable([]string{"/bin/sh"})
        let parentOom = UnixPtySession.ReadLinuxOomScoreAdj(nil)

        // Verify both from inside child (/proc/self/oom_score_adj) and externally (/proc/<pid>/oom_score_adj).
        let options = UnixPtyOptions(sh, workingDir)
        options.Arguments.Add("-c")
        options.Arguments.Add("cat /proc/self/oom_score_adj; echo READY; sleep 30")

        using let session = UnixPtySession.Start(options)
        let outputSoFar = await session.WaitForOutputAsync("READY", TimeSpan.FromSeconds(5))
        let externalChildOom = UnixPtySession.ReadLinuxOomScoreAdj(session.ProcessId)
        let _ = await session.TeardownAsync(TimeSpan.FromMilliseconds(100))

        let lines = NormalizePtyLines(outputSoFar)
        if lines.Length < 1 || !int32.TryParse(lines[0], out let selfReportedOom) {
            throw InvalidOperationException("Could not parse child /proc/self/oom_score_adj from:\n$outputSoFar")
        }

        if selfReportedOom <= parentOom {
            throw InvalidOperationException(
                "Child /proc/self/oom_score_adj ($selfReportedOom) was not strictly greater than parent ($parentOom)."
            )
        }
        if externalChildOom <= parentOom {
            throw InvalidOperationException(
                "Child /proc/${session.ProcessId}/oom_score_adj ($externalChildOom) was not strictly greater than parent ($parentOom)."
            )
        }
    }

    // Acceptance Test 4: writing \x03 (Ctrl-C / ETX) to PTY master interrupts the foreground job.
    public async func VerifyCtrlCInterruptsForegroundJobAsync(workingDir string) Task {
        let sh = ResolveExecutable([]string{"/bin/sh"})
        let options = UnixPtyOptions(sh, workingDir)
        options.Arguments.Add("-c")
        options.Arguments.Add("echo READY_FOR_CTRL_C; exec sleep 60")

        using let session = UnixPtySession.Start(options)
        let _ = await session.WaitForOutputAsync("READY_FOR_CTRL_C", TimeSpan.FromSeconds(5))

        // Send ETX (Ctrl-C) through PTY master.
        session.WriteToMaster([]uint8{uint8(0x03)})

        using let cts = CancellationTokenSource(TimeSpan.FromSeconds(5))
        let exitStatus = await session.WaitForExitAsync(cts.Token)

        if !exitStatus.TerminatedBySignal || exitStatus.Signal != UnixPtyNative.SigInt {
            throw InvalidOperationException(
                "Expected foreground job to terminate via SIGINT (2) after Ctrl-C, got " +
                "TerminatedBySignal=${exitStatus.TerminatedBySignal}, Signal=${exitStatus.Signal}, ExitCode=${exitStatus.ExitCode}."
            )
        }
    }

    // Use exec so the root is signaled directly, not a shell returning its child's exit code.
    // Send teardown -> advance injected clock by 5 s -> SIGKILL fires -> every descendant dead, zero zombies.
    public async func VerifyGracefulThenForcedTeardownWithClockAsync(workingDir string) Task {
        let sh = ResolveExecutable([]string{"/bin/sh"})
        let clock = ManualTimeProvider()

        let options = UnixPtyOptions(sh, workingDir)
        options.TimeProvider = clock
        options.Arguments.Add("-c")
        options.Arguments.Add("trap '' TERM; sleep 600 & sleep 600 & exec sleep 600")

        using let session = UnixPtySession.Start(options)

        // Wait deterministically for the shell to spawn its sleep 600 descendants.
        let observedDescendants = WaitForDescendants(session.ProcessId, 2, TimeSpan.FromSeconds(5))
        if observedDescendants.Length < 1 {
            throw InvalidOperationException(
                "Expected at least 1 descendant under root pid ${session.ProcessId}, found 0."
            )
        }

        let teardownTask = session.TeardownAsync(TimeSpan.FromSeconds(5))

        // Advance clock by 4 seconds (< 5 s grace): process ignores SIGTERM so must remain alive.
        clock.Advance(TimeSpan.FromSeconds(4))
        await Task.Delay(100)
        if teardownTask.IsCompleted || session.HasExited {
            throw InvalidOperationException(
                "Teardown completed before 5 s grace elapsed; SIGTERM-ignoring process should still be alive at +4 s."
            )
        }
        if !ProcessTreeScanner.IsProcessPresent(session.ProcessId) {
            throw InvalidOperationException("Root pid ${session.ProcessId} was not alive during grace window.")
        }

        // Advance remaining 1 second (total 5 s): SIGKILL fires immediately.
        clock.Advance(TimeSpan.FromSeconds(1))

        using let timeoutCts = CancellationTokenSource(TimeSpan.FromSeconds(10))
        let result = await teardownTask.WaitAsync(timeoutCts.Token)

        if !result.ForcedKillSent {
            throw InvalidOperationException("Expected ForcedKillSent=true after 5 s grace expiry.")
        }
        if !result.ExitStatus.TerminatedBySignal || result.ExitStatus.Signal != UnixPtyNative.SigKill {
            throw InvalidOperationException(
                "Expected root to terminate via SIGKILL (9) after forced teardown, got ${result.ExitStatus}."
            )
        }

        // Verify root and EVERY observed/captured descendant is dead and zero zombies remain.
        if ProcessTreeScanner.IsProcessPresent(session.ProcessId) || ProcessTreeScanner.IsZombie(session.ProcessId) {
            throw InvalidOperationException("Root pid ${session.ProcessId} is still present or zombie after forced teardown.")
        }

        let trackedDescendants = List[DescendantEntry]()
        trackedDescendants.AddRange(observedDescendants)
        trackedDescendants.AddRange(result.CapturedDescendants)

        for entry in trackedDescendants {
            if ProcessTreeScanner.MatchesCapturedIdentity(entry) {
                let isZ = ProcessTreeScanner.IsZombie(entry.Pid)
                throw InvalidOperationException(
                    "Descendant pid ${entry.Pid} (start=${entry.StartTimeToken}) is still present after forced teardown (isZombie=$isZ)."
                )
            }
        }
    }

    // Regression check: root exits on SIGTERM while a captured descendant ignores SIGTERM and SIGHUP.
    // Teardown must continue the grace/SIGKILL escalation for surviving descendants independently of root exit.
    public async func VerifySurvivingDescendantKilledWhenRootExitsOnSigtermAsync(workingDir string) Task {
        let sh = ResolveExecutable([]string{"/bin/sh"})
        let clock = ManualTimeProvider()

        let options = UnixPtyOptions(sh, workingDir)
        options.TimeProvider = clock
        options.Arguments.Add("-c")
        options.Arguments.Add("(trap '' TERM HUP; echo DESCENDANT_READY; exec sleep 600) & exec sleep 600")

        using let session = UnixPtySession.Start(options)
        let _ = await session.WaitForOutputAsync("DESCENDANT_READY", TimeSpan.FromSeconds(5))

        let observedDescendants = WaitForDescendants(session.ProcessId, 2, TimeSpan.FromSeconds(5))
        if observedDescendants.Length < 1 {
            throw InvalidOperationException("Expected at least 1 descendant before root SIGTERM teardown.")
        }

        let teardownTask = session.TeardownAsync(TimeSpan.FromSeconds(5))

        // Wait for root to exit on SIGTERM while the SIGTERM/SIGHUP-ignoring background descendant stays alive.
        using let rootExitCts = CancellationTokenSource(TimeSpan.FromSeconds(5))
        let rootStatus = await session.WaitForExitAsync(rootExitCts.Token)
        if !rootStatus.TerminatedBySignal || rootStatus.Signal != UnixPtyNative.SigTerm {
            throw InvalidOperationException("Expected root to exit on SIGTERM (15), got $rootStatus.")
        }

        // Advance clock by 4 seconds (< 5 s grace): teardown must stay pending because descendant survives.
        clock.Advance(TimeSpan.FromSeconds(4))
        await Task.Delay(100)
        if teardownTask.IsCompleted {
            throw InvalidOperationException("Teardown completed early while SIGTERM-ignoring descendant was still alive.")
        }

        // Advance remaining 1 second (total 5 s): SIGKILL must fire on surviving descendants.
        clock.Advance(TimeSpan.FromSeconds(1))

        using let finishCts = CancellationTokenSource(TimeSpan.FromSeconds(10))
        let result = await teardownTask.WaitAsync(finishCts.Token)
        if !result.ForcedKillSent || result.GracefulExit {
            throw InvalidOperationException(
                "Expected ForcedKillSent=true and GracefulExit=false when surviving descendant required SIGKILL."
            )
        }

        for entry in observedDescendants {
            if ProcessTreeScanner.MatchesCapturedIdentity(entry) {
                let isZ = ProcessTreeScanner.IsZombie(entry.Pid)
                throw InvalidOperationException(
                    "Surviving descendant pid ${entry.Pid} remained after forced teardown (isZombie=$isZ)."
                )
            }
        }
    }

    // Acceptance Test 6: Child exit status reported ONCE with .NET runtime's SIGCHLD handling active.
    public async func VerifySingleExitReportWithDotNetSigchldActiveAsync(workingDir string) Task {
        let sh = ResolveExecutable([]string{"/bin/sh"})

        // Activate .NET runtime's SIGCHLD handler via Process.Start() BEFORE PTY spawn.
        RunManagedHelperProcess(sh, "echo before-pty")

        var callbackCount = 0
        var callbackExitCode = -1

        let options = UnixPtyOptions(sh, workingDir)
        options.Arguments.Add("-c")
        options.Arguments.Add("echo IN_PTY; sleep 1; exit 42")
        options.OnExit = (st PtyExitStatus) -> {
            let _ = Interlocked.Increment(ref callbackCount)
            Volatile.Write(ref callbackExitCode, st.ExitCode)
        }

        using let session = UnixPtySession.Start(options)

        // Also run a concurrent Process.Start() child WHILE the PTY child is alive and exiting.
        let managedWhileRunning = Task.Run(() -> RunManagedHelperProcess(sh, "echo during-pty"))

        using let cts = CancellationTokenSource(TimeSpan.FromSeconds(10))
        let exitStatus = await session.WaitForExitAsync(cts.Token)
        await managedWhileRunning

        // Run one more Process.Start() AFTER PTY child exit to confirm .NET SIGCHLD reaper stays healthy.
        RunManagedHelperProcess(sh, "echo after-pty")

        let _ = await session.ReadAllOutputAsync().WaitAsync(TimeSpan.FromSeconds(10))

        if exitStatus.TerminatedBySignal || exitStatus.ExitCode != 42 {
            throw InvalidOperationException(
                "Expected PTY child exit code 42 (not signaled), got $exitStatus."
            )
        }
        if session.ExitReportCount != 1 {
            throw InvalidOperationException("Expected ExitReportCount == 1, got ${session.ExitReportCount}.")
        }
        if Volatile.Read(in callbackCount) != 1 || Volatile.Read(in callbackExitCode) != 42 {
            throw InvalidOperationException(
                "Expected OnExit callback count 1 with code 42, got count=${Volatile.Read(in callbackCount)} code=${Volatile.Read(in callbackExitCode)}."
            )
        }
    }

    private func RunManagedHelperProcess(sh string, script string) {
        let psi = ProcessStartInfo(sh)
        psi.UseShellExecute = false
        psi.RedirectStandardOutput = true
        psi.RedirectStandardError = true
        psi.ArgumentList.Add("-c")
        psi.ArgumentList.Add(script)

        using let proc = Process.Start(psi)
        if proc == nil {
            throw InvalidOperationException("Process.Start failed for '$sh -c $script'.")
        }
        let _ = proc.StandardOutput.ReadToEnd()
        if !proc.WaitForExit(5000) {
            throw TimeoutException("Managed Process.Start child timed out for '$script'.")
        }
        if proc.ExitCode != 0 {
            throw InvalidOperationException("Managed Process.Start child exited with ${proc.ExitCode}.")
        }
    }

    private func WaitForDescendants(rootPid int32, targetCount int32, timeout TimeSpan) []DescendantEntry {
        let sw = Stopwatch.StartNew()
        var best = Array.Empty[DescendantEntry]()
        var firstSeenAtMs int64 = -1L

        while sw.Elapsed < timeout {
            let current = ProcessTreeScanner.CaptureDescendantsDeepestFirst(rootPid)
            if current.Length >= targetCount {
                return current
            }
            if current.Length > best.Length {
                best = current
                if firstSeenAtMs < 0L {
                    firstSeenAtMs = sw.ElapsedMilliseconds
                }
            }
            // If a shell tail-execs the second sleep (leaving 1 background child + root sleep),
            // allow 300ms settle before accepting best >= 1.
            if best.Length >= 1 && firstSeenAtMs >= 0L && (sw.ElapsedMilliseconds - firstSeenAtMs) >= 300L {
                return best
            }
            Thread.Sleep(20)
        }
        return best
    }
}

func Main(args []string) int32 {
    if args.Length == 0 {
        Console.WriteLine("Spike.S3.UnixPty: IsSupported=${UnixPtySession.IsSupported}, IsDynamicCodeSupported=${RuntimeFeature.IsDynamicCodeSupported}")
        return 0
    }

    let command = args[0]
    let workDir = if args.Length >= 2 && !string.IsNullOrWhiteSpace(args[1]) {
        args[1]
    } else {
        Directory.GetCurrentDirectory()
    }

    try {
        switch command {
            case "--runtime-info" {
                Console.WriteLine("IsDynamicCodeSupported=${RuntimeFeature.IsDynamicCodeSupported}")
                return 0
            }
            case "--verify-library-import" {
                SpikeS3AcceptanceChecks.VerifyLibraryImportBindings(workDir)
                Console.WriteLine("PASS:library-import")
                return 0
            }
            case "--verify-tty-stty" {
                SpikeS3AcceptanceChecks.VerifyTtyAndSttySizeAsync(workDir).GetAwaiter().GetResult()
                Console.WriteLine("PASS:tty-stty")
                return 0
            }
            case "--verify-delayed-output" {
                SpikeS3AcceptanceChecks.VerifyDelayedDescendantOutputAsync(workDir).GetAwaiter().GetResult()
                Console.WriteLine("PASS:delayed-output")
                return 0
            }
            case "--verify-env-cwd" {
                SpikeS3AcceptanceChecks.VerifyCleanEnvAndExplicitCwdAsync(workDir).GetAwaiter().GetResult()
                Console.WriteLine("PASS:env-cwd")
                return 0
            }
            case "--verify-oom-score" {
                SpikeS3AcceptanceChecks.VerifyLinuxOomScoreAdjAsync(workDir).GetAwaiter().GetResult()
                Console.WriteLine("PASS:oom-score")
                return 0
            }
            case "--verify-ctrl-c" {
                SpikeS3AcceptanceChecks.VerifyCtrlCInterruptsForegroundJobAsync(workDir).GetAwaiter().GetResult()
                Console.WriteLine("PASS:ctrl-c")
                return 0
            }
            case "--verify-teardown-clock" {
                SpikeS3AcceptanceChecks.VerifyGracefulThenForcedTeardownWithClockAsync(workDir).GetAwaiter().GetResult()
                Console.WriteLine("PASS:teardown-clock")
                return 0
            }
            case "--verify-surviving-descendant" {
                SpikeS3AcceptanceChecks.VerifySurvivingDescendantKilledWhenRootExitsOnSigtermAsync(workDir).GetAwaiter().GetResult()
                Console.WriteLine("PASS:surviving-descendant")
                return 0
            }
            case "--verify-sigchld-once" {
                SpikeS3AcceptanceChecks.VerifySingleExitReportWithDotNetSigchldActiveAsync(workDir).GetAwaiter().GetResult()
                Console.WriteLine("PASS:sigchld-once")
                return 0
            }
            case "--probe-posix-spawn" {
                let res = UnixPtySession.ProbePosixSpawnSetsidControllingTerminal()
                Console.WriteLine("POSIX_SPAWN_PROBE: rc=${res.SpawnReturnCode} ctty=${res.AcquiredControllingTerminal} output=${res.Output}")
                return 0
            }
            default {
                Console.Error.WriteLine("Unknown command: $command")
                return 2
            }
        }
    } catch (ex Exception) {
        Console.Error.WriteLine("FAIL:$command: ${ex.GetType().Name}: ${ex.Message}")
        Console.Error.WriteLine(ex.ToString())
        return 1
    }
}
