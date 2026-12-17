package Galaxy.Spikes.S6.Tests

import Galaxy.Base.Time
import Galaxy.Testing.Common
import System
import System.Diagnostics
import System.Threading.Tasks
import Xunit
import Xunit.Abstractions

public class SpikeS6Tests : IClassFixture[S6BuildFixture] {
    private let fixture S6BuildFixture
    private let output ITestOutputHelper

    public init(fixture S6BuildFixture, output ITestOutputHelper) {
        this.fixture = fixture
        this.output = output
    }

    @Fact
    public async func ExportTable_ReleaseAndTestHooksBuilds_ContainExactFiveGalaxyRuntimeSymbols() Task {
        let releaseReport = await NativeToolchain.InspectExportsAsync(
            fixture.ReleaseLibraryPath,
            fixture.ScratchDirectory
        )
        output.WriteLine("[Release] rid=${fixture.TargetRid} tool=${releaseReport.InspectorCommand}")
        output.WriteLine(releaseReport.RawOutput.Trim())
        Console.WriteLine("[S6-EXPORTS][Release][${fixture.TargetRid}] tool=${releaseReport.InspectorCommand} galaxy=${string.Join(",", releaseReport.GalaxyRuntimeExports)} user=${string.Join(",", releaseReport.UserDefinedExports)}")

        Assert.Equal(NativeToolchain.ExpectedGalaxyExports, releaseReport.GalaxyRuntimeExports)
        Assert.Equal(NativeToolchain.ExpectedGalaxyExports, releaseReport.UserDefinedExports)

        let hooksReport = await NativeToolchain.InspectExportsAsync(
            fixture.TestHooksLibraryPath,
            fixture.ScratchDirectory
        )
        output.WriteLine("[Debug+TestHooks] rid=${fixture.TargetRid} tool=${hooksReport.InspectorCommand}")
        output.WriteLine(hooksReport.RawOutput.Trim())
        Console.WriteLine("[S6-EXPORTS][Debug+TestHooks][${fixture.TargetRid}] tool=${hooksReport.InspectorCommand} galaxy=${string.Join(",", hooksReport.GalaxyRuntimeExports)} user=${string.Join(",", hooksReport.UserDefinedExports)}")

        Assert.Equal(NativeToolchain.ExpectedGalaxyExports, hooksReport.GalaxyRuntimeExports)
        Assert.Equal(NativeToolchain.ExpectedGalaxyExports, hooksReport.UserDefinedExports)
    }

    @Fact
    public async func ThreeChunkFramedPing_OverwritesBuffersImmediately_AndDeliversOnSingleDedicatedNonCallerThread() Task {
        let result = await RunHarnessAsync(fixture.ReleaseLibraryPath, "ping-and-thread")
        Assert.True(
            result.ExitCode == 0,
            "Harness 'ping-and-thread' failed (exit=${result.ExitCode}).\nSTDOUT:\n${result.StdoutUtf8}\nSTDERR:\n${result.StderrUtf8}"
        )
        Assert.Contains("PASS ping-and-thread", result.StdoutUtf8, StringComparison.Ordinal)
    }

    @Fact
    public async func ReentrantClose_ReturnsFalseInsideCallback_AndTrueAfterCallbackReturns() Task {
        let result = await RunHarnessAsync(fixture.ReleaseLibraryPath, "reentrant-close")
        Assert.True(
            result.ExitCode == 0,
            "Harness 'reentrant-close' failed (exit=${result.ExitCode}).\nSTDOUT:\n${result.StdoutUtf8}\nSTDERR:\n${result.StderrUtf8}"
        )
        Assert.Contains("PASS reentrant-close", result.StdoutUtf8, StringComparison.Ordinal)
    }

