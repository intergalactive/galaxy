package Spike.S4.Tests

import Galaxy.Base.Time
import Galaxy.Testing.Common
import Spike.S4.ConPtyJob
import System
import System.Collections.Generic
import System.Threading
import System.Threading.Tasks
import Xunit

internal class CountingJob : SafeJobHandle {
    internal var Releases int32 = 0

    internal init(value nint) : base(value) { }

    protected override func ReleaseHandle() bool {
        Releases += 1
        return true
    }
}

internal class FakeTaskKill : ITaskKillRunner {
    internal let Completion TaskCompletionSource[int32] = TaskCompletionSource[int32](TaskCreationOptions.RunContinuationsAsynchronously)
    internal var Arguments []string = Array.Empty[string]()
    internal var Token CancellationToken = CancellationToken.None
    internal var Kills int32 = 0

    public func RunAsync(arguments []string, token CancellationToken) Task[int32] {
        Arguments = arguments
        Token = token
        return Completion.Task
    }

    public func Kill() {
        Kills += 1
        let _ = Completion.TrySetCanceled(Token)
    }
}

public class PortableTests {
    @Fact
    public func CommandLineFollowsWindowsQuoteAndBackslashRules() {
        let exe = "C:\\Program Files\\S4.exe"
        let args = []string{"plain", "", "α β", "a\tb", "say\"hi", "trailing\\", "a b\\", "c\\\"d"}
        let expected = "\"C:\\Program Files\\S4.exe\" plain \"\" \"α β\" \"a\tb\" \"say\\\"hi\" trailing\\ \"a b\\\\\" \"c\\\\\\\"d\""
        let actual = WindowsStartup.CommandLine(exe, args)
        Assert.Equal(expected, actual)
        Assert.Equal(WindowsCommandLine.BuildCommandLine(exe, args), actual)
        let cmd = "C:\\Windows\\System32\\cmd.exe"
        Assert.Equal("$cmd /d /c echo CMD-S4", WindowsStartup.CommandLine(cmd, []string{"/d", "/c", "echo", "CMD-S4"}))
    }

    @Fact
    public func EnvironmentIsSortedCaseInsensitivelyAndAlwaysDoubleNulTerminated() {
        let env = Dictionary[string, string]()
        Assert.Equal("\0\0", WindowsStartup.EnvironmentBlock(env))
        env["z"] = "最後"
        env["a"] = ""
        env["B"] = "x=y"
        let actual = WindowsStartup.EnvironmentBlock(env)
        Assert.Equal("a=\0B=x=y\0z=最後\0\0", actual)
        Assert.Equal(WindowsCommandLine.BuildUnicodeEnvironmentBlock(env), actual)
    }

    @Fact
    public func RejectsTruncatedArgumentsAndAmbiguousEnvironmentEntries() {
        let _ = Assert.Throws[ArgumentException](() -> {
            let _ = WindowsStartup.CommandLine("program", []string{"bad\0arg"})
        })
        let env = Dictionary[string, string]()
        env["A"] = "v\0B=oops"
        let _ = Assert.Throws[ArgumentException](() -> {
            let _ = WindowsStartup.EnvironmentBlock(env)
        })
        env["A"] = "first"
        env["a"] = "second"
        let _ = Assert.Throws[ArgumentException](() -> {
            let _ = WindowsStartup.EnvironmentBlock(env)
        })
    }

    @Fact
    public func DisposeReleasesExactlyOnceAndSkipsInvalidHandles() {
        for value in []int32{42, 0, -1} {
            let job = CountingJob(nint(value))
            job.Dispose()
            job.Dispose()
            Assert.True(job.IsClosed)
            Assert.Equal(if value == 42 { 1 } else { 0 }, job.Releases)
        }
    }

    @Fact
    public func OutstandingBorrowDefersReleaseThroughRepeatedDispose() {
        let job = CountingJob(nint(77))
        var borrowed = false
        try {
            job.DangerousAddRef(ref borrowed)
            job.Dispose()
            job.Dispose()
            Assert.Equal(0, job.Releases)
        } finally {
            if borrowed {
                job.DangerousRelease()
            }
        }
        Assert.True(job.IsClosed)
        Assert.Equal(1, job.Releases)
    }

    @Fact
    public async func FiveSecondsCancelAndKillEvenAnUnresponsiveTaskKill() Task {
        let clock = ManualTimeProvider()
        let runner = FakeTaskKill()
        let result = TreeKill.RunAsync(123, clock, runner)
        Assert.Equal([]string{"/PID", "123", "/T", "/F"}, runner.Arguments)
        clock.Advance(TimeSpan.FromMilliseconds(4999))
        Assert.False(runner.Token.IsCancellationRequested)
        Assert.False(result.IsCompleted)
        Assert.Equal(0, runner.Kills)
        clock.Advance(TimeSpan.FromMilliseconds(1))
        Assert.False(await result.WaitAsync(TimeSpan.FromSeconds(10)))
        Assert.True(runner.Token.IsCancellationRequested)
        Assert.True(runner.Completion.Task.IsCanceled)
        Assert.Equal(1, runner.Kills)
    }

    @Fact
    public async func SuccessfulExitDisarmsTheDeadline() Task {
        let clock = ManualTimeProvider()
        let runner = FakeTaskKill()
        let result = TreeKill.RunAsync(42, clock, runner)
        runner.Completion.SetResult(0)
        Assert.True(await result)
        clock.Advance(TimeSpan.FromSeconds(10))
        Assert.False(runner.Token.IsCancellationRequested)
        Assert.Equal(0, runner.Kills)
    }

    @Fact
    public async func FailedTaskKillIsNotReportedAsSuccessOrTimeout() Task {
        let runner = FakeTaskKill()
        runner.Completion.SetResult(128)
        let _ = await Assert.ThrowsAsync[InvalidOperationException](() -> TreeKill.RunAsync(42, ManualTimeProvider(), runner))
        Assert.Equal(0, runner.Kills)
    }
}
