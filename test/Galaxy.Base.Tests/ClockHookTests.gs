package Galaxy.Base.Tests

import Galaxy.Base.Time
import Galaxy.Testing.Common
import System
import System.Diagnostics
import System.IO
import System.Threading.Tasks
import Xunit

public class ClockHookTests {
    @Fact
    public async func TestHooksBuild_ChildWaiting60s_CompletesPromptlyWhenClockAdvances() Task {
        let root = RepoPaths.FindRepoRoot()
        using let temp = TestTempDirectory("clock-hook-enabled")
        let fixtureDll = await ChildProcessRunnerTests.BuildTestChildFixtureAsync(
            root,
            temp.ChildPath("artifacts"),
            "Debug",
            true
        )

        // Verify test hooks are compiled into the GalaxyTestHooks=true Debug build.
        let inspectOptions = ChildProcessOptions(RepoPaths.ResolveDotnetPath())
        inspectOptions.WorkingDirectory = root
        inspectOptions.Arguments.Add(fixtureDll)
        inspectOptions.Arguments.Add("inspect-hooks")
        let inspectResult = await ChildProcessRunner.RunAsync(inspectOptions)
        Assert.Equal(0, inspectResult.ExitCode)
        Assert.Contains("HOOKS_COMPILED=True", inspectResult.StdoutUtf8, StringComparison.Ordinal)
        Assert.Contains("CLIENT_TYPE_PRESENT=True", inspectResult.StdoutUtf8, StringComparison.Ordinal)

        // Launch child waiting 60 s on the injected clock and advance it deterministically.
        let clock = ManualTimeProvider(DateTimeOffset(2026, 12, 16, 0, 0, 0, TimeSpan.Zero))
        let waitingReady = TaskCompletionSource[bool](TaskCreationOptions.RunContinuationsAsynchronously)

        let options = ChildProcessOptions(RepoPaths.ResolveDotnetPath())
        options.WorkingDirectory = root
        options.Arguments.Add(fixtureDll)
        options.Arguments.Add("sleep-clock")
        options.Arguments.Add("60")
        options.TimeProvider = clock
        options.EnableClockHook = true
        options.Timeout = TimeSpan.FromSeconds(120)
        options.OnStdoutLine = (line string) -> {
            if string.Equals(line.Trim(), "WAITING", StringComparison.Ordinal) {
                let _ = waitingReady.TrySetResult(true)
            }
        }

        let wallWatch = Stopwatch.StartNew()
        using let running = ChildProcessRunner.Start(options)
        let _ = await waitingReady.Task.WaitAsync(TimeSpan.FromSeconds(30))
        if let server = running.ClockServer {
            Assert.True(server.WaitForClientConnected(TimeSpan.FromSeconds(10)))
        } else {
            Assert.Fail("Expected ClockServer to be initialized when EnableClockHook is true.")
        }

        clock.Advance(TimeSpan.FromSeconds(60))

        let result = await running.WaitForExitAsync().WaitAsync(TimeSpan.FromSeconds(15))
        wallWatch.Stop()

        Assert.Equal(0, result.ExitCode)
        Assert.False(result.TimedOut)
        Assert.Contains("DONE ${clock.GetUtcNow().UtcTicks}", result.StdoutUtf8, StringComparison.Ordinal)
        Assert.True(wallWatch.Elapsed < TimeSpan.FromSeconds(20), "60 s clock wait took too long in wall time: ${wallWatch.Elapsed}.")
    }

    @Fact
    public async func EarlierListenerReentrantAdvanceWithClientHandshake_NeverSendsBackwardSetAndCompletesCleanly() Task {
        let root = RepoPaths.FindRepoRoot()
        using let temp = TestTempDirectory("clock-hook-reentrant-listener")
        let fixtureDll = await ChildProcessRunnerTests.BuildTestChildFixtureAsync(
            root,
            temp.ChildPath("artifacts"),
            "Debug",
            true
        )

        let clock = ManualTimeProvider(DateTimeOffset(2026, 12, 16, 0, 0, 0, TimeSpan.Zero))
        let waitingReady = TaskCompletionSource[bool](TaskCreationOptions.RunContinuationsAsynchronously)
        var earlierListenerTriggered = false
        var childHandle RunningChildProcess? = nil

        // Subscribe an earlier listener BEFORE server registers its advance listener.
        // During Advance(10s), activeEarlierSub runs first in the +10s snapshot, re-entrantly advances +5s,
        // and connects the child to server (receiving INIT at +15s). Next in the SAME +10s snapshot,
        // server's listener runs with notifiedTicks=+10s while the child's clock is already at +15s!
        var preServer ClockHookServer? = nil
        using let activeEarlierSub = clock.SubscribeAdvance((_) -> {
            if !earlierListenerTriggered {
                earlierListenerTriggered = true
                clock.Advance(TimeSpan.FromSeconds(5))

                let options = ChildProcessOptions(RepoPaths.ResolveDotnetPath())
                options.WorkingDirectory = root
                options.Arguments.Add(fixtureDll)
                options.Arguments.Add("sleep-clock")
                options.Arguments.Add("60")
                options.EnvironmentVariables[RuntimeClock.HookEnvironmentVariable] = preServer!!.EndpointSpec
                options.Timeout = TimeSpan.FromSeconds(120)
                options.TimeProvider = clock
                options.OnStdoutLine = (line string) -> {
                    if string.Equals(line.Trim(), "WAITING", StringComparison.Ordinal) {
                        let _ = waitingReady.TrySetResult(true)
                    }
                }
                let started = ChildProcessRunner.Start(options)
                childHandle = started
                Assert.True(waitingReady.Task.Wait(TimeSpan.FromSeconds(30)), "Child did not report WAITING.")
                Assert.True(preServer!!.WaitForClientConnected(TimeSpan.FromSeconds(10)))
            }
        })

        using let server = ClockHookServer(clock)
        preServer = server

        try {
            // Triggers activeEarlierSub (+10s -> re-entrant +5s -> child connects at +15s -> server receives +10s callback).
            clock.Advance(TimeSpan.FromSeconds(10))

            Assert.True(childHandle != nil)
            // Advance 60s more; child must NOT have crashed from a backward SET and must complete cleanly!
            clock.Advance(TimeSpan.FromSeconds(60))

            let result = await childHandle!!.WaitForExitAsync().WaitAsync(TimeSpan.FromSeconds(15))
            Assert.Equal(0, result.ExitCode)
            Assert.False(result.TimedOut)
            Assert.Contains("DONE ${clock.GetUtcNow().UtcTicks}", result.StdoutUtf8, StringComparison.Ordinal)
        } finally {
            childHandle?.Dispose()
        }
    }