    @Fact
    public async func BlockedDeliveryClose_TimesOutAtFiveSecondsOnInjectedClock_AndSucceedsAfterUnblock() Task {
        let clock = ManualTimeProvider(DateTimeOffset(2026, 12, 16, 0, 0, 0, TimeSpan.Zero))
        let callbackBlocked = TaskCompletionSource[bool](TaskCreationOptions.RunContinuationsAsynchronously)
        let closeWaitArmed = TaskCompletionSource[bool](TaskCreationOptions.RunContinuationsAsynchronously)
        let closeTimedOut = TaskCompletionSource[bool](TaskCreationOptions.RunContinuationsAsynchronously)

        let opts = ChildProcessOptions(fixture.HarnessExecutablePath)
        opts.WorkingDirectory = fixture.ScratchDirectory
        opts.Arguments.Add(fixture.TestHooksLibraryPath)
        opts.Arguments.Add("blocked-close-timeout")
        opts.TimeProvider = clock
        opts.EnableClockHook = true
        opts.Timeout = TimeSpan.FromSeconds(120)
        opts.OnStdoutLine = (line string) -> {
            let trimmed = line.Trim()
            if string.Equals(trimmed, "CALLBACK_BLOCKED", StringComparison.Ordinal) {
                let _ = callbackBlocked.TrySetResult(true)
            } else if string.Equals(trimmed, "CLOSE_TIMED_OUT", StringComparison.Ordinal) {
                let _ = closeTimedOut.TrySetResult(true)
            }
        }
        opts.OnStderrLine = (line string) -> {
            if string.Equals(line.Trim(), "GALAXY_S6_CLOSE_WAIT_ARMED", StringComparison.Ordinal) {
                let _ = closeWaitArmed.TrySetResult(true)
            }
        }

        let wallWatch = Stopwatch.StartNew()
        using let running = ChildProcessRunner.Start(opts)
        let _ = await callbackBlocked.Task.WaitAsync(TimeSpan.FromSeconds(30))
        let _ = await closeWaitArmed.Task.WaitAsync(TimeSpan.FromSeconds(30))

        // Just before 5 s on the injected clock, connection_close must still be waiting.
        clock.Advance(TimeSpan.FromMilliseconds(4900))
        await Task.Delay(150)
        Assert.False(closeTimedOut.Task.IsCompleted, "connection_close returned before the 5 s close timeout elapsed.")

        // Crossing 5.0 s on the injected clock must immediately expire the close wait and return 0.
        clock.Advance(TimeSpan.FromMilliseconds(100))
        let _ = await closeTimedOut.Task.WaitAsync(TimeSpan.FromSeconds(15))

        let result = await running.WaitForExitAsync().WaitAsync(TimeSpan.FromSeconds(30))
        wallWatch.Stop()

        Assert.True(
            result.ExitCode == 0,
            "Harness 'blocked-close-timeout' failed (exit=${result.ExitCode}).\nSTDOUT:\n${result.StdoutUtf8}\nSTDERR:\n${result.StderrUtf8}"
        )
        Assert.False(result.TimedOut)
        Assert.Contains("PASS blocked-close-timeout", result.StdoutUtf8, StringComparison.Ordinal)
        Assert.True(
            wallWatch.Elapsed < TimeSpan.FromSeconds(20),
            "5 s close wait took unexpectedly long in wall time: ${wallWatch.Elapsed}."
        )
    }

    @Fact
    public async func ForcedInternalFault_ReturnsFalseAtCAbiBoundary_AndSubsequentCallsSucceed() Task {
        let result = await RunHarnessAsync(fixture.ReleaseLibraryPath, "forced-fault")
        Assert.True(
            result.ExitCode == 0,
            "Harness 'forced-fault' failed (exit=${result.ExitCode}).\nSTDOUT:\n${result.StdoutUtf8}\nSTDERR:\n${result.StderrUtf8}"
        )
        Assert.Contains("PASS forced-fault", result.StdoutUtf8, StringComparison.Ordinal)
    }

    @Fact
    public async func ReleaseBuild_CompilesOutTestClockHook_AndContainsExceptionAtHostStart() Task {
        let opts = ChildProcessOptions(fixture.HarnessExecutablePath)
        opts.WorkingDirectory = fixture.ScratchDirectory
        opts.Arguments.Add(fixture.ReleaseLibraryPath)
        opts.Arguments.Add("release-rejects-clock-hook")
        opts.EnvironmentVariables[RuntimeClock.HookEnvironmentVariable] = "127.0.0.1:1;tok"
        opts.Timeout = TimeSpan.FromSeconds(30)

        let result = await ChildProcessRunner.RunAsync(opts)
        Assert.True(
            result.ExitCode == 0,
            "Harness 'release-rejects-clock-hook' failed (exit=${result.ExitCode}).\nSTDOUT:\n${result.StdoutUtf8}\nSTDERR:\n${result.StderrUtf8}"
        )
        Assert.Contains("PASS release-rejects-clock-hook", result.StdoutUtf8, StringComparison.Ordinal)
    }

    @Fact
    public async func OversizedCompleteHeader_Exceeding64KiB_IsRejectedAndConnectionRecovers() Task {
        let result = await RunHarnessAsync(fixture.ReleaseLibraryPath, "oversized-header")
        Assert.True(
            result.ExitCode == 0,
            "Harness 'oversized-header' failed (exit=${result.ExitCode}).\nSTDOUT:\n${result.StdoutUtf8}\nSTDERR:\n${result.StderrUtf8}"
        )
        Assert.Contains("PASS oversized-header", result.StdoutUtf8, StringComparison.Ordinal)
    }

    private async func RunHarnessAsync(libraryPath string, scenario string) Task[ChildProcessResult] {
        let opts = ChildProcessOptions(fixture.HarnessExecutablePath)
        opts.WorkingDirectory = fixture.ScratchDirectory
        opts.Arguments.Add(libraryPath)
        opts.Arguments.Add(scenario)
        opts.Timeout = TimeSpan.FromSeconds(60)
        return await ChildProcessRunner.RunAsync(opts)
    }
}
