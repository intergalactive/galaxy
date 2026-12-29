package Galaxy.Base.Tests

import Galaxy.Base.Time
import Galaxy.Testing.Common
import System
import System.Diagnostics
import System.IO
import System.Net
import System.Net.Sockets
import System.Threading.Tasks
import Xunit
import Xunit.Abstractions

public class ClockHookTests {
    private let output ITestOutputHelper

    public init(output ITestOutputHelper) {
        this.output = output
    }

    @Fact
    public async func DisposingClockServerClosesAHandshakeStillWaitingForReady() Task {
        using let server = ClockHookServer(ManualTimeProvider(DateTimeOffset.UnixEpoch))
        using let client = TcpClient()
        await DisposeBeforeReady(server, client).WaitAsync(TestLiveness.Watchdog)
    }

    private async func DisposeBeforeReady(server ClockHookServer, client TcpClient) Task {
        let endpoint = server.EndpointSpec.Split(';')
        let port = int32.Parse(endpoint[0].Split(':')[1])
        await client.ConnectAsync(IPAddress.Loopback, port)
        let stream = client.GetStream()
        using let reader = StreamReader(stream)
        using let writer = StreamWriter(stream)
        await writer.WriteLineAsync("HELLO " + endpoint[1])
        await writer.FlushAsync()
        Assert.StartsWith("INIT ", await reader.ReadLineAsync())
        let ready = server.WaitForClientConnectedAsync()
        Assert.False(ready.IsCompleted)
        await TestLiveness.RunDedicated(() -> server.Dispose())
        Assert.False(await ready)
    }

    @Fact
    public async func TestHooksBuild_ChildWaiting60s_CompletesWhenClockAdvances() Task {
        let root = RepoPaths.FindRepoRoot()
        let fixtureDll = FixtureDll("TestChildFixture")

        // Verify test hooks are compiled into the GalaxyTestHooks=true Debug build.
        let inspectOptions = ChildProcessOptions(RepoPaths.ResolveDotnetPath())
        inspectOptions.WorkingDirectory = root
        inspectOptions.Arguments.Add(fixtureDll)
        inspectOptions.Arguments.Add("inspect-hooks")
        let inspectDiagnostics = ChildClockDiagnostics(inspectOptions)
        var inspectResult ChildProcessResult? = nil
        {
            // Disposal kills the inspect child's tree if the exit bound trips.
            await using let inspecting = inspectDiagnostics.Attach(ChildProcessRunner.Start(inspectOptions))
            inspectResult = await inspectDiagnostics.WaitAsync("inspect-hooks child exit",
                inspecting.WaitForExitAsync(), TestLiveness.Watchdog)
        }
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

        let diagnostics = ChildClockDiagnostics(options, output)
        await using let running = diagnostics.Attach(ChildProcessRunner.Start(options))
        let _ = await diagnostics.WaitAsync("child WAITING stdout readiness", waitingReady.Task, TestLiveness.Watchdog)
        if let server = running.ClockServer {
            let connected = await diagnostics.WaitAsync("clock hook client handshake",
                server.WaitForClientConnectedAsync(), TestLiveness.Watchdog)
            Assert.True(connected, diagnostics.Describe("clock hook client handshake (server closed)", TimeSpan.Zero))
        } else {
            Assert.Fail("Expected ClockServer to be initialized when EnableClockHook is true.")
        }

        // The exit bound starts after the advance, so child startup time never counts against it.
        await diagnostics.AdvanceAsync(clock, TimeSpan.FromSeconds(60), TestLiveness.Watchdog)

        let result = await diagnostics.WaitAsync("child exit and pipe drain after clock advance",
            running.WaitForExitAsync(), TestLiveness.Watchdog)

        Assert.Equal(0, result.ExitCode)
        Assert.False(result.TimedOut)
        Assert.Contains("DONE ${clock.GetUtcNow().UtcTicks}", result.StdoutUtf8, StringComparison.Ordinal)
    }

    @Fact
    public async func EarlierListenerReentrantAdvanceWithClientHandshake_NeverSendsBackwardSetAndCompletesCleanly() Task {
        let root = RepoPaths.FindRepoRoot()
        let fixtureDll = FixtureDll("TestChildFixture")

        let clock = ManualTimeProvider(DateTimeOffset(2026, 12, 16, 0, 0, 0, TimeSpan.Zero))
        let waitingReady = TaskCompletionSource[bool](TaskCreationOptions.RunContinuationsAsynchronously)
        var earlierListenerTriggered = false
        var childHandle RunningChildProcess? = nil
        let diagnostics = ChildClockDiagnostics(nil, output)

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
                diagnostics.Capture(options)
                let started = diagnostics.Attach(ChildProcessRunner.Start(options))
                childHandle = started
                diagnostics.Wait("child WAITING stdout readiness", waitingReady.Task, TestLiveness.Watchdog)
                let connected = preServer!!.WaitForClientConnectedAsync()
                diagnostics.Wait("clock hook client handshake", connected, TestLiveness.Watchdog)
                Assert.True(connected.Result, diagnostics.Describe("clock hook client handshake (server closed)", TimeSpan.Zero))
            }
        })

        using let server = ClockHookServer(clock)
        preServer = server

        try {
            // Triggers activeEarlierSub (+10s -> re-entrant +5s -> child connects at +15s -> server receives +10s callback).
            await diagnostics.AdvanceAsync(clock, TimeSpan.FromSeconds(10), TestLiveness.Watchdog)

            Assert.True(childHandle != nil)
            // Advance 60s more; child must NOT have crashed from a backward SET and must complete cleanly!
            await diagnostics.AdvanceAsync(clock, TimeSpan.FromSeconds(60), TestLiveness.Watchdog)

            let result = await diagnostics.WaitAsync("child exit and pipe drain after clock advance",
                childHandle!!.WaitForExitAsync(), TestLiveness.Watchdog)
            Assert.Equal(0, result.ExitCode)
            Assert.False(result.TimedOut)
            Assert.Contains("DONE ${clock.GetUtcNow().UtcTicks}", result.StdoutUtf8, StringComparison.Ordinal)
        } finally {
            if let child = childHandle {
                await child.DisposeAsync()
            }
        }
    }

    @Fact
    @Trait("Cost", "Process")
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
        buildOptions.Arguments.Add("-f")
        buildOptions.Arguments.Add("net11.0")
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

    shared {
        internal func FixtureDll(name string) string {
            let path = Path.Combine(AppContext.BaseDirectory, "clock-fixtures", name, name + ".dll")
            Assert.True(File.Exists(path), "Clock fixture missing at '$path'; build Galaxy.Base.Tests before running it.")
            return path
        }
    }
}
