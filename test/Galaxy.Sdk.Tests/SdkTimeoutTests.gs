package Galaxy.Sdk.Tests

import Galaxy.Sdk
import System
import System.IO
import Xunit

public class SdkTimeoutTests {
    @Theory
    @InlineData("sendAndWait", SdkTimeouts.SendAndWaitMilliseconds, 60000)
    @InlineData("readiness line", SdkTimeouts.ReadinessLineMilliseconds, 30000)
    @InlineData("transport connect", SdkTimeouts.TransportConnectMilliseconds, 10000)
    @InlineData("stderr drain", SdkTimeouts.StderrDrainMilliseconds, 5000)
    @InlineData("detach budget", SdkTimeouts.DetachBudgetMilliseconds, 10000)
    @InlineData("first detach retry", SdkTimeouts.FirstDetachRetryMilliseconds, 100)
    @InlineData("second detach retry", SdkTimeouts.SecondDetachRetryMilliseconds, 200)
    @InlineData("runtime shutdown", SdkTimeouts.RuntimeShutdownMilliseconds, 10000)
    @InlineData("socket close", SdkTimeouts.SocketCloseMilliseconds, 10000)
    @InlineData("process exit", SdkTimeouts.ProcessExitMilliseconds, 10000)
    @InlineData("killed process exit", SdkTimeouts.KilledProcessExitMilliseconds, 10000)
    @InlineData("initialization cleanup", SdkTimeouts.InitializationCleanupMilliseconds, 10000)
    @InlineData("first recovery backoff", SdkTimeouts.FirstRecoveryBackoffMilliseconds, 1000)
    @InlineData("second recovery backoff", SdkTimeouts.SecondRecoveryBackoffMilliseconds, 2000)
    @InlineData("third recovery backoff", SdkTimeouts.ThirdRecoveryBackoffMilliseconds, 4000)
    @InlineData("recovering session wait", SdkTimeouts.RecoveringSessionWaitMilliseconds, 30000)
    public func TimeoutTableMatchesContract(operation string, actual int32, expected int32) {
        Assert.True(actual == expected, "$operation: expected ${expected}ms, got ${actual}ms")
    }

    @Fact
    public func ClockCanBeReplacedPerClientAndIsNotReadDuringConstruction() {
        let clock = UnreadableClock()
        let options = GalaxyClientOptions{DataDirectory: Path.Combine(AppContext.BaseDirectory, "unused")}
        let client = GalaxyClient(options, clock)
        Assert.Same(clock, client.Clock)
        Assert.Same(TimeProvider.System, GalaxyClient(options).Clock)
    }
}

internal class UnreadableClock : TimeProvider {
    public override func GetUtcNow() DateTimeOffset -> throw InvalidOperationException("The constructor must not read the clock.")
}