    @Fact
    public async func ReleaseBuild_CompilesOutGalaxyTestHooks_AndRejectsHook() Task {
        let root = RepoPaths.FindRepoRoot()
        using let temp = TestTempDirectory("clock-hook-release")
        let fixtureDll = await ChildProcessRunnerTests.BuildTestChildFixtureAsync(
            root,
            temp.ChildPath("artifacts"),
            "Release",
            false
        )

        // 1. Verify hook client type is completely absent from the Release assembly.
        let inspectOptions = ChildProcessOptions(RepoPaths.ResolveDotnetPath())
        inspectOptions.WorkingDirectory = root
        inspectOptions.Arguments.Add(fixtureDll)
        inspectOptions.Arguments.Add("inspect-hooks")
        let inspectResult = await ChildProcessRunner.RunAsync(inspectOptions)
        Assert.Equal(0, inspectResult.ExitCode)
        Assert.Contains("HOOKS_COMPILED=False", inspectResult.StdoutUtf8, StringComparison.Ordinal)
        Assert.Contains("CLIENT_TYPE_PRESENT=False", inspectResult.StdoutUtf8, StringComparison.Ordinal)

        // 2. Verify passing the clock hook env var to the Release executable is explicitly rejected.
        let clock = ManualTimeProvider()
        let runOptions = ChildProcessOptions(RepoPaths.ResolveDotnetPath())
        runOptions.WorkingDirectory = root
        runOptions.Arguments.Add(fixtureDll)
        runOptions.Arguments.Add("sleep-clock")
        runOptions.Arguments.Add("60")
        runOptions.TimeProvider = clock
        runOptions.EnableClockHook = true

        let runResult = await ChildProcessRunner.RunAsync(runOptions)
        Assert.NotEqual(0, runResult.ExitCode)
        Assert.Contains("NotSupportedException", runResult.StderrUtf8, StringComparison.Ordinal)
        Assert.Contains(RuntimeClock.HookEnvironmentVariable, runResult.StderrUtf8, StringComparison.Ordinal)

        // 3. Verify MSBuild rejects enabling GalaxyTestHooks in a Release build.
        let rejectArtifacts = temp.ChildPath("reject-release-hooks")
        let buildOptions = ChildProcessOptions(RepoPaths.ResolveDotnetPath())
        buildOptions.WorkingDirectory = root
        buildOptions.EnvironmentVariables["MSBUILDDISABLENODEREUSE"] = "1"
        buildOptions.Arguments.Add("build")
        buildOptions.Arguments.Add(Path.Combine(root, "src", "Galaxy.Base", "Galaxy.Base.gsproj"))
        buildOptions.Arguments.Add("-c")
        buildOptions.Arguments.Add("Release")
        buildOptions.Arguments.Add("-p:GalaxyTestHooks=true")
        buildOptions.Arguments.Add("--nologo")
        buildOptions.Arguments.Add("-nr:false")
        buildOptions.Arguments.Add("-p:UseArtifactsOutput=true")
        buildOptions.Arguments.Add("-p:ArtifactsPath=$rejectArtifacts")

        let buildResult = await ChildProcessRunner.RunAsync(buildOptions)
        let buildOutput = buildResult.StdoutUtf8 + "\n" + buildResult.StderrUtf8
        Assert.NotEqual(0, buildResult.ExitCode)
        Assert.Contains("GalaxyTestHooks cannot be enabled in Release builds.", buildOutput, StringComparison.Ordinal)
    }
}
