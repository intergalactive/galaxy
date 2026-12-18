package Galaxy.Base.Tests

import Galaxy.Base.Concurrency
import System
import System.Threading
import System.Threading.Tasks
import Xunit

public class DedicatedThreadFactoryTests {
    @Fact
    public func ThreadNameConstants_MatchExactSpecificationValues() {
        Assert.Equal("cabi-outbound", DedicatedThreadNames.CabiOutbound)
        Assert.Equal("runtime-stdio", DedicatedThreadNames.RuntimeStdio)
        Assert.Equal("runtime-tcp-", DedicatedThreadNames.RuntimeTcpPrefix)
        Assert.Equal("runtime-tcp-42", DedicatedThreadNames.RuntimeTcp("42"))
        Assert.Equal("runtime-tcp-7", DedicatedThreadNames.RuntimeTcp(7))
        Assert.Equal("runtime-tcp-99", DedicatedThreadNames.RuntimeTcp(99L))
        Assert.Equal("process-log-heartbeat", DedicatedThreadNames.ProcessLogHeartbeat)
        Assert.Equal("process-log-retention", DedicatedThreadNames.ProcessLogRetention)
    }

    @Theory
    @InlineData("cabi-outbound")
    @InlineData("runtime-stdio")
    @InlineData("runtime-tcp-1")
    @InlineData("process-log-heartbeat")
    @InlineData("process-log-retention")
    public async func Start_CreatesNamedDedicatedNonThreadPoolThread(expectedName string) Task {
        let callerThreadId = Environment.CurrentManagedThreadId
        var observedName string? = nil
        var observedIsThreadPool = true
        var observedIsBackground = false
        var observedThreadId = callerThreadId

        let thread = DedicatedThreadFactory.Start(expectedName, () -> {
            let current = Thread.CurrentThread
            observedName = current.Name
            observedIsThreadPool = current.IsThreadPoolThread
            observedIsBackground = current.IsBackground
            observedThreadId = Environment.CurrentManagedThreadId
        })

        let exited = await TestLiveness.RunDedicated[bool](() -> thread.Join(TestLiveness.Watchdog))
        Assert.True(exited, "Dedicated thread '$expectedName' did not exit in time.")
        Assert.Equal(expectedName, thread.Name)
        Assert.Equal(expectedName, observedName)
        Assert.False(observedIsThreadPool)
        Assert.True(observedIsBackground)
        Assert.NotEqual(callerThreadId, observedThreadId)
    }

    @Fact
    public async func Create_SupportsConfigurableBackgroundStackSizeAndParameterizedEntry() Task {
        var observedPayload string? = nil
        var observedBackground = true
        var observedName string? = nil

        let thread = DedicatedThreadFactory.Create(
            DedicatedThreadNames.RuntimeTcp(12),
            (state) -> {
                observedPayload = state as string
                observedBackground = Thread.CurrentThread.IsBackground
                observedName = Thread.CurrentThread.Name
            },
            false,
            1024 * 1024
        )

        Assert.False(thread.IsBackground)
        Assert.Equal("runtime-tcp-12", thread.Name)
        thread.Start("conn-payload")
        Assert.True(await TestLiveness.RunDedicated[bool](() -> thread.Join(TestLiveness.Watchdog)))
        Assert.Equal("conn-payload", observedPayload)
        Assert.False(observedBackground)
        Assert.Equal("runtime-tcp-12", observedName)
    }

    @Fact
    public func Validation_RejectsInvalidArguments() {
        let _ = Assert.Throws[ArgumentException](() -> DedicatedThreadNames.RuntimeTcp(""))
        let _ = Assert.Throws[ArgumentException](() -> DedicatedThreadNames.RuntimeTcp("   "))
        let _ = Assert.Throws[ArgumentOutOfRangeException](() -> DedicatedThreadNames.RuntimeTcp(-1))
        let _ = Assert.Throws[ArgumentOutOfRangeException](() -> DedicatedThreadNames.RuntimeTcp(-1L))

        let nullEntry = ([1]ThreadStart)[0]
        let _ = Assert.Throws[ArgumentException](() -> DedicatedThreadFactory.Create(" ", () -> { }))
        let _ = Assert.Throws[ArgumentNullException](() -> DedicatedThreadFactory.Create(DedicatedThreadNames.CabiOutbound, nullEntry))
        let _ = Assert.Throws[ArgumentOutOfRangeException](() -> DedicatedThreadFactory.Create(DedicatedThreadNames.CabiOutbound, () -> { }, true, -1))
    }
}
