package Spike.S3.UnixPty

import Galaxy.Base.Time
import System
import System.Collections.Generic
import System.Diagnostics
import System.IO
import System.Linq
import System.Runtime.CompilerServices
import System.Runtime.InteropServices
import System.Text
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
        let canonicalBase = UnixPtyNative.ResolveRealPath(Path.GetFullPath(workingDir))
        let unicodeName = "s3-café-π-${Guid.NewGuid():N}"
        let canonical = Directory.CreateDirectory(Path.Combine(canonicalBase, unicodeName)).FullName
        let uncanonicalized = "$canonicalBase/./$unicodeName"
        try {
            let resolved = UnixPtyNative.ResolveRealPath(uncanonicalized)
            // Darwin filesystems can return decomposed Unicode spelling.
            if resolved == uncanonicalized || resolved.Normalize() != canonical.Normalize() {
                throw InvalidOperationException("ResolveRealPath('$uncanonicalized') returned '$resolved', expected '$canonical'.")
            }
        } finally {
            Directory.Delete(canonical)
        }

        // 3. Verify atomic O_CLOEXEC on posix_openpt/open plus grantpt/unlockpt/ptsname[_r]/ioctl(TIOCSWINSZ -> TIOCGWINSZ) at 120x40.
        let openFlags = UnixPtyNative.OReadWrite | UnixPtyNative.GetONoCtty() | UnixPtyNative.GetOCloExec()
        let fd = UnixPtyNative.PosixOpenPt(openFlags)
        if fd < 0 {
            throw InvalidOperationException("posix_openpt failed with errno ${Marshal.GetLastPInvokeError()}.")
        }
        var slaveFd = -1
        try {
            let masterFdFlags = UnixPtyNative.GetFdFlags(fd)
            if masterFdFlags < 0 || (masterFdFlags & UnixPtyNative.FdCloExec) == 0 {
                throw InvalidOperationException("Expected atomic FD_CLOEXEC on master PTY fd (flags=$masterFdFlags, errno=${Marshal.GetLastPInvokeError()}).")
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
            slaveFd = UnixPtyNative.OpenPath(slave, openFlags)
            if slaveFd < 0 {
                throw InvalidOperationException("open('$slave') failed with errno ${Marshal.GetLastPInvokeError()}.")
            }
            let slaveFdFlags = UnixPtyNative.GetFdFlags(slaveFd)
            if slaveFdFlags < 0 || (slaveFdFlags & UnixPtyNative.FdCloExec) == 0 {
                throw InvalidOperationException("Expected atomic FD_CLOEXEC on slave PTY fd (flags=$slaveFdFlags, errno=${Marshal.GetLastPInvokeError()}).")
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

    public async func VerifySingleSigtermAsync(workingDir string) Task {
        let options = UnixPtyOptions("/bin/sh", workingDir)
        options.Arguments.Add("-c")
        options.Arguments.Add(
            "trap '' HUP; trap 'echo TERM >> root-term' TERM; " +
            "(trap 'echo TERM >> child-term' TERM; echo CHILD_READY; " +
            "while [ ! -s child-term ]; do :; done; sleep 0.1; exit 0) & " +
            "while [ ! -s root-term ]; do :; done; wait"
        )
        using let session = UnixPtySession.Start(options)
        let _ = await session.WaitForOutputAsync("CHILD_READY", TimeSpan.FromSeconds(5))
        let result = await session.TeardownAsync(TimeSpan.FromSeconds(5)).WaitAsync(TimeSpan.FromSeconds(10))
        if !result.GracefulExit || result.ExitStatus.ExitCode != 0 ||
            File.ReadAllLines(Path.Combine(workingDir, "root-term")).Length != 1 ||
            File.ReadAllLines(Path.Combine(workingDir, "child-term")).Length != 1 {
            throw InvalidOperationException("Expected exactly one SIGTERM per process and a graceful exit, got $result.")
        }
    }

    public async func VerifyLinuxEscapedDescendantAsync(workingDir string) Task {
        let clock = ManualTimeProvider()
        let options = UnixPtyOptions("/bin/bash", workingDir)
        options.TimeProvider = clock
        options.Arguments.Add("-c")
        // Job control gives the background child a different PGID without leaving the session.
        options.Arguments.Add(
            "set -m; trap '' HUP; " +
            "(trap 'echo ESCAPED_TERM; exec sleep 30' TERM; echo ESCAPED_READY; " +
            "while [ ! -f stop ]; do :; done) & " +
            "echo ESCAPED_PID=$!; trap '' TERM; echo ROOT_READY; wait"
        )
        using let session = UnixPtySession.Start(options)
        try {
            let _ = await session.WaitForOutputAsync("ESCAPED_READY", TimeSpan.FromSeconds(5))
            let output = await session.WaitForOutputAsync("ROOT_READY", TimeSpan.FromSeconds(5))
            let pid = ParseTaggedPid(output, "ESCAPED_PID=")
            if !ProcessTreeScanner.TryReadLinuxProcStatFull(
                pid, out _, out _, out let pgid, out _, out let token
            ) || pgid == session.ProcessGroupId {
                throw InvalidOperationException("Expected a live background job outside the root group.")
            }
            if session.TrySignalIdentityLinux(DescendantEntry(pid, 1, "stale"), UnixPtyNative.SigTerm) {
                throw InvalidOperationException("A stale identity was allowed to signal the background job.")
            }

            let teardown = session.TeardownAsync(TimeSpan.FromSeconds(5))
            let _ = await session.WaitForOutputAsync("ESCAPED_TERM", TimeSpan.FromSeconds(5))
            clock.Advance(TimeSpan.FromSeconds(5))
            let result = await teardown.WaitAsync(TimeSpan.FromSeconds(10))
            if !result.ForcedKillSent || ProcessTreeScanner.MatchesCapturedIdentity(DescendantEntry(pid, 1, token)) {
                throw InvalidOperationException("Expected the escaped job to be killed and reaped after grace.")
            }
        } finally {
            File.WriteAllText(Path.Combine(workingDir, "stop"), "")
        }
    }

    public async func VerifyForkBetweenSnapshotAndSignalAsync(workingDir string) Task {
        if !UnixPtySession.LinuxPidFdAvailable() {
            return
        }

        let options = UnixPtyOptions("/bin/sh", workingDir)
        options.Arguments.Add("-c")
        options.Arguments.Add(
            "trap '' HUP; trap 'echo TERM >> root-term' TERM; echo ROOT_READY; " +
            "while [ ! -f fork ]; do :; done; " +
            "(trap 'echo TERM >> gap-term; echo GAP_TERM' TERM; echo GAP_READY; " +
            "while [ ! -f finish ]; do :; done) & " +
            "echo GAP_PID=$!; while [ ! -f finish ]; do :; done; wait"
        )
        options.TimeProvider = ManualTimeProvider()
        options.BeforeInitialTeardownSignal = (session UnixPtySession) -> {
            File.WriteAllText(Path.Combine(workingDir, "fork"), "")
            let _ = session.WaitForOutputAsync("GAP_READY", TimeSpan.FromSeconds(5)).GetAwaiter().GetResult()
        }

        using let session = UnixPtySession.Start(options)
        let _ = await session.WaitForOutputAsync("ROOT_READY", TimeSpan.FromSeconds(5))
        let teardown = session.TeardownAsync(TimeSpan.FromSeconds(5))
        try {
            let _ = await session.WaitForOutputAsync("GAP_TERM", TimeSpan.FromSeconds(5))
            // Keep both handlers installed across several descendant refreshes.
            await Task.Delay(150)
        } finally {
            File.WriteAllText(Path.Combine(workingDir, "finish"), "")
        }
        let result = await teardown.WaitAsync(TimeSpan.FromSeconds(10))
        let pid = ParseTaggedPid(session.GetCapturedOutputUtf8(), "GAP_PID=")
        if !result.GracefulExit || !result.CapturedDescendants.Any(e -> e.Pid == pid) ||
            File.ReadAllLines(Path.Combine(workingDir, "root-term")).Length != 1 ||
            File.ReadAllLines(Path.Combine(workingDir, "gap-term")).Length != 1 {
            throw InvalidOperationException("Expected one SIGTERM to the root and to child $pid forked after the snapshot, got $result.")
        }
    }

    // Regression check: root's SIGTERM handler forks a late child that stays in the original
    // process group and traps SIGTERM to exit cleanly. Teardown must deliver one SIGTERM to the
    // late child without repeating delivery to the root or existing same-group members.
    public async func VerifyLateSameGroupChildReceivesSigtermOnceAsync(workingDir string) Task {
        if !UnixPtySession.LinuxPidFdAvailable() {
            return
        }
        let clock = ManualTimeProvider()
        let options = UnixPtyOptions("/bin/sh", workingDir)
        options.TimeProvider = clock
        options.Arguments.Add("-c")
        options.Arguments.Add(
            "trap '' HUP; " +
            "trap 'echo TERM >> root-term; " +
            "(trap \"echo TERM >> late-term; exit 0\" TERM; " +
            "echo READY > late-ready; " +
            "while [ ! -s late-term ]; do sleep 0.05; done; exit 0) </dev/null >/dev/null 2>&1 & " +
            "echo $! > late-pid; " +
            "while [ ! -s late-ready ]; do sleep 0.02; done; " +
            "exit 0' TERM; " +
            "(trap 'echo TERM >> existing-term; (trap \"\" TERM; sleep 0.25); exit 0' TERM; " +
            "echo EXISTING_READY; " +
            "while [ ! -s existing-term ]; do sleep 0.05; done) & " +
            "echo ROOT_READY; " +
            "while [ ! -s root-term ]; do sleep 0.05; done"
        )
        using let session = UnixPtySession.Start(options)
        let _ = await session.WaitForOutputAsync("EXISTING_READY", TimeSpan.FromSeconds(5))
        let _ = await session.WaitForOutputAsync("ROOT_READY", TimeSpan.FromSeconds(5))

        // Never advance the manual clock: graceful teardown can complete only if the late
        // same-group child actually receives SIGTERM and exits cleanly.
        let result = await session.TeardownAsync(TimeSpan.FromSeconds(5)).WaitAsync(TimeSpan.FromSeconds(10))
        let latePid = int32.Parse(File.ReadAllText(Path.Combine(workingDir, "late-pid")).Trim())
        let rootTerms = File.ReadAllLines(Path.Combine(workingDir, "root-term")).Length
        let existingTerms = File.ReadAllLines(Path.Combine(workingDir, "existing-term")).Length
        let lateTerms = File.ReadAllLines(Path.Combine(workingDir, "late-term")).Length
        if !result.GracefulExit || result.ForcedKillSent || result.ExitStatus.ExitCode != 0 ||
            rootTerms != 1 || existingTerms != 1 || lateTerms != 1 ||
            !result.CapturedDescendants.Any(e -> e.Pid == latePid) {
            throw InvalidOperationException(
                "Expected graceful exit with late child $latePid captured and exactly one SIGTERM each (root=$rootTerms, existing=$existingTerms, late=$lateTerms), got $result."
            )
        }

        // On Linux (with pidfd), verify a late same-group child also receives one identity-bound
        // SIGTERM while the root stays alive waiting for it, without repeating delivery to either.
        if UnixPtySession.LinuxPidFdAvailable() {
            let subDir = Path.Combine(workingDir, "root-waits")
            let _ = Directory.CreateDirectory(subDir)
            let waitClock = ManualTimeProvider()
            let waitOptions = UnixPtyOptions("/bin/sh", subDir)
            waitOptions.TimeProvider = waitClock
            waitOptions.Arguments.Add("-c")
            waitOptions.Arguments.Add(
                "trap '' HUP; " +
                "trap 'echo TERM >> root-term; " +
                "(trap \"echo TERM >> late-term\" TERM; " +
                "echo READY > late-ready; " +
                "while [ ! -f finish ]; do sleep 0.05; done; exit 0) </dev/null >/dev/null 2>&1 & " +
                "while [ ! -s late-ready ]; do sleep 0.02; done; " +
                "wait; exit 0' TERM; " +
                "echo ROOT_READY; " +
                "while [ ! -s root-term ]; do sleep 0.05; done"
            )
            using let waitSession = UnixPtySession.Start(waitOptions)
            let _ = await waitSession.WaitForOutputAsync("ROOT_READY", TimeSpan.FromSeconds(5))
            let waitTeardown = waitSession.TeardownAsync(TimeSpan.FromSeconds(5))
            try {
                let deadline = Stopwatch.StartNew()
                while !File.Exists(Path.Combine(subDir, "late-term")) && deadline.ElapsedMilliseconds < 5000L {
                    await Task.Delay(20)
                }
                // Keep both recipients alive through several scans to expose duplicate sends.
                await Task.Delay(150)
            } finally {
                File.WriteAllText(Path.Combine(subDir, "finish"), "")
            }
            let waitResult = await waitTeardown.WaitAsync(TimeSpan.FromSeconds(10))
            let waitRootTerms = File.ReadAllLines(Path.Combine(subDir, "root-term")).Length
            let waitLateTerms = File.ReadAllLines(Path.Combine(subDir, "late-term")).Length
            if !waitResult.GracefulExit || waitResult.ForcedKillSent || waitResult.ExitStatus.ExitCode != 0 ||
                waitRootTerms != 1 || waitLateTerms != 1 {
                throw InvalidOperationException(
                    "Expected Linux root-waiting late child graceful exit with 1 SIGTERM each (root=$waitRootTerms, late=$waitLateTerms), got $waitResult."
                )
            }

        }

    }

    public async func VerifyFallbackDoesNotRepeatGroupTermAsync(workingDir string) Task {
        let options = UnixPtyOptions("/bin/sh", workingDir)
        options.DisableLinuxPidFd = true
        options.AcquireControllingTerminal = false
        let clock = ManualTimeProvider()
        options.TimeProvider = clock
        options.Arguments.Add("-c")
        options.Arguments.Add(
            "trap '' HUP; trap '" +
            "(trap \"echo TERM > late-term; exit 0\" TERM; touch late-ready; while :; do sleep 0.05; done) & " +
            "while [ ! -f late-ready ]; do sleep 0.02; done; exit 0' TERM; echo ROOT_READY; " +
            "while [ ! -f fork ]; do :; done; " +
            "(trap 'echo TERM >> gap-term; echo GAP_TERM' TERM; echo GAP_READY; " +
            "while [ ! -f finish ]; do :; done) & " +
            "echo GAP_PID=$!; echo DISPATCH_READY; wait"
        )
        options.BeforeInitialTeardownSignal = (session UnixPtySession) -> {
            File.WriteAllText(Path.Combine(workingDir, "fork"), "")
            let _ = session.WaitForOutputAsync("GAP_READY", TimeSpan.FromSeconds(5)).GetAwaiter().GetResult()
            let _ = session.WaitForOutputAsync("DISPATCH_READY", TimeSpan.FromSeconds(5)).GetAwaiter().GetResult()
        }
        using let session = UnixPtySession.Start(options)
        let _ = await session.WaitForOutputAsync("ROOT_READY", TimeSpan.FromSeconds(5))
        let teardown = session.TeardownAsync(TimeSpan.FromSeconds(5))
        var retry = teardown
        var recipient DescendantEntry? = nil
        try {
            let output = await session.WaitForOutputAsync("GAP_TERM", TimeSpan.FromSeconds(5))
            let pid = ParseTaggedPid(output, "GAP_PID=")
            recipient = DescendantEntry(pid, 1, ProcessTreeScanner.TryReadProcessStartTimeToken(pid)!!)
            let _ = await session.WaitForExitAsync().WaitAsync(TimeSpan.FromSeconds(5))
            retry = session.TeardownAsync(TimeSpan.FromSeconds(5))
            await Task.Delay(150)
            if teardown.IsCompleted || retry.IsCompleted {
                throw InvalidOperationException("Teardown finished while the owned recipient was still running.")
            }
        } finally {
            File.WriteAllText(Path.Combine(workingDir, "finish"), "")
        }
        let deadline = Stopwatch.StartNew()
        while ProcessTreeScanner.IsMatchingProcessLive(recipient) && deadline.ElapsedMilliseconds < 5000L {
            await Task.Delay(20)
        }
        await Task.Delay(150)
        if ProcessTreeScanner.IsMatchingProcessLive(recipient) || File.Exists(Path.Combine(workingDir, "late-term")) ||
            teardown.IsCompleted || retry.IsCompleted {
            throw InvalidOperationException("Fallback retried a broadcast or skipped the remaining grace for a late child.")
        }
        clock.Advance(TimeSpan.FromSeconds(5))
        let result = await teardown.WaitAsync(TimeSpan.FromSeconds(10))
        let repeated = await retry.WaitAsync(TimeSpan.FromSeconds(10))
        if (result.GracefulExit && repeated.GracefulExit) ||
            File.ReadAllLines(Path.Combine(workingDir, "gap-term")).Length != 1 {
            throw InvalidOperationException("Fallback did not limit group TERM to one attempt and force cleanup after grace.")
        }
    }

    public async func VerifyGraceSurvivesDescendantHandoffAsync(workingDir string) Task {
        if !UnixPtySession.LinuxPidFdAvailable() {
            return
        }
        let options = UnixPtyOptions("/bin/sh", workingDir)
        options.TimeProvider = ManualTimeProvider()
        options.Arguments.Add("-c")
        options.Arguments.Add(
            "trap '' HUP; trap 'exit 0' TERM; " +
            "(trap ':' TERM; echo HANDOFF_READY; while [ ! -f handoff ]; do :; done; " +
            "(trap 'echo TERM > late-term; exit 0' TERM; echo LATE_READY; while :; do sleep 0.05; done) & " +
            "while [ ! -f parent-exit ]; do :; done) & " +
            "echo HANDOFF_PID=$!; echo ROOT_READY; wait"
        )
        var handedOff = false
        var parent DescendantEntry? = nil
        options.BeforeGraceLivenessCheck = (session UnixPtySession) -> {
            if handedOff {
                return
            }
            handedOff = true
            File.WriteAllText(Path.Combine(workingDir, "handoff"), "")
            let _ = session.WaitForOutputAsync("LATE_READY", TimeSpan.FromSeconds(5)).GetAwaiter().GetResult()
            File.WriteAllText(Path.Combine(workingDir, "parent-exit"), "")
            let deadline = Stopwatch.StartNew()
            while ProcessTreeScanner.IsMatchingProcessLive(parent!!) && deadline.ElapsedMilliseconds < 5000L {
                Thread.Sleep(10)
            }
            if ProcessTreeScanner.IsMatchingProcessLive(parent!!) {
                throw TimeoutException("The owning test parent did not finish its handoff.")
            }
        }
        using let session = UnixPtySession.Start(options)
        let _ = await session.WaitForOutputAsync("HANDOFF_READY", TimeSpan.FromSeconds(5))
        let output = await session.WaitForOutputAsync("ROOT_READY", TimeSpan.FromSeconds(5))
        let pid = ParseTaggedPid(output, "HANDOFF_PID=")
        parent = DescendantEntry(pid, 1, ProcessTreeScanner.TryReadProcessStartTimeToken(pid)!!)
        let result = await session.TeardownAsync(TimeSpan.FromSeconds(5)).WaitAsync(TimeSpan.FromSeconds(10))
        if !handedOff || !result.GracefulExit || result.ForcedKillSent ||
            !File.Exists(Path.Combine(workingDir, "late-term")) {
            throw InvalidOperationException("A descendant discovered at the graceful handoff did not get TERM before force.")
        }
    }

    // Regression check: when a job escapes the root's process group on macOS (or Linux without
    // pidfd), teardown refuses to signal an unreserved numeric PID, keeps the root reservation,
    // and surfaces PtyCleanupException instead of returning normally with owned jobs still running.
    public async func VerifyEscapedDescendantSurfacesCleanupFailureAsync(workingDir string) Task {
        let clock = ManualTimeProvider()
        let options = UnixPtyOptions("/bin/bash", workingDir)
        options.TimeProvider = clock
        if OperatingSystem.IsLinux() {
            options.DisableLinuxPidFd = true
        }
        options.Arguments.Add("-c")
        options.Arguments.Add(
            "set -m; trap '' HUP TTOU TTIN; " +
            "(trap 'while [ ! -f stop ]; do sleep 0.05; done; exit 0' TERM; " +
            "echo READY > escaped-ready; " +
            "while [ ! -f stop ]; do sleep 0.05; done) </dev/null >/dev/null 2>&1 & " +
            "echo ESCAPED_PID=$!; " +
            "while [ ! -s escaped-ready ]; do sleep 0.02; done; " +
            "trap '' TERM; echo ROOT_READY; " +
            "while [ ! -f stop ] && [ ! -f exit-root ]; do sleep 0.05; done; exit 37"
        )
        let stopFile = Path.Combine(workingDir, "stop")
        var escapedEntry DescendantEntry? = nil
        using let session = UnixPtySession.Start(options)
        try {
            let output = await session.WaitForOutputAsync("ROOT_READY", TimeSpan.FromSeconds(5))
            let pid = ParseTaggedPid(output, "ESCAPED_PID=")
            if !ProcessTreeScanner.TryReadProcessGroupAndStartTime(
                pid, out let pgid, out let isZombie, out let token
            ) || isZombie || pgid == session.ProcessGroupId {
                throw InvalidOperationException(
                    "Expected a live background job outside root PGID ${session.ProcessGroupId}, got pid=$pid pgid=$pgid zombie=$isZombie."
                )
            }
            let entry = DescendantEntry(pid, 1, token)
            escapedEntry = entry

            if OperatingSystem.IsMacOS() {
                // With no initial root ancestry, only the session lookup can find
                // this surviving job: it shares the SID, but not the original PGID.
                File.WriteAllText(Path.Combine(workingDir, "exit-root"), "")
                let exited = await session.WaitForExitAsync().WaitAsync(TimeSpan.FromSeconds(5))
                if exited.ExitCode != 37 || !ProcessTreeScanner.IsMatchingProcessLive(entry) {
                    throw InvalidOperationException("Expected the Darwin root to exit while its other-group job stayed alive.")
                }
            }
            let teardown = session.TeardownAsync(TimeSpan.FromSeconds(5))
            clock.Advance(TimeSpan.FromSeconds(5))

            var caught PtyCleanupException? = nil
            try {
                let _ = await teardown.WaitAsync(TimeSpan.FromSeconds(15))
            } catch (ex PtyCleanupException) {
                caught = ex
            }

            if caught == nil {
                throw InvalidOperationException(
                    "Expected PtyCleanupException when escaped job $pid survives without pidfd, but TeardownAsync returned normally."
                )
            }
            if !caught.SurvivingDescendants.Any(e -> e.Pid == pid && e.StartTimeToken == token) {
                throw InvalidOperationException(
                    "Expected surviving descendant $pid ($token) in PtyCleanupException, got: ${caught.Message}"
                )
            }
            if OperatingSystem.IsMacOS() {
                if caught.ExitStatus.ExitCode != 37 {
                    throw InvalidOperationException("Cleanup failure changed the Darwin root's observed status.")
                }
            } else if !caught.ExitStatus.TerminatedBySignal || caught.ExitStatus.Signal != UnixPtyNative.SigKill {
                throw InvalidOperationException(
                    "Expected root to terminate via SIGKILL before cleanup failure was surfaced, got ${caught.ExitStatus}."
                )
            }
            if !session.HasExited || !ProcessTreeScanner.IsProcessPresent(session.ProcessId) {
                throw InvalidOperationException(
                    "Expected root ${session.ProcessId} to have exited while keeping its reservation intact until survivors exit or Dispose."
                )
            }
            if !ProcessTreeScanner.IsMatchingProcessLive(entry) {
                throw InvalidOperationException("Expected escaped job $pid to still be running when cleanup failure was surfaced.")
            }

            // Release the escaped job cleanly and confirm a retry finishes cleanup and releases the root reservation.
            File.WriteAllText(stopFile, "")
            let sw = Stopwatch.StartNew()
            while ProcessTreeScanner.IsMatchingProcessLive(entry) && sw.ElapsedMilliseconds < 5000L {
                await Task.Delay(20)
            }
            if ProcessTreeScanner.IsMatchingProcessLive(entry) {
                throw TimeoutException("Escaped test job $pid did not exit after stop file was written.")
            }

            let retry = await session.TeardownAsync(TimeSpan.Zero).WaitAsync(TimeSpan.FromSeconds(10))
            if ProcessTreeScanner.IsProcessPresent(session.ProcessId) || ProcessTreeScanner.MatchesCapturedIdentity(entry) {
                throw InvalidOperationException(
                    "Expected retry teardown to reap root ${session.ProcessId} and escaped job $pid after survivor exited, got $retry."
                )
            }
        } finally {
            File.WriteAllText(stopFile, "")
            if let entry = escapedEntry {
                let sw = Stopwatch.StartNew()
                while ProcessTreeScanner.IsMatchingProcessLive(entry) && sw.ElapsedMilliseconds < 3000L {
                    Thread.Sleep(20)
                }
            }
        }
    }

    public func VerifyDarwinMembershipHandoff() {
        let tracker = DescendantTracker()
        let evidence = Dictionary[int32, DarwinMembershipEvidence]()
        let noChildren = (_ DescendantEntry) -> (true, Array.Empty[int32]())
        for step in 0 ... 2 {
            let complete = ScanSyntheticDarwin(tracker, evidence, (pid int32) -> {
                let pgid = if step == 0 && pid == 20 { 10 } else { pid }
                let sid = if step == 0 { 10 } else { pid }
                return (ProcessReadState.Present, ProcessSnapshotEntry(pid, 1, pgid, sid, pid.ToString()), pid == 10)
            }, noChildren, if step == 0 { []int32{20, 30} } else { Array.Empty[int32]() })
            if !complete || tracker.Active().Length != 2 ||
                evidence[20].Source != (DarwinMembershipSource.ProcessGroup | DarwinMembershipSource.Session) ||
                evidence[20].StartTimeToken != "20" ||
                evidence[30].Source != DarwinMembershipSource.Session || evidence[30].StartTimeToken != "30" {
                throw InvalidOperationException("Corroborated group and session members must stay owned after leaving scope.")
            }
        }
    }

    public func VerifyDarwinMembershipAfterClockRollback() {
        let tracker = DescendantTracker()
        let evidence = Dictionary[int32, DarwinMembershipEvidence]()
        for escaped in []bool{false, true} {
            let complete = ScanSyntheticDarwin(tracker, evidence, (pid int32) -> {
                let ppid = if !escaped && pid == 40 { 10 } else { 1 }
                let pgid = if !escaped && pid == 20 { 10 } else { pid }
                let sid = if !escaped && (pid == 20 || pid == 30) { 10 } else { pid }
                return (ProcessReadState.Present, ProcessSnapshotEntry(
                    pid, ppid, pgid, sid, if pid == 10 { "10" } else { "9" }), false)
            }, (parent DescendantEntry) -> (true, if !escaped && parent.Pid == 10 {
                []int32{40}
            } else { Array.Empty[int32]() }), if !escaped { []int32{20, 30} } else { Array.Empty[int32]() })
            if !complete || tracker.Active().Length != 3 ||
                !tracker.IsActive(DescendantEntry(20, 1, "9")) ||
                !tracker.IsActive(DescendantEntry(30, 1, "9")) ||
                !tracker.IsActive(DescendantEntry(40, 1, "9")) ||
                evidence[20].Source != (DarwinMembershipSource.ProcessGroup | DarwinMembershipSource.Session) ||
                evidence[30].Source != DarwinMembershipSource.Session ||
                evidence[40].Source != DarwinMembershipSource.ParentQuery {
                throw InvalidOperationException("Clock rollback must not invalidate corroborated membership, even after scope changes.")
            }
        }
    }

    private func ScanSyntheticDarwin(
        tracker DescendantTracker,
        evidence Dictionary[int32, DarwinMembershipEvidence],
        read Func[int32, (ProcessReadState, ProcessSnapshotEntry?, bool)],
        listChildren Func[DescendantEntry, (bool, []int32)],
        pending IEnumerable[int32]? = nil,
        readSessionId Func[int32, int32]? = nil,
        unresolved Dictionary[int32, string?]? = nil,
        inspectSnapshot Action[ProcessSnapshot]? = nil
    ) bool {
        let tracked = tracker.Active()
        let snapshot = ProcessTreeScanner.ReadDarwinCandidates(
            10, 10, 10, tracked, evidence, unresolved ?? Dictionary[int32, string?](),
            pending ?? Array.Empty[int32](), read, listChildren,
            (_ DescendantEntry) -> true,
            (pid int32, token string?) -> tracker.ObserveIdentity(pid, token),
            readSessionId,
            (entry DescendantEntry) -> tracker.RecordResolved(entry)
        )
        inspectSnapshot?.Invoke(snapshot)
        for entry in ProcessTreeScanner.CaptureVerifiedDescendants(
            10, 10, 10, tracked, () -> snapshot.Entries, (_ DescendantEntry) -> true
        ) {
            tracker.Record(entry)
        }
        return snapshot.Complete
    }

    public func VerifyDarwinSidLookupDoesNotRetireIdentity() {
        let tracker = DescendantTracker()
        let evidence = Dictionary[int32, DarwinMembershipEvidence]()
        let member = DescendantEntry(20, 1, "20")
        for step in 0 ... 2 {
            let complete = ScanSyntheticDarwin(tracker, evidence, (pid int32) -> {
                if pid == 10 {
                    return (ProcessReadState.Present, ProcessSnapshotEntry(10, 1, 10, -1, "10"), true)
                }
                if step == 2 {
                    return (ProcessReadState.Disappeared, nil, false)
                }
                return (ProcessReadState.Present, ProcessSnapshotEntry(20, 1, 20, -1, "20"), false)
            }, (_ DescendantEntry) -> (true, Array.Empty[int32]()),
            if step == 0 { []int32{20} } else { Array.Empty[int32]() },
            (_ int32) -> {
                if step == 0 {
                    return 10
                }
                Marshal.SetLastPInvokeError(UnixPtyNative.Esrch)
                return -1
            })
            if complete != (step != 1) || tracker.IsActive(member) != (step != 2) ||
                evidence.ContainsKey(20) != (step != 2) {
                throw InvalidOperationException("SID lookup failure must veto the scan without retiring the BSD identity.")
            }
        }
    }

    public func VerifyDarwinSidHitRequiresStableBsdIdentity() {
        for canReadReplacement in []bool{false, true} {
            let tracker = DescendantTracker()
            let evidence = Dictionary[int32, DarwinMembershipEvidence]()
            let unresolved = Dictionary[int32, string?]()
            for step in 0 ... 6 {
                var sidRead = false
                var readAfterSid = false
                var probed = false
                let complete = ScanSyntheticDarwin(tracker, evidence, (pid int32) -> {
                    if pid == 10 {
                        return (ProcessReadState.Present, ProcessSnapshotEntry(10, 1, 10, 10, "10"), true)
                    }
                    probed = true
                    if step == 1 && sidRead {
                        readAfterSid = true
                        if !canReadReplacement {
                            return (ProcessReadState.Failed, nil, false)
                        }
                    }
                    if step == 0 || step == 2 || step == 5 {
                        return (ProcessReadState.Failed, nil, false)
                    }
                    if step == 4 {
                        return (ProcessReadState.Disappeared, nil, false)
                    }
                    let token = if step == 1 && !sidRead { "20" } else { "40" }
                    return (ProcessReadState.Present, ProcessSnapshotEntry(20, 1, 20, -1, token), false)
                }, (_ DescendantEntry) -> (true, Array.Empty[int32]()),
                if step == 0 { []int32{20} } else { Array.Empty[int32]() },
                (_ int32) -> {
                    sidRead = true
                    return if step == 1 { 10 } else { 20 }
                }, unresolved)
                let blocks = step < 3 || (canReadReplacement && step == 3)
                let expectedToken string? = if step != 0 && canReadReplacement { "40" } else { nil }
                if complete == blocks || unresolved.ContainsKey(20) != blocks ||
                    (blocks && unresolved[20] != expectedToken) || tracker.History().Length != 0 || evidence.Count != 0 ||
                    probed != (step < 4 || (canReadReplacement && step == 4)) || readAfterSid != (step == 1) {
                    throw InvalidOperationException("A matching SID with a changed or unreadable BSD identity must remain pending on scan $step.")
                }
            }
        }
    }

    public func VerifyDarwinPidDecisionMatrix() {
        let rows = [](DarwinFirstRead, []string){
            (DarwinFirstRead.Group, []string{"SPRRO", "OOOOO", "OOOOO", "OOOOO"}),
            (DarwinFirstRead.OutsideGroup, []string{"SPRRU", "NNNNN", "NNNNN", "NNNNN"}),
            (DarwinFirstRead.Disappeared, []string{"RRRRR", "RRRRR", "RRRRR", "RRRRR"}),
            (DarwinFirstRead.Zombie, []string{"RRRRR", "RRRRR", "RRRRR", "RRRRR"}),
            (DarwinFirstRead.Unreadable, []string{"UUUUU", "UUUUU", "UUUUU", "UUUUU"})
        }
        let sidReads = []DarwinSidRead{DarwinSidRead.Match, DarwinSidRead.NoMatch, DarwinSidRead.Disappeared, DarwinSidRead.Error}
        let rechecks = []DarwinRecheck{DarwinRecheck.SameToken, DarwinRecheck.DifferentToken,
            DarwinRecheck.Disappeared, DarwinRecheck.Zombie, DarwinRecheck.Unreadable}
        let codes = Dictionary[DarwinPidDecision, char]()
        codes[DarwinPidDecision.Owned] = 'O'
        codes[DarwinPidDecision.OwnedWithSession] = 'S'
        codes[DarwinPidDecision.PendingFirstToken] = 'F'
        codes[DarwinPidDecision.PendingReplacementToken] = 'P'
        codes[DarwinPidDecision.PendingUnreadable] = 'U'
        codes[DarwinPidDecision.Resolved] = 'R'
        codes[DarwinPidDecision.NotMember] = 'N'
        for (first, row) in rows {
            for sidIndex in 0 ... sidReads.Length {
                for recheckIndex in 0 ... rechecks.Length {
                    for owned in []bool{false, true} {
                        for reported in []bool{false, true} {
                            let cell = row[sidIndex][recheckIndex]
                            let expected = if owned && (cell == 'N' || (first == DarwinFirstRead.OutsideGroup && cell == 'U')) {
                                'O'
                            } else if reported && cell == 'N' { 'F' } else { cell }
                            let decision = ProcessTreeScanner.DecideDarwinPid(
                                first, sidReads[sidIndex], rechecks[recheckIndex], owned, reported)
                            if codes[decision] != expected {
                                throw InvalidOperationException(
                                    "Unexpected Darwin decision for $first/${sidReads[sidIndex]}/${rechecks[recheckIndex]} (owned=$owned, reported=$reported): $decision.")
                            }
                            VerifyDarwinPublishedPidOutcome(
                                first, sidReads[sidIndex], rechecks[recheckIndex], owned, reported, expected)
                        }
                    }
                }
            }
        }
    }

    private func VerifyDarwinPublishedPidOutcome(
        first DarwinFirstRead, sid DarwinSidRead, recheck DarwinRecheck, owned bool, reported bool, expected char
    ) {
        let tracker = DescendantTracker()
        let evidence = Dictionary[int32, DarwinMembershipEvidence]()
        let unresolved = Dictionary[int32, string?]()
        let member = DescendantEntry(20, 1, "20")
        unresolved[20] = nil
        if owned {
            tracker.Record(member)
            evidence[20] = DarwinMembershipEvidence(DarwinMembershipSource.ParentQuery, "20")
        }
        var peekedSid = false
        var published = false
        let complete = ScanSyntheticDarwin(tracker, evidence, (pid int32) -> {
            if pid == 10 {
                return (ProcessReadState.Present, ProcessSnapshotEntry(10, 1, 10, -1, "10"), true)
            }
            if peekedSid {
                if recheck == DarwinRecheck.Disappeared {
                    return (ProcessReadState.Disappeared, nil, false)
                }
                if recheck == DarwinRecheck.Unreadable {
                    return (ProcessReadState.Failed, nil, false)
                }
                let token = if recheck == DarwinRecheck.DifferentToken { "40" } else { "20" }
                return (ProcessReadState.Present, ProcessSnapshotEntry(
                    20, 1, 20, -1, token), recheck == DarwinRecheck.Zombie)
            }
            if first == DarwinFirstRead.Disappeared {
                return (ProcessReadState.Disappeared, nil, false)
            }
            if first == DarwinFirstRead.Unreadable {
                return (ProcessReadState.Failed, nil, false)
            }
            let pgid = if first == DarwinFirstRead.Group { 10 } else { 20 }
            return (ProcessReadState.Present, ProcessSnapshotEntry(20, 1, pgid, -1, "20"), first == DarwinFirstRead.Zombie)
        }, (_ DescendantEntry) -> (true, Array.Empty[int32]()),
        if reported { []int32{20} } else { Array.Empty[int32]() },
        (_ int32) -> {
            peekedSid = true
            Marshal.SetLastPInvokeError(if sid == DarwinSidRead.Disappeared { UnixPtyNative.Esrch } else { UnixPtyNative.EIo })
            return if sid == DarwinSidRead.Match { 10 } else if sid == DarwinSidRead.NoMatch { 20 } else { -1 }
        }, unresolved, (snapshot ProcessSnapshot) -> {
            published = snapshot.Entries.Any(e -> e.Pid == 20)
            if published && !snapshot.Entries.Any(e ->
                e.Pid == 20 && e.StartTimeToken == "20" && e.HasMembershipEvidence) {
                throw InvalidOperationException("The published row must be the corroborated BSD identity.")
            }
        })
        let expectedRow = expected == 'O' || expected == 'S'
        let expectedPending = expected == 'F' || expected == 'P' || expected == 'U'
        let expectedToken string? = if expected == 'F' { "20" } else if expected == 'P' { "40" } else { nil }
        let expectedActive = expectedRow || (first == DarwinFirstRead.Unreadable && owned)
        let liveFirst = first == DarwinFirstRead.Group || first == DarwinFirstRead.OutsideGroup
        let failedScopedSid = (sid == DarwinSidRead.Disappeared || sid == DarwinSidRead.Error) &&
            (reported || owned || first == DarwinFirstRead.Group)
        let expectedComplete = !expectedPending && !(liveFirst &&
            (failedScopedSid || (sid == DarwinSidRead.Match && recheck != DarwinRecheck.SameToken)))
        let expectedHistory = owned || expectedRow ||
            (liveFirst && sid == DarwinSidRead.Match && recheck == DarwinRecheck.Zombie)
        if published != expectedRow || tracker.IsActive(member) != expectedActive ||
            tracker.History().Any(e -> e.Pid == member.Pid && e.StartTimeToken == member.StartTimeToken) != expectedHistory ||
            evidence.ContainsKey(20) != expectedActive || unresolved.ContainsKey(20) != expectedPending ||
            (expectedPending && unresolved[20] != expectedToken) || complete != expectedComplete {
            throw InvalidOperationException("Unexpected Darwin publication/blockers for $first/$sid/$recheck (owned=$owned, reported=$reported): $expected.")
        }
    }

    public func VerifyDarwinSidRecheckPreservesOnlyLiveOwnership() {
        for (result, sameZombieToken) in [](DarwinRecheck, bool){
            (DarwinRecheck.Unreadable, false), (DarwinRecheck.Disappeared, false),
            (DarwinRecheck.Zombie, false), (DarwinRecheck.Zombie, true)
        } {
            let tracker = DescendantTracker()
            let evidence = Dictionary[int32, DarwinMembershipEvidence]()
            let unresolved = Dictionary[int32, string?]()
            let member = DescendantEntry(20, 1, "20")
            for step in 0 ... 3 {
                var sidRead = false
                var probed = false
                let complete = ScanSyntheticDarwin(tracker, evidence, (pid int32) -> {
                    if pid == 10 {
                        return (ProcessReadState.Present, ProcessSnapshotEntry(10, 1, 10, -1, "10"), true)
                    }
                    probed = true
                    if step == 0 && sidRead {
                        if result == DarwinRecheck.Disappeared {
                            return (ProcessReadState.Disappeared, nil, false)
                        }
                        if result == DarwinRecheck.Zombie {
                            return (ProcessReadState.Present, ProcessSnapshotEntry(
                                20, 1, 20, -1, if sameZombieToken { "20" } else { "40" }), true)
                        }
                        return (ProcessReadState.Failed, nil, false)
                    }
                    if step == 2 {
                        return (ProcessReadState.Disappeared, nil, false)
                    }
                    if step == 1 && result != DarwinRecheck.Unreadable {
                        return (ProcessReadState.Failed, nil, false)
                    }
                    return (ProcessReadState.Present, ProcessSnapshotEntry(
                        20, 1, if step == 0 { 10 } else { 20 }, -1, "20"), false)
                }, (_ DescendantEntry) -> (true, Array.Empty[int32]()),
                if step == 0 { []int32{20} } else { Array.Empty[int32]() },
                (_ int32) -> {
                    sidRead = true
                    return if step == 0 { 10 } else { 20 }
                }, unresolved)
                let stillOwned = step < 2 && result == DarwinRecheck.Unreadable
                let history = if result == DarwinRecheck.Unreadable ||
                    (result == DarwinRecheck.Zombie && sameZombieToken) { 1 } else { 0 }
                if complete != (step != 0) || unresolved.Count != 0 || tracker.IsActive(member) != stillOwned ||
                    tracker.History().Length != history ||
                    (stillOwned && evidence[20].Source != DarwinMembershipSource.ProcessGroup) ||
                    probed != (step == 0 || result == DarwinRecheck.Unreadable) {
                    throw InvalidOperationException("SID recheck $result misclassified group ownership on scan $step.")
                }
            }
        }
    }

    public func VerifyDarwinParentQueryHandoff() {
        let tracker = DescendantTracker()
        let evidence = Dictionary[int32, DarwinMembershipEvidence]()
        let complete = ScanSyntheticDarwin(tracker, evidence,
            (pid int32) -> (ProcessReadState.Present, ProcessSnapshotEntry(
                pid, if pid == 20 { 10 } else { 1 }, pid, pid, pid.ToString()), false),
            (parent DescendantEntry) -> (true, if parent.Pid == 10 { []int32{20, 30} } else { Array.Empty[int32]() })
        )
        if complete || !tracker.IsActive(DescendantEntry(20, 1, "20")) ||
            evidence[20].Source != DarwinMembershipSource.ParentQuery || evidence.ContainsKey(30) {
            throw InvalidOperationException("A parent query only owns a child whose metadata corroborates that relationship.")
        }
    }

    public func VerifyDarwinPendingChildBlocksUntilResolved() {
        for reuse in []bool{false, true} {
            let tracker = DescendantTracker()
            let evidence = Dictionary[int32, DarwinMembershipEvidence]()
            let unresolved = Dictionary[int32, string?]()
            for step in 0 ... 6 {
                var probed = false
                let complete = ScanSyntheticDarwin(tracker, evidence, (pid int32) -> {
                    if pid == 10 {
                        return (ProcessReadState.Present, ProcessSnapshotEntry(10, 1, 10, 10, "10"), step > 0)
                    }
                    probed = true
                    if step == 1 || step == 5 {
                        return (ProcessReadState.Failed, nil, false)
                    }
                    if step == 4 && !reuse {
                        return (ProcessReadState.Disappeared, nil, false)
                    }
                    return (ProcessReadState.Present, ProcessSnapshotEntry(
                        20, 1, 20, 20, if step == 4 { "40" } else { "20" }), false)
                }, (parent DescendantEntry) -> (true, if step == 0 && parent.Pid == 10 {
                    []int32{20}
                } else { Array.Empty[int32]() }), nil, nil, unresolved)
                if complete != (step >= 4) || probed != (step < 5) ||
                    unresolved.ContainsKey(20) != (step < 4) ||
                    (step < 4 && unresolved[20] != "20") ||
                    tracker.History().Length != 0 || evidence.Count != 0 {
                    throw InvalidOperationException("An escaped pending child must block across retries without becoming a signal target (scan $step).")
                }
            }
        }
    }

    public func VerifyDarwinShortStatusPrefilter() {
        for (error, zombie, expected) in [](int32, bool, bool){
            (0, true, true),
            (UnixPtyNative.Esrch, false, true),
            (0, false, false),
            (UnixPtyNative.EIo, false, false)
        } {
            let (member, complete) = ProcessTreeScanner.ClassifyDarwinSessionPrefilter(
                20, 10, -1, UnixPtyNative.Esrch, (pid int32) -> {
                    if pid != 20 {
                        throw InvalidOperationException("Expected a short BSD status lookup for the unresolved PID.")
                    }
                    return (error, zombie)
                })
            if member || complete != expected {
                throw InvalidOperationException("SID ESRCH is resolved only by a confirmed zombie or short BSD ESRCH.")
            }
        }
    }

    public func VerifyDarwinRetiredIdentitiesAreNotProbed() {
        let tracker = DescendantTracker()
        let evidence = Dictionary[int32, DarwinMembershipEvidence]()
        tracker.Record(DescendantEntry(20, 1, "20"))
        tracker.Record(DescendantEntry(30, 1, "30"))
        let noChildren = (_ DescendantEntry) -> (true, Array.Empty[int32]())
        let complete = ScanSyntheticDarwin(tracker, evidence, (pid int32) -> {
            if pid == 20 {
                return (ProcessReadState.Disappeared, nil, false)
            }
            let token = if pid == 30 { "40" } else { "10" }
            return (ProcessReadState.Present, ProcessSnapshotEntry(pid, 1, pid, pid, token), pid == 10)
        }, noChildren)
        if !complete || tracker.Active().Length != 0 || tracker.History().Length != 2 {
            throw InvalidOperationException("Disappeared and replaced identities must retire without losing capture history.")
        }
        let retry = ScanSyntheticDarwin(tracker, evidence, (pid int32) -> if pid == 10 {
            (ProcessReadState.Present, ProcessSnapshotEntry(10, 1, 10, 10, "10"), true)
        } else {
            (ProcessReadState.Failed, nil, false)
        }, noChildren)
        if !retry {
            throw InvalidOperationException("A retry must not probe unrelated unreadable occupants of retired PIDs.")
        }
    }

    public func VerifyDarwinMembershipAcrossRetries() {
        let tracker = DescendantTracker()
        let evidence = Dictionary[int32, DarwinMembershipEvidence]()
        let unresolved = Dictionary[int32, string?]()
        for step in 0 ... 6 {
            let complete = ScanSyntheticDarwin(tracker, evidence, (pid int32) -> {
                if pid == 10 {
                    return (ProcessReadState.Present, ProcessSnapshotEntry(10, 1, 10, 10, "10"), step >= 2)
                }
                if step == 0 || step == 4 {
                    return (ProcessReadState.Failed, nil, false)
                }
                if step == 3 {
                    return (ProcessReadState.Disappeared, nil, false)
                }
                let token = if step < 3 { "20" } else { "40" }
                return (ProcessReadState.Present, ProcessSnapshotEntry(
                    20, if step == 1 { 10 } else { 1 },
                    if step == 5 { 10 } else { 20 }, if step == 5 { 10 } else { 20 }, token), false)
            }, (parent DescendantEntry) -> (true, if step < 2 && parent.Pid == 10 {
                []int32{20}
            } else { Array.Empty[int32]() }), if step >= 4 { []int32{20} } else { Array.Empty[int32]() },
            nil, unresolved)
            let expectedComplete = step == 1 || step == 2 || step == 3 || step == 5
            let expectedActive = if step == 1 || step == 2 || step == 5 { 1 } else { 0 }
            if complete != expectedComplete || tracker.Active().Length != expectedActive || evidence.Count != expectedActive ||
                unresolved.ContainsKey(20) != (step == 0 || step == 4) {
                throw InvalidOperationException("Unexpected Darwin cleanup observation on retry $step.")
            }
        }
        if tracker.History().Length != 2 || !tracker.IsActive(DescendantEntry(20, 1, "40")) {
            throw InvalidOperationException("New evidence for a reused PID must not be masked by retirement of the old identity.")
        }
    }

    public func VerifyDarwinFreshReportSurvivesIdentityReplacement() {
        let tracker = DescendantTracker()
        let evidence = Dictionary[int32, DarwinMembershipEvidence]()
        let unresolved = Dictionary[int32, string?]()
        let noChildren = (_ DescendantEntry) -> (true, Array.Empty[int32]())
        for step in 0 ... 6 {
            var probed = false
            let complete = ScanSyntheticDarwin(tracker, evidence, (pid int32) -> {
                if pid == 10 {
                    return (ProcessReadState.Present, ProcessSnapshotEntry(10, 1, 10, 10, "10"), true)
                }
                probed = true
                if step == 2 || step == 5 {
                    return (ProcessReadState.Failed, nil, false)
                }
                if step == 4 {
                    return (ProcessReadState.Disappeared, nil, false)
                }
                return (ProcessReadState.Present, ProcessSnapshotEntry(
                    20, 1, if step == 0 { 10 } else { 20 },
                    if step == 0 { 10 } else { 20 }, if step == 0 { "20" } else { "40" }), false)
            }, noChildren, if step < 2 { []int32{20} } else { Array.Empty[int32]() }, nil, unresolved)
            let expectedActive = if step == 0 { 1 } else { 0 }
            let expectedPending = step >= 1 && step <= 3
            if complete == expectedPending || tracker.Active().Length != expectedActive ||
                evidence.Count != expectedActive || tracker.History().Length != 1 ||
                unresolved.ContainsKey(20) != expectedPending || (expectedPending && unresolved[20] != "40") ||
                probed != (step != 5) {
                throw InvalidOperationException("Retirement must not discard a fresh kernel report or authorize a replacement on scan $step.")
            }
        }
    }

    public func VerifyDarwinPendingTokenRequiresFreshReport() {
        for reportedAgain in []bool{false, true} {
            let tracker = DescendantTracker()
            let evidence = Dictionary[int32, DarwinMembershipEvidence]()
            let unresolved = Dictionary[int32, string?]()
            for step in 0 ... 3 {
                var probed = false
                let complete = ScanSyntheticDarwin(tracker, evidence, (pid int32) -> {
                    if pid == 10 {
                        return (ProcessReadState.Present, ProcessSnapshotEntry(10, 1, 10, 10, "10"), true)
                    }
                    probed = true
                    if step == 0 {
                        return (ProcessReadState.Failed, nil, false)
                    }
                    if step == 2 {
                        return (ProcessReadState.Disappeared, nil, false)
                    }
                    return (ProcessReadState.Present, ProcessSnapshotEntry(20, 1, 20, 20, "40"), false)
                }, (_ DescendantEntry) -> (true, Array.Empty[int32]()),
                if step == 0 || (step == 1 && reportedAgain) { []int32{20} } else { Array.Empty[int32]() },
                nil, unresolved)
                let expectedPending = step == 0 || (step == 1 && reportedAgain)
                let expectedToken string? = if step == 0 { nil } else { "40" }
                if complete == expectedPending || tracker.History().Length != 0 || evidence.Count != 0 ||
                    unresolved.ContainsKey(20) != expectedPending ||
                    (expectedPending && unresolved[20] != expectedToken) || probed != (step < 2 || reportedAgain) {
                    throw InvalidOperationException("An unreadable report must not bind a later token without a fresh report on scan $step.")
                }
            }
        }
    }

    public func VerifyDarwinMetadataCorroboratesWithoutFreshListing() {
        for byGroup in []bool{false, true} {
            let tracker = DescendantTracker()
            let evidence = Dictionary[int32, DarwinMembershipEvidence]()
            let unresolved = Dictionary[int32, string?]()
            let member = DescendantEntry(20, 1, "20")
            for step in 0 ... 3 {
                let complete = ScanSyntheticDarwin(tracker, evidence, (pid int32) -> {
                    if pid == 10 {
                        return (ProcessReadState.Present, ProcessSnapshotEntry(10, 1, 10, 10, "10"), true)
                    }
                    if step == 0 {
                        return (ProcessReadState.Failed, nil, false)
                    }
                    return (ProcessReadState.Present, ProcessSnapshotEntry(
                        20, 1, if byGroup && step == 1 { 10 } else { 20 }, -1, "20"), false)
                }, (_ DescendantEntry) -> (true, Array.Empty[int32]()),
                if step == 0 { []int32{20} } else { Array.Empty[int32]() },
                (_ int32) -> if !byGroup && step == 1 { 10 } else { 20 },
                unresolved)
                let expectedSource = if byGroup { DarwinMembershipSource.ProcessGroup } else { DarwinMembershipSource.Session }
                if complete != (step != 0) || unresolved.ContainsKey(20) != (step == 0) ||
                    tracker.IsActive(member) != (step != 0) ||
                    (step != 0 && evidence[20].Source != expectedSource) {
                    throw InvalidOperationException("Current group or session metadata must corroborate ownership even without a fresh listing.")
                }
            }
        }
    }

    public func VerifyDarwinRetirementDistinguishesDisappearanceFromReuse() {
        for (disappeared, pendingToken) in [](bool, string?){(true, nil), (false, nil), (false, "40"), (false, "20")} {
            let tracker = DescendantTracker()
            let evidence = Dictionary[int32, DarwinMembershipEvidence]()
            let unresolved = Dictionary[int32, string?]()
            let captured = DescendantEntry(20, 1, "20")
            tracker.Record(captured)
            evidence[20] = DarwinMembershipEvidence(DarwinMembershipSource.ProcessGroup, "20")
            unresolved[20] = pendingToken

            let replacement = ProcessSnapshotEntry(20, 1, 20, 20, "40")
            let state = ProcessTreeScanner.ClassifyCapturedProcess(captured,
                if disappeared { ProcessReadState.Disappeared } else { ProcessReadState.Present },
                if disappeared { nil } else { replacement }, false)
            ProcessTreeScanner.RetireObservedIdentity(captured, state, tracker, evidence, unresolved)

            let complete = ScanSyntheticDarwin(tracker, evidence, (pid int32) -> if pid == 10 {
                (ProcessReadState.Present, ProcessSnapshotEntry(10, 1, 10, 10, "10"), true)
            } else {
                (ProcessReadState.Failed, nil, false)
            }, (_ DescendantEntry) -> (true, Array.Empty[int32]()), nil, nil, unresolved)
            let keepPending = !disappeared && pendingToken != "20"
            if complete == keepPending || unresolved.ContainsKey(20) != keepPending ||
                tracker.IsActive(captured) || tracker.History().Length != 1 || evidence.Count != 0 {
                throw InvalidOperationException("BSD ESRCH must clear the PID's pending reports; replacement must retire only the old token.")
            }
        }
    }

    public func VerifyDarwinPendingZombieDoesNotBlock() {
        let tracker = DescendantTracker()
        let evidence = Dictionary[int32, DarwinMembershipEvidence]()
        let unresolved = Dictionary[int32, string?]()
        for step in 0 ... 3 {
            var probed = false
            let complete = ScanSyntheticDarwin(tracker, evidence, (pid int32) -> {
                if pid == 10 {
                    return (ProcessReadState.Present, ProcessSnapshotEntry(10, 1, 10, 10, "10"), true)
                }
                probed = true
                return (ProcessReadState.Present, ProcessSnapshotEntry(20, 1, 20, 20, "20"), step != 0)
            }, (_ DescendantEntry) -> (true, Array.Empty[int32]()),
            if step == 0 { []int32{20} } else { Array.Empty[int32]() }, nil, unresolved)
            if complete != (step != 0) || unresolved.ContainsKey(20) != (step == 0) ||
                tracker.History().Length != 0 || evidence.Count != 0 || probed != (step < 2) {
                throw InvalidOperationException("A full BSD zombie observation must resolve pending liveness on scan $step.")
            }
        }
    }

    public func VerifyDarwinFailedParentQueryDoesNotOwnChildren() {
        let tracker = DescendantTracker()
        let evidence = Dictionary[int32, DarwinMembershipEvidence]()
        let unresolved = Dictionary[int32, string?]()
        for step in 0 ... 2 {
            let complete = ScanSyntheticDarwin(tracker, evidence, (pid int32) -> {
                if pid == 10 {
                    return (ProcessReadState.Present, ProcessSnapshotEntry(10, 1, 10, 10, "10"), false)
                }
                if step == 1 {
                    return (ProcessReadState.Failed, nil, false)
                }
                return (ProcessReadState.Present, ProcessSnapshotEntry(30, 10, 30, 30, "30"), false)
            }, (_ DescendantEntry) -> if step == 0 { (false, []int32{30}) } else { (true, Array.Empty[int32]()) },
            nil, nil, unresolved)
            if complete != (step == 1) || tracker.History().Length != 0 || evidence.Count != 0 || unresolved.Count != 0 {
                throw InvalidOperationException("An unverified parent query must veto only the current scan.")
            }
        }
    }

    public func VerifySnapshotCompleteness() {
        let owned = ProcessSnapshotEntry(42, 2, 42, 42, "50")
        let read Func[int32, (ProcessReadState, ProcessSnapshotEntry?)] = (pid int32) -> if pid == 42 {
            (ProcessReadState.Present, owned)
        } else if pid == 43 {
            (ProcessTreeScanner.ClassifyLinuxProcStatIOException(IOException("procfs task disappeared", UnixPtyNative.Esrch)), nil)
        } else {
            (ProcessTreeScanner.ClassifyLinuxProcStatIOException(IOException("procfs read failed", UnixPtyNative.EIo)), nil)
        }
        let churn = ProcessTreeScanner.CollectSnapshot([]int32{42, 43}, read)
        let partial = ProcessTreeScanner.CollectSnapshot([]int32{44, 42, 43}, read)
        if !churn.Complete || partial.Complete || partial.Entries.Length != 1 || partial.Entries[0].Pid != owned.Pid {
            throw InvalidOperationException("The scan did not distinguish disappearance from a failed read while retaining verified entries.")
        }
        let captured = DescendantEntry(owned.Pid, 1, owned.StartTimeToken)
        let replacement = ProcessSnapshotEntry(owned.Pid, 2, 42, 42, "51")
        for (state, row, zombie, expected) in []
            (ProcessReadState, ProcessSnapshotEntry?, bool, CapturedProcessState){
                (ProcessReadState.Present, owned, false, CapturedProcessState.Live),
                (ProcessReadState.Present, owned, true, CapturedProcessState.Zombie),
                (ProcessReadState.Present, replacement, false, CapturedProcessState.Replaced),
                (ProcessReadState.Disappeared, nil, false, CapturedProcessState.Disappeared),
                (ProcessReadState.Failed, nil, false, CapturedProcessState.Unknown)
            } {
            if ProcessTreeScanner.ClassifyCapturedProcess(captured, state, row, zombie) != expected {
                throw InvalidOperationException("Expected $expected for the captured process observation.")
            }
        }
    }

    public async func VerifyUnconfirmedTeardownKeepsReservationAsync(workingDir string) Task {
        let clock = ManualTimeProvider()
        var incomplete = false
        let options = UnixPtyOptions("/bin/sh", workingDir)
        options.TimeProvider = clock
        options.Arguments.Add("-c")
        options.Arguments.Add("trap '' TERM; echo ROOT_READY; read stop; exit 37")
        options.SimulateQueuedForceRequest = () -> clock.Advance(TimeSpan.FromSeconds(2))
        options.SimulateIncompleteScan = () -> incomplete
        using let session = UnixPtySession.Start(options)
        let _ = await session.WaitForOutputAsync("ROOT_READY", TimeSpan.FromSeconds(5))
        try {
            let _ = await session.TeardownAsync(TimeSpan.Zero).WaitAsync(TimeSpan.FromSeconds(5))
            throw InvalidOperationException("A queued request was treated as a confirmed root exit.")
        } catch (ex TimeoutException) {
            if !ex.Message.Contains("was queued, but delivery was not confirmed", StringComparison.Ordinal) {
                rethrow
            }
        }
        if session.HasExited || session.ExitReportCount != 0 {
            throw InvalidOperationException("The timeout published a synthetic root exit.")
        }

        session.WriteToMaster(Encoding.UTF8.GetBytes("stop\n"))
        let status = await session.WaitForExitAsync().WaitAsync(TimeSpan.FromSeconds(5))
        incomplete = true
        try {
            let _ = await session.TeardownAsync(TimeSpan.Zero).WaitAsync(TimeSpan.FromSeconds(5))
            throw InvalidOperationException("An incomplete scan was treated as a confirmed drain.")
        } catch (ex PtyCleanupException) {
            if !Object.ReferenceEquals(status, ex.ExitStatus) || ex.SurvivingDescendants.Length != 0 {
                rethrow
            }
        }
        if status.ExitCode != 37 || session.ExitReportCount != 1 || !ProcessTreeScanner.IsProcessPresent(session.ProcessId) {
            throw InvalidOperationException("Unconfirmed cleanup changed the observed status or released the root.")
        }
        incomplete = false
        let retry = await session.TeardownAsync(TimeSpan.Zero).WaitAsync(TimeSpan.FromSeconds(5))
        let expectedScope = if OperatingSystem.IsMacOS() {
            PtyCleanupScope.DarwinReservedGroupAndObservedDescendants
        } else {
            PtyCleanupScope.LinuxSupervisedTree
        }
        if !retry.GracefulExit || !Object.ReferenceEquals(status, retry.ExitStatus) ||
            retry.CleanupScope != expectedScope || ProcessTreeScanner.IsProcessPresent(session.ProcessId) {
            throw InvalidOperationException("Confirmed cleanup did not release the reserved root and preserve its exit status.")
        }

        if !OperatingSystem.IsLinux() {
            return
        }
        let queuedOptions = UnixPtyOptions("/bin/sh", workingDir)
        queuedOptions.DisableLinuxPidFd = true
        queuedOptions.Arguments.Add("-c")
        queuedOptions.Arguments.Add("trap '' TERM; echo ROOT_READY; read stop; kill -9 " + "$" + "$")
        var ownedRoot UnixPtySession? = nil
        queuedOptions.SimulateQueuedForceRequest = () -> ownedRoot?.WriteToMaster(Encoding.UTF8.GetBytes("stop\n"))
        using let selfTerminating = UnixPtySession.Start(queuedOptions)
        ownedRoot = selfTerminating
        let _ = await selfTerminating.WaitForOutputAsync("ROOT_READY", TimeSpan.FromSeconds(5))
        let queuedResult = await selfTerminating.TeardownAsync(TimeSpan.Zero).WaitAsync(TimeSpan.FromSeconds(5))
        if queuedResult.GracefulExit || !queuedResult.SupervisorKillRequestQueued || queuedResult.ForcedKillSent ||
            queuedResult.ExitStatus.Signal != UnixPtyNative.SigKill {
            throw InvalidOperationException(
                "Expected only a queued request and independently observed SIGKILL status, got $queuedResult."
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

        if result.GracefulExit || !(result.ForcedKillSent || result.SupervisorKillRequestQueued) {
            throw InvalidOperationException("Expected forced cleanup after 5 s grace expiry.")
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
        if result.GracefulExit || !(result.ForcedKillSent || result.SupervisorKillRequestQueued) {
            throw InvalidOperationException(
                "Expected forced teardown when the surviving descendant required SIGKILL."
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

    // Regression check: root has zero initial descendants, its SIGTERM trap spawns a TERM/HUP-ignoring
    // child and exits immediately. Teardown must catch the late child, refuse to report GracefulExit,
    // wait out the grace period, SIGKILL it, and reap it with zero zombies.
    public async func VerifyRootSigtermHandlerSpawnsSurvivingChildAsync(workingDir string) Task {
        let sh = ResolveExecutable([]string{"/bin/sh"})
        let clock = ManualTimeProvider()

        let options = UnixPtyOptions(sh, workingDir)
        options.TimeProvider = clock
        options.Arguments.Add("-c")
        options.Arguments.Add(
            "trap 'trap \"\" TERM HUP; sleep 600 </dev/null >/dev/null 2>&1 & echo LATE_PID=$!; echo LATE_DONE; exit 0' TERM; " +
            "echo ROOT_READY; read dummy"
        )

        using let session = UnixPtySession.Start(options)
        let _ = await session.WaitForOutputAsync("ROOT_READY", TimeSpan.FromSeconds(5))

        let teardownTask = session.TeardownAsync(TimeSpan.FromSeconds(5))

        using let rootExitCts = CancellationTokenSource(TimeSpan.FromSeconds(5))
        let _ = await session.WaitForExitAsync(rootExitCts.Token)
        let output = await session.WaitForOutputAsync("LATE_DONE", TimeSpan.FromSeconds(5))
        let latePid = ParseTaggedPid(output, "LATE_PID=")
        let lateToken = ProcessTreeScanner.TryReadProcessStartTimeToken(latePid)
        if string.IsNullOrWhiteSpace(lateToken) {
            throw InvalidOperationException("Expected late child pid $latePid to be alive before grace elapsed.")
        }
        let lateEntry = DescendantEntry(latePid, 1, lateToken)

        // Advance clock by 4 seconds (< 5 s grace): teardown must remain pending while late child lives.
        clock.Advance(TimeSpan.FromSeconds(4))
        await Task.Delay(100)
        if teardownTask.IsCompleted {
            throw InvalidOperationException(
                "Teardown reported early completion while child $latePid spawned in SIGTERM handler was still alive."
            )
        }

        // Advance remaining 1 second (total 5 s): SIGKILL must fire on the late child.
        clock.Advance(TimeSpan.FromSeconds(1))

        using let finishCts = CancellationTokenSource(TimeSpan.FromSeconds(10))
        let result = await teardownTask.WaitAsync(finishCts.Token)
        if result.GracefulExit || !(result.ForcedKillSent || result.SupervisorKillRequestQueued) {
            throw InvalidOperationException(
                "Expected forced teardown when the SIGTERM handler spawned surviving child $latePid."
            )
        }

        if ProcessTreeScanner.MatchesCapturedIdentity(lateEntry) {
            let isZ = ProcessTreeScanner.IsZombie(latePid)
            throw InvalidOperationException(
                "Late child pid $latePid spawned by SIGTERM handler remained after forced teardown (isZombie=$isZ)."
            )
        }
    }

    // Regression check: root backgrounds a TERM/HUP-ignoring child and exits BEFORE TeardownAsync starts.
    // Teardown must retain ownership of that descendant across root exit, escalate to SIGKILL after grace,
    // and reap it without targeting recycled PIDs.
    public async func VerifyTeardownAfterRootExitAsync(workingDir string) Task {
        let sh = ResolveExecutable([]string{"/bin/sh"})
        let clock = ManualTimeProvider()

        let options = UnixPtyOptions(sh, workingDir)
        options.TimeProvider = clock
        options.Arguments.Add("-c")
        options.Arguments.Add("trap '' TERM HUP; sleep 600 </dev/null >/dev/null 2>&1 & echo CHILD_PID=$!; echo CHILD_DONE; exit 0")

        using let session = UnixPtySession.Start(options)

        using let rootExitCts = CancellationTokenSource(TimeSpan.FromSeconds(5))
        let rootStatus = await session.WaitForExitAsync(rootExitCts.Token)
        if rootStatus.ExitCode != 0 {
            throw InvalidOperationException("Expected root to exit with code 0 before teardown, got $rootStatus.")
        }

        let output = await session.WaitForOutputAsync("CHILD_DONE", TimeSpan.FromSeconds(5))
        let childPid = ParseTaggedPid(output, "CHILD_PID=")
        let childToken = ProcessTreeScanner.TryReadProcessStartTimeToken(childPid)
        if string.IsNullOrWhiteSpace(childToken) {
            throw InvalidOperationException("Expected background child pid $childPid to still be alive after root exit.")
        }
        let childEntry = DescendantEntry(childPid, 1, childToken)

        let teardownTask = session.TeardownAsync(TimeSpan.FromSeconds(5))

        clock.Advance(TimeSpan.FromSeconds(4))
        await Task.Delay(100)
        if teardownTask.IsCompleted {
            throw InvalidOperationException(
                "Post-exit teardown reported early completion while surviving child $childPid was still alive."
            )
        }

        clock.Advance(TimeSpan.FromSeconds(1))

        using let finishCts = CancellationTokenSource(TimeSpan.FromSeconds(10))
        let result = await teardownTask.WaitAsync(finishCts.Token)
        if result.GracefulExit || !(result.ForcedKillSent || result.SupervisorKillRequestQueued) {
            throw InvalidOperationException(
                "Expected forced teardown when post-exit cleanup had to SIGKILL child $childPid."
            )
        }

        if ProcessTreeScanner.MatchesCapturedIdentity(childEntry) {
            let isZ = ProcessTreeScanner.IsZombie(childPid)
            throw InvalidOperationException(
                "Surviving child pid $childPid remained after post-exit teardown (isZombie=$isZ)."
            )
        }
    }

    private func StartGatedDescendant(workingDir string) UnixPtySession {
        let options = UnixPtyOptions("/bin/sh", workingDir)
        options.AcquireControllingTerminal = !OperatingSystem.IsMacOS()
        options.Arguments.Add("-c")
        options.Arguments.Add(
            "trap '' TERM HUP; (while [ ! -f release ]; do sleep 0.02; done; sleep 30 & echo $! > grandchild; " +
            "exit 0) </dev/null >/dev/null 2>&1 & echo CHILD_PID=$!; echo CHILD_DONE; exit 7"
        )
        return UnixPtySession.Start(options)
    }

    private async func ReleaseAfterRootExitAsync(session UnixPtySession, workingDir string) Task[DescendantEntry] {
        let root = await session.WaitForExitAsync().WaitAsync(TimeSpan.FromSeconds(5))
        let output = await session.WaitForOutputAsync("CHILD_DONE", TimeSpan.FromSeconds(5))
        let pid = ParseTaggedPid(output, "CHILD_PID=")
        let token = ProcessTreeScanner.TryReadProcessStartTimeToken(pid)
        if root.ExitCode != 7 || token == nil {
            throw InvalidOperationException("Expected root exit 7 and a live gated child, got $root and PID $pid.")
        }
        let child = DescendantEntry(pid, 1, token)
        File.WriteAllText(Path.Combine(workingDir, "release"), "")
        let timer = Stopwatch.StartNew()
        while ProcessTreeScanner.IsMatchingProcessLive(child) && timer.ElapsedMilliseconds < 5000L {
            await Task.Delay(10)
        }
        if ProcessTreeScanner.IsMatchingProcessLive(child) {
            throw TimeoutException("The intermediate child $pid did not exit before teardown.")
        }
        return child
    }

    public async func VerifyReparentedGrandchildAsync(workingDir string, disposeOnly bool) Task {
        using let session = StartGatedDescendant(workingDir)
        let child = await ReleaseAfterRootExitAsync(session, workingDir)
        let pid = int32.Parse(File.ReadAllText(Path.Combine(workingDir, "grandchild")).Trim())
        let token = ProcessTreeScanner.TryReadProcessStartTimeToken(pid)
        if token == nil {
            throw InvalidOperationException("Grandchild $pid was not alive before teardown.")
        }
        let grandchild = DescendantEntry(pid, 1, token)
        if OperatingSystem.IsLinux() &&
            (!ProcessTreeScanner.TryReadLinuxProcStatFull(pid, out _, out let ppid, out let pgid, out let sid, out _) ||
                ppid != GetLinuxSupervisorPid(session) || sid != session.ProcessId || pgid != session.ProcessGroupId) {
            throw InvalidOperationException("Grandchild $pid was not adopted in the original session.")
        }

        let otherOptions = UnixPtyOptions("/bin/sh", workingDir)
        otherOptions.Arguments.Add("-c")
        otherOptions.Arguments.Add("exec sleep 30")
        using let unrelated = UnixPtySession.Start(otherOptions)
        if disposeOnly {
            session.Dispose()
        } else {
            let result = await session.TeardownAsync(TimeSpan.FromMilliseconds(100)).WaitAsync(TimeSpan.FromSeconds(10))
            if result.GracefulExit || !(result.ForcedKillSent || result.SupervisorKillRequestQueued) ||
                !result.CapturedDescendants.Any(e -> e.Pid == pid && e.StartTimeToken == token) {
                throw InvalidOperationException("Expected forced teardown to capture the grandchild, got $result.")
            }
        }
        if ProcessTreeScanner.MatchesCapturedIdentity(child) || ProcessTreeScanner.MatchesCapturedIdentity(grandchild) ||
            ProcessTreeScanner.IsProcessPresent(session.ProcessId) || unrelated.HasExited {
            throw InvalidOperationException("Expected only the owned tree to be force-killed and reaped.")
        }
    }

    public async func VerifyLinuxReapsAdoptedChildrenAsync(workingDir string) Task {
        let options = UnixPtyOptions("/bin/sh", workingDir)
        options.Arguments.Add("-c")
        let gates = []string{"before", "after"}
        let helpers = gates.Select(gate ->
            "( (while [ ! -f $gate ]; do sleep 0.02; done) </dev/null >/dev/null 2>&1 & echo $gate=$!); "
        )
        options.Arguments.Add("trap '' HUP; " + string.Concat(helpers) + "echo HELPERS_READY; read stop; exit 7")
        using let session = UnixPtySession.Start(options)
        let output = await session.WaitForOutputAsync("HELPERS_READY", TimeSpan.FromSeconds(5))
        let supervisor = GetLinuxSupervisorPid(session)
        let children = List[DescendantEntry]()
        for gate in gates {
            let pid = ParseTaggedPid(output, "$gate=")
            if !ProcessTreeScanner.TryReadLinuxProcStat(pid, out let state, out let ppid, out let token) ||
                state == 'Z' || ppid != supervisor {
                throw InvalidOperationException("Expected helper $pid to be live and adopted by supervisor $supervisor.")
            }
            children.Add(DescendantEntry(pid, 1, token))
        }

        await ReleaseAndRequireReapedAsync(workingDir, "before", children[0])
        if session.HasExited {
            throw InvalidOperationException("The root exited before its first helper was reaped.")
        }
        session.WriteToMaster(System.Text.Encoding.UTF8.GetBytes("stop\n"))
        let status = await session.WaitForExitAsync().WaitAsync(TimeSpan.FromSeconds(5))
        if !ProcessTreeScanner.IsMatchingProcessLive(children[1]) {
            throw InvalidOperationException("The second helper did not survive root exit to exercise the reservation wait.")
        }
        await ReleaseAndRequireReapedAsync(workingDir, "after", children[1])
        if status.ExitCode != 7 || !ProcessTreeScanner.IsZombie(session.ProcessId) {
            throw InvalidOperationException("The supervisor did not preserve the root's waitable status: $status.")
        }
        session.Dispose()
        if ProcessTreeScanner.IsProcessPresent(session.ProcessId) {
            throw InvalidOperationException("Dispose did not release and reap the reserved root.")
        }
    }

    private async func ReleaseAndRequireReapedAsync(workingDir string, gate string, child DescendantEntry) Task {
        File.WriteAllText(Path.Combine(workingDir, gate), "")
        let timer = Stopwatch.StartNew()
        while ProcessTreeScanner.MatchesCapturedIdentity(child) && timer.ElapsedMilliseconds < 3000L {
            await Task.Delay(10)
        }
        if ProcessTreeScanner.MatchesCapturedIdentity(child) {
            throw InvalidOperationException("Supervisor left adopted helper ${child.Pid} present during the '$gate' wait.")
        }
    }

    private func GetLinuxSupervisorPid(session UnixPtySession) int32 {
        if !ProcessTreeScanner.TryReadLinuxProcStat(session.ProcessId, out _, out let ppid, out _) ||
            ppid <= 1 || ppid == Environment.ProcessId {
            throw InvalidOperationException("Expected command ${session.ProcessId} to have a separate supervisor.")
        }
        return ppid
    }

    public async func VerifyLinuxSupervisorLossAsync(workingDir string, executable string, prefix []string) Task {
        if !UnixPtySession.LinuxPidFdAvailable() {
            return
        }
        // Reap the orphan in an outer test supervisor rather than relying on container PID 1.
        let options = HelperOptions(workingDir, executable, prefix, "--lose-supervisor", workingDir)
        using let host = UnixPtySession.Start(options)
        let status = await host.WaitForExitAsync().WaitAsync(TimeSpan.FromSeconds(10))
        let output = await host.ReadAllOutputAsync().WaitAsync(TimeSpan.FromSeconds(5))
        if status.ExitCode != 0 {
            throw InvalidOperationException("Supervisor-loss helper failed:\n$output")
        }
        let pid = ParseTaggedPid(output, "CLEANED_ROOT=")
        let _ = await host.TeardownAsync(TimeSpan.FromSeconds(2)).WaitAsync(TimeSpan.FromSeconds(5))
        if ProcessTreeScanner.IsProcessPresent(pid) {
            throw InvalidOperationException("The outer test supervisor did not reap orphan $pid.")
        }
    }

    internal async func LoseSupervisorAsync(workingDir string) Task {
        let options = UnixPtyOptions("/bin/sh", workingDir)
        options.DisableLinuxPidFd = true
        options.Arguments.Add("-c")
        options.Arguments.Add("trap '' TERM HUP; echo ROOT_READY; read stop")
        using let session = UnixPtySession.Start(options)
        let _ = await session.WaitForOutputAsync("ROOT_READY", TimeSpan.FromSeconds(5))
        let supervisor = GetLinuxSupervisorPid(session)
        let token = ProcessTreeScanner.TryReadProcessStartTimeToken(session.ProcessId) ??
            throw InvalidOperationException("The PTY root was not running before supervisor shutdown.")
        if UnixPtyNative.Kill(supervisor, UnixPtyNative.SigKill) != 0 {
            throw InvalidOperationException("Could not stop the test supervisor $supervisor.")
        }
        try {
            let _ = await session.WaitForExitAsync().WaitAsync(TimeSpan.FromSeconds(5))
            throw InvalidOperationException("The supervisor's death was reported as command exit.")
        } catch (ex IOException) {
            if !ex.Message.Contains("without a complete exit status", StringComparison.Ordinal) {
                rethrow
            }
        }
        try {
            let _ = await session.TeardownAsync(TimeSpan.FromSeconds(1)).WaitAsync(TimeSpan.FromSeconds(5))
            throw InvalidOperationException("Teardown reported success after supervisor loss.")
        } catch (ex IOException) {
            if !ex.Message.Contains("without a complete exit status", StringComparison.Ordinal) {
                rethrow
            }
        }
        if session.HasExited || session.ExitReportCount != 0 ||
            ProcessTreeScanner.IsMatchingProcessLive(DescendantEntry(session.ProcessId, 0, token)) {
            throw InvalidOperationException("Supervisor loss published an exit or left the command root running.")
        }
        Console.WriteLine("CLEANED_ROOT=${session.ProcessId}")
    }

    public async func VerifyLinuxSupervisorLossAfterStatusAsync(workingDir string, executable string, prefix []string) Task {
        let options = HelperOptions(workingDir, executable, prefix, "--lose-supervisor-after-status", workingDir)
        using let host = UnixPtySession.Start(options)
        let status = await host.WaitForExitAsync().WaitAsync(TimeSpan.FromSeconds(10))
        let output = await host.ReadAllOutputAsync().WaitAsync(TimeSpan.FromSeconds(5))
        if status.ExitCode != 0 {
            throw InvalidOperationException("Post-status supervisor-loss helper failed:\n$output")
        }
        let pid = ParseTaggedPid(output, "CLEANED_CHILD=")
        let _ = await host.TeardownAsync(TimeSpan.FromSeconds(2)).WaitAsync(TimeSpan.FromSeconds(5))
        if ProcessTreeScanner.IsProcessPresent(pid) {
            throw InvalidOperationException("The outer test supervisor did not reap orphan $pid.")
        }
    }

    internal async func LoseSupervisorAfterStatusAsync(workingDir string) Task {
        let aborted = UnixPtyOptions("/bin/sh", workingDir)
        aborted.AcquireControllingTerminal = false
        aborted.AbortBeforePidTransfer = true
        aborted.Arguments.Add("-c")
        aborted.Arguments.Add("echo unexpected > ungated-exec")
        try {
            using let _ = UnixPtySession.Start(aborted)
            throw InvalidOperationException("Startup succeeded without an ownership transfer.")
        } catch (ex InvalidOperationException) {
            if !ex.Message.StartsWith("s3_pty_spawn(", StringComparison.Ordinal) {
                rethrow
            }
        }
        if File.Exists(Path.Combine(workingDir, "ungated-exec")) {
            throw InvalidOperationException("The startup command ran before the host received ownership.")
        }
        let options = UnixPtyOptions("/bin/sh", workingDir)
        options.DisableLinuxPidFd = true
        options.Arguments.Add("-c")
        options.Arguments.Add(
            "trap '' HUP; (trap '' TERM; touch ready; while [ ! -f stop ]; do sleep 0.02; done) " +
            "</dev/null >/dev/null 2>&1 & " +
            "echo CHILD_PID=$!; while [ ! -f ready ]; do sleep 0.02; done; echo ROOT_READY; read go; exit 37"
        )
        using let session = UnixPtySession.Start(options)
        try {
            let output = await session.WaitForOutputAsync("ROOT_READY", TimeSpan.FromSeconds(5))
            let supervisor = GetLinuxSupervisorPid(session)
            let pid = ParseTaggedPid(output, "CHILD_PID=")
            let token = ProcessTreeScanner.TryReadProcessStartTimeToken(pid) ??
                throw InvalidOperationException("The owned test descendant did not start.")
            let entry = DescendantEntry(pid, 1, token)
            session.WriteToMaster(Encoding.UTF8.GetBytes("go\n"))
            let status = await session.WaitForExitAsync().WaitAsync(TimeSpan.FromSeconds(5))
            if status.ExitCode != 37 || !ProcessTreeScanner.IsMatchingProcessLive(entry) ||
                UnixPtyNative.Kill(supervisor, UnixPtyNative.SigKill) != 0 {
                throw InvalidOperationException("Could not establish post-status supervisor loss with an owned live descendant.")
            }
            let deadline = Stopwatch.StartNew()
            while ProcessTreeScanner.IsProcessPresent(supervisor) && deadline.ElapsedMilliseconds < 3000L {
                await Task.Delay(20)
            }
            if ProcessTreeScanner.IsProcessPresent(supervisor) {
                throw TimeoutException("The stopped test supervisor was not reaped.")
            }
            try {
                let _ = await session.TeardownAsync(TimeSpan.FromSeconds(1)).WaitAsync(TimeSpan.FromSeconds(5))
                throw InvalidOperationException("Teardown reported success after losing the reservation.")
            } catch (ex IOException) {
                if !ex.Message.Contains("after reporting its exit status", StringComparison.Ordinal) {
                    rethrow
                }
            }
            let preserved = await session.WaitForExitAsync()
            if preserved.ExitCode != 37 || session.ExitReportCount != 1 || !ProcessTreeScanner.IsMatchingProcessLive(entry) {
                throw InvalidOperationException("Reservation loss changed the root exit status or signaled the child without a pidfd.")
            }
            Console.WriteLine("CLEANED_CHILD=$pid")
        } finally {
            File.WriteAllText(Path.Combine(workingDir, "stop"), "")
        }
    }

    public async func VerifyLinuxOrphanIsolationAsync(workingDir string, executable string, prefix []string) Task {
        // The outer supervisor is the test's reaper so even a container with a
        // non-reaping PID 1 does not accumulate the deliberately orphaned helper.
        let options = HelperOptions(workingDir, executable, prefix, "--create-unrelated-orphan", workingDir)
        using let host = UnixPtySession.Start(options)
        let status = await host.WaitForExitAsync().WaitAsync(TimeSpan.FromSeconds(10))
        let output = await host.ReadAllOutputAsync().WaitAsync(TimeSpan.FromSeconds(5))
        if status.ExitCode != 0 {
            throw InvalidOperationException("The PTY host adopted an unrelated orphan or disturbed its managed waiter:\n$output")
        }
        let pid = ParseTaggedPid(output, "UNRELATED_PID=")
        let _ = await host.TeardownAsync(TimeSpan.FromSeconds(2)).WaitAsync(TimeSpan.FromSeconds(5))
        if ProcessTreeScanner.IsProcessPresent(pid) {
            throw InvalidOperationException("The outer test supervisor did not reap orphan $pid.")
        }
    }

    internal async func CreateUnrelatedOrphanAsync(workingDir string) Task {
        let options = UnixPtyOptions("/bin/sh", workingDir)
        options.Arguments.Add("-c")
        options.Arguments.Add("exec sleep 30")
        using let session = UnixPtySession.Start(options)

        let helper = ProcessStartInfo("/bin/sh")
        helper.WorkingDirectory = workingDir
        helper.UseShellExecute = false
        helper.RedirectStandardOutput = true
        helper.ArgumentList.Add("-c")
        helper.ArgumentList.Add(
            "(while [ ! -f release-unrelated ]; do sleep 0.02; done) </dev/null >/dev/null 2>&1 & " +
            "echo UNRELATED_PID=$!; exit 23"
        )
        try {
            using let proc = Process.Start(helper) ?? throw InvalidOperationException("Could not start unrelated managed helper.")
            let output = await proc.StandardOutput.ReadToEndAsync().WaitAsync(TimeSpan.FromSeconds(5))
            let pid = ParseTaggedPid(output, "UNRELATED_PID=")
            await proc.WaitForExitAsync().WaitAsync(TimeSpan.FromSeconds(5))
            if proc.ExitCode != 23 ||
                !ProcessTreeScanner.TryReadLinuxProcStat(pid, out _, out let ppid, out _) ||
                ppid == Environment.ProcessId ||
                !UnixPtyNative.TryGetLinuxChildSubreaper(out let subreaper) || subreaper {
                throw InvalidOperationException("The PTY host changed subreaping, adopted the orphan, or lost the managed helper's exit status.")
            }
            Console.Write(output)
        } finally {
            File.WriteAllText(Path.Combine(workingDir, "release-unrelated"), "")
        }
    }

    public async func VerifyStdioRootOutsideGroupAsync(workingDir string, executable string, prefix []string) Task {
        if !ProcessTreeScanner.TryReadProcessGroupAndStartTime(Environment.ProcessId, out let hostGroup, out _, out _) {
            throw InvalidOperationException("Could not read the host's group.")
        }
        for disposeOnly in []bool{false, true} {
            let dir = Directory.CreateDirectory(Path.Combine(workingDir, if disposeOnly { "dispose" } else { "teardown" })).FullName
            let options = HelperOptions(dir, executable, prefix, "--hold-outside-group", hostGroup.ToString())
            options.AcquireControllingTerminal = false
            options.DisableLinuxPidFd = true
            using let session = UnixPtySession.Start(options)
            try {
                let _ = await session.WaitForOutputAsync("OUTSIDE_GROUP_READY", TimeSpan.FromSeconds(5))
                if !ProcessTreeScanner.TryReadProcessGroupAndStartTime(session.ProcessId, out let group, out _, out _) ||
                    group != hostGroup || group == session.ProcessGroupId {
                    throw InvalidOperationException("The stdio-only command did not leave its original group.")
                }
                if disposeOnly {
                    session.Dispose()
                } else {
                    let result = await session.TeardownAsync(TimeSpan.FromMilliseconds(100)).WaitAsync(TimeSpan.FromSeconds(5))
                    if result.GracefulExit || !(result.ForcedKillSent || result.SupervisorKillRequestQueued) {
                        throw InvalidOperationException("Expected to escalate to SIGKILL for the stdio-only root.")
                    }
                }
                let status = await session.WaitForExitAsync().WaitAsync(TimeSpan.FromSeconds(5))
                if status.Signal != UnixPtyNative.SigKill || ProcessTreeScanner.IsProcessPresent(session.ProcessId) {
                    throw InvalidOperationException("The escaped stdio-only root was not killed and reaped: $status.")
                }
            } finally {
                File.WriteAllText(Path.Combine(dir, "stop"), "")
            }
        }
    }

    public async func VerifyCooperativeStdioRootOutsideGroupAsync(workingDir string, executable string, prefix []string) Task {
        if !ProcessTreeScanner.TryReadProcessGroupAndStartTime(Environment.ProcessId, out let hostGroup, out _, out _) {
            throw InvalidOperationException("Could not read the host's group.")
        }
        let options = HelperOptions(workingDir, executable, prefix, "--cooperate-outside-group", hostGroup.ToString())
        options.AcquireControllingTerminal = false
        options.DisableLinuxPidFd = true
        using let session = UnixPtySession.Start(options)
        let _ = await session.WaitForOutputAsync("OUTSIDE_GROUP_READY", TimeSpan.FromSeconds(5))
        if !ProcessTreeScanner.TryReadProcessGroupAndStartTime(session.ProcessId, out let group, out _, out _) ||
            group != hostGroup || group == session.ProcessGroupId {
            throw InvalidOperationException("The cooperative stdio-only root did not leave its original group.")
        }
        let result = await session.TeardownAsync(TimeSpan.FromSeconds(2)).WaitAsync(TimeSpan.FromSeconds(5))
        if !result.GracefulExit || result.ForcedKillSent || result.ExitStatus.ExitCode != 0 {
            throw InvalidOperationException("Expected the escaped root to exit gracefully on SIGTERM, got $result.")
        }
    }

    internal func HoldOutsideGroup(group int32, exitOnTerm bool) {
        let err = S3PtyShimNative.SetProcessGroup(group)
        if err != 0 {
            throw InvalidOperationException("setpgid(0, $group) failed with errno $err.")
        }
        var termReceived = 0
        using let registration = PosixSignalRegistration.Create(PosixSignal.SIGTERM, ctx -> {
            ctx.Cancel = true
            let _ = Interlocked.Exchange(ref termReceived, 1)
        })
        Console.WriteLine("OUTSIDE_GROUP_READY")
        while !(exitOnTerm && Volatile.Read(in termReceived) != 0) && !File.Exists("stop") {
            Thread.Sleep(20)
        }
    }

    private func HelperOptions(workingDir string, executable string, prefix []string, command string, arg string) UnixPtyOptions {
        let options = UnixPtyOptions(executable, workingDir)
        options.Arguments.AddRange(prefix)
        options.Arguments.Add(command)
        options.Arguments.Add(arg)
        return options
    }

    private func ParseTaggedPid(output string, prefix string) int32 {
        for line in NormalizePtyLines(output) {
            let idx = line.IndexOf(prefix, StringComparison.Ordinal)
            if idx >= 0 {
                let raw = line.Substring(idx + prefix.Length).Trim()
                if int32.TryParse(raw, out let pid) && pid > 1 {
                    return pid
                }
            }
        }
        throw InvalidOperationException("Could not parse '$prefix<pid>' from PTY output:\n$output")
    }

    // Acceptance Test 6: Child exit status reported ONCE with .NET runtime's SIGCHLD handling active.
    public async func VerifySingleExitReportWithDotNetSigchldActiveAsync(workingDir string) Task {
        let sh = ResolveExecutable([]string{"/bin/sh"})

        // Activate .NET runtime's SIGCHLD handler via Process.Start() BEFORE PTY spawn.
        RunManagedHelperProcess(sh, "echo before-pty")

        var callbackCount = 0
        let callbackCompleted = TaskCompletionSource[PtyExitStatus](TaskCreationOptions.RunContinuationsAsynchronously)
        let started = TaskCompletionSource[UnixPtySession](TaskCreationOptions.RunContinuationsAsynchronously)

        let options = UnixPtyOptions(sh, workingDir)
        options.Arguments.Add("-c")
        options.Arguments.Add("read trigger; exit 42")
        options.OnExit = (st PtyExitStatus) -> {
            try {
                let session = started.Task.GetAwaiter().GetResult()
                let visibleAtEntry = session.HasExited
                let published = session.WaitForExitAsync().WaitAsync(TimeSpan.FromSeconds(2)).GetAwaiter().GetResult()
                if !visibleAtEntry || !Object.ReferenceEquals(st, published) {
                    throw InvalidOperationException("OnExit ran before the session published its exit status.")
                }
                let _ = Interlocked.Increment(ref callbackCount)
                let _ = callbackCompleted.TrySetResult(st)
            } catch (ex Exception) {
                let _ = callbackCompleted.TrySetException(ex)
            }
        }

        using let session = UnixPtySession.Start(options)
        let _ = started.TrySetResult(session)
        let token = ProcessTreeScanner.TryReadProcessStartTimeToken(session.ProcessId) ??
            throw InvalidOperationException("The PTY root was not available before exit.")
        let root = DescendantEntry(session.ProcessId, 0, token)

        // Also run a concurrent Process.Start() child WHILE the PTY child is alive and exiting.
        let managedWhileRunning = Task.Run(() -> RunManagedHelperProcess(sh, "echo during-pty"))
        session.WriteToMaster(System.Text.Encoding.UTF8.GetBytes("exit\n"))

        using let cts = CancellationTokenSource(TimeSpan.FromSeconds(10))
        let exitStatus = await session.WaitForExitAsync(cts.Token)
        let callbackStatus = await callbackCompleted.Task.WaitAsync(cts.Token)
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
        if Volatile.Read(in callbackCount) != 1 || callbackStatus.ExitCode != 42 {
            throw InvalidOperationException(
                "Expected OnExit callback count 1 with code 42, got count=${Volatile.Read(in callbackCount)} code=${callbackStatus.ExitCode}."
            )
        }
        if !ProcessTreeScanner.IsProcessPresent(root.Pid) {
            throw InvalidOperationException("Exit reporting released the root reservation before explicit teardown.")
        }
        let cleanup = await session.TeardownAsync(TimeSpan.FromSeconds(1)).WaitAsync(cts.Token)
        if !cleanup.GracefulExit || !Object.ReferenceEquals(exitStatus, cleanup.ExitStatus) ||
            ProcessTreeScanner.MatchesCapturedIdentity(root) {
            throw InvalidOperationException("Explicit teardown did not release the reserved root and preserve its reported status.")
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
            case "--verify-single-sigterm" {
                SpikeS3AcceptanceChecks.VerifySingleSigtermAsync(workDir).GetAwaiter().GetResult()
                Console.WriteLine("PASS:single-sigterm")
                return 0
            }
            case "--verify-unconfirmed-teardown" {
                SpikeS3AcceptanceChecks.VerifyUnconfirmedTeardownKeepsReservationAsync(workDir).GetAwaiter().GetResult()
                Console.WriteLine("PASS:unconfirmed-teardown")
                return 0
            }
            case "--verify-escaped-descendant" {
                SpikeS3AcceptanceChecks.VerifyLinuxEscapedDescendantAsync(workDir).GetAwaiter().GetResult()
                Console.WriteLine("PASS:escaped-descendant")
                return 0
            }
            case "--verify-late-same-group-term" {
                SpikeS3AcceptanceChecks.VerifyLateSameGroupChildReceivesSigtermOnceAsync(workDir).GetAwaiter().GetResult()
                Console.WriteLine("PASS:late-same-group-term")
                return 0
            }
            case "--verify-snapshot-gap" {
                SpikeS3AcceptanceChecks.VerifyForkBetweenSnapshotAndSignalAsync(workDir).GetAwaiter().GetResult()
                Console.WriteLine("PASS:snapshot-gap")
                return 0
            }
            case "--verify-fallback-term" {
                SpikeS3AcceptanceChecks.VerifyFallbackDoesNotRepeatGroupTermAsync(workDir).GetAwaiter().GetResult()
                Console.WriteLine("PASS:fallback-term")
                return 0
            }
            case "--verify-grace-handoff" {
                SpikeS3AcceptanceChecks.VerifyGraceSurvivesDescendantHandoffAsync(workDir).GetAwaiter().GetResult()
                Console.WriteLine("PASS:grace-handoff")
                return 0
            }
            case "--verify-escaped-cleanup-failure" {
                SpikeS3AcceptanceChecks.VerifyEscapedDescendantSurfacesCleanupFailureAsync(workDir).GetAwaiter().GetResult()
                Console.WriteLine("PASS:escaped-cleanup-failure")
                return 0
            }
            case "--verify-surviving-descendant" {
                SpikeS3AcceptanceChecks.VerifySurvivingDescendantKilledWhenRootExitsOnSigtermAsync(workDir).GetAwaiter().GetResult()
                Console.WriteLine("PASS:surviving-descendant")
                return 0
            }
            case "--verify-sigterm-spawn" {
                SpikeS3AcceptanceChecks.VerifyRootSigtermHandlerSpawnsSurvivingChildAsync(workDir).GetAwaiter().GetResult()
                Console.WriteLine("PASS:sigterm-spawn")
                return 0
            }
            case "--verify-post-exit-teardown" {
                SpikeS3AcceptanceChecks.VerifyTeardownAfterRootExitAsync(workDir).GetAwaiter().GetResult()
                Console.WriteLine("PASS:post-exit-teardown")
                return 0
            }
            case "--verify-grandchild" {
                SpikeS3AcceptanceChecks.VerifyReparentedGrandchildAsync(workDir, false).GetAwaiter().GetResult()
                Console.WriteLine("PASS:grandchild")
                return 0
            }
            case "--verify-dispose-grandchild" {
                SpikeS3AcceptanceChecks.VerifyReparentedGrandchildAsync(workDir, true).GetAwaiter().GetResult()
                Console.WriteLine("PASS:dispose-grandchild")
                return 0
            }
            case "--verify-reap-adopted-children" {
                SpikeS3AcceptanceChecks.VerifyLinuxReapsAdoptedChildrenAsync(workDir).GetAwaiter().GetResult()
                Console.WriteLine("PASS:reap-adopted-children")
                return 0
            }
            case "--verify-supervisor-loss" {
                SpikeS3AcceptanceChecks.VerifyLinuxSupervisorLossAsync(workDir, Environment.ProcessPath!!, Array.Empty[string]()).GetAwaiter().GetResult()
                Console.WriteLine("PASS:supervisor-loss")
                return 0
            }
            case "--lose-supervisor" {
                SpikeS3AcceptanceChecks.LoseSupervisorAsync(workDir).GetAwaiter().GetResult()
                return 0
            }
            case "--verify-supervisor-loss-after-status" {
                SpikeS3AcceptanceChecks.VerifyLinuxSupervisorLossAfterStatusAsync(workDir, Environment.ProcessPath!!, Array.Empty[string]()).GetAwaiter().GetResult()
                Console.WriteLine("PASS:supervisor-loss-after-status")
                return 0
            }
            case "--lose-supervisor-after-status" {
                SpikeS3AcceptanceChecks.LoseSupervisorAfterStatusAsync(workDir).GetAwaiter().GetResult()
                return 0
            }
            case "--verify-orphan-isolation" {
                SpikeS3AcceptanceChecks.VerifyLinuxOrphanIsolationAsync(workDir, Environment.ProcessPath!!, Array.Empty[string]()).GetAwaiter().GetResult()
                Console.WriteLine("PASS:orphan-isolation")
                return 0
            }
            case "--create-unrelated-orphan" {
                SpikeS3AcceptanceChecks.CreateUnrelatedOrphanAsync(workDir).GetAwaiter().GetResult()
                return 0
            }
            case "--verify-escaped-stdio-root" {
                SpikeS3AcceptanceChecks.VerifyStdioRootOutsideGroupAsync(workDir, Environment.ProcessPath!!, Array.Empty[string]()).GetAwaiter().GetResult()
                Console.WriteLine("PASS:escaped-stdio-root")
                return 0
            }
            case "--hold-outside-group" {
                SpikeS3AcceptanceChecks.HoldOutsideGroup(int32.Parse(args[1]), false)
                return 0
            }
            case "--verify-cooperative-stdio-root" {
                SpikeS3AcceptanceChecks.VerifyCooperativeStdioRootOutsideGroupAsync(workDir, Environment.ProcessPath!!, Array.Empty[string]()).GetAwaiter().GetResult()
                Console.WriteLine("PASS:cooperative-stdio-root")
                return 0
            }
            case "--cooperate-outside-group" {
                SpikeS3AcceptanceChecks.HoldOutsideGroup(int32.Parse(args[1]), true)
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
