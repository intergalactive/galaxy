package Galaxy.Spikes.S5.Tests

import Galaxy.Base.Time
import Galaxy.Spikes.S5.Keychain
import Galaxy.Testing.Common
import System
import System.Diagnostics
import System.Threading
import System.Threading.Tasks
import Xunit

internal class GatedHangingBackend : IKeychainBackend {
    private let firstCallEntered TaskCompletionSource[bool] = TaskCompletionSource[bool](TaskCreationOptions.RunContinuationsAsynchronously)
    private let firstCallExited TaskCompletionSource[bool] = TaskCompletionSource[bool](TaskCreationOptions.RunContinuationsAsynchronously)
    private let releaseFirstCall ManualResetEventSlim = ManualResetEventSlim(false)

    private var totalCalls int32 = 0
    private var activeCalls int32 = 0
    private var maxConcurrentCalls int32 = 0
    private var firstCallShouldBlock bool = true

    public prop Name string -> "fake-gated-hanging"
    public prop FirstCallEnteredTask Task[bool] -> firstCallEntered.Task
    public prop FirstCallExitedTask Task[bool] -> firstCallExited.Task
    public prop TotalCalls int32 -> Volatile.Read(in totalCalls)
    public prop MaxConcurrentCalls int32 -> Volatile.Read(in maxConcurrentCalls)

    public func ReleaseFirstCall() {
        releaseFirstCall.Set()
    }

    public func Probe() KeychainResult -> ExecuteGated(() -> KeychainResult.Ok("fake-probe-ok"))
    public func Put(service string, account string, secret string) KeychainResult -> ExecuteGated(() -> KeychainResult.Ok("fake-put-ok"))
    public func Get(service string, account string) KeychainResult -> ExecuteGated(() -> KeychainResult.Found("value-for-$service/$account"))
    public func Delete(service string, account string) KeychainResult -> ExecuteGated(() -> KeychainResult.Ok("fake-delete-ok"))

    private func ExecuteGated(action Func[KeychainResult]) KeychainResult {
        let callNumber = Interlocked.Increment(ref totalCalls)
        let concurrent = Interlocked.Increment(ref activeCalls)
        RecordMaxConcurrent(concurrent)
        try {
            if callNumber == 1 && firstCallShouldBlock {
                let _ = firstCallEntered.TrySetResult(true)
                releaseFirstCall.Wait()
                let _ = firstCallExited.TrySetResult(true)
            }
            return action()
        } finally {
            let _ = Interlocked.Decrement(ref activeCalls)
        }
    }

    private func RecordMaxConcurrent(candidate int32) {
        for {
            let observed = Volatile.Read(in maxConcurrentCalls)
            if candidate <= observed {
                return
            }
            if Interlocked.CompareExchange(ref maxConcurrentCalls, candidate, observed) == observed {
                return
            }
        }
    }
}

@Collection("SpikeS5Keychain")
public class TimeoutAndSerializationTests {
    private let fixture KeychainBinaryFixture

    public init(fixture KeychainBinaryFixture) {
        this.fixture = fixture
    }

    @Fact
    public async func HungNativeCall_TimesOutAt5sOnManualClock_AndSerializesSecondCallerUntilFirstReturns() Task {
        let clock = ManualTimeProvider(DateTimeOffset(2026, 12, 17, 0, 0, 0, TimeSpan.Zero))
        let backend = GatedHangingBackend()

        // Two distinct clients both use the ONE default process-wide lock.
        let client1 = KeychainClient(backend, clock)
        let client2 = KeychainClient(backend, clock)

        try {
            // 1. Start call #1 (probe); it enters the fake native backend and blocks on its gate.
            let call1Task = client1.ProbeAsync()
            let _ = await backend.FirstCallEnteredTask.WaitAsync(TimeSpan.FromSeconds(5))
            Assert.Equal(1, backend.TotalCalls)
            Assert.Equal(1, backend.MaxConcurrentCalls)
            Assert.False(call1Task.IsCompleted)

            // Advancing 4.9 s must NOT time out yet.
            clock.Advance(TimeSpan.FromMilliseconds(4900))
            Assert.False(call1Task.IsCompleted)

            // 2. Advancing the remaining 100 ms reaches 5.0 s -> call #1 times out immediately!
            clock.Advance(TimeSpan.FromMilliseconds(100))
            let result1 = await call1Task.WaitAsync(TimeSpan.FromSeconds(5))
            Assert.Equal(KeychainStatus.TimedOut, result1.Status)
            Assert.True(result1.IsUnavailable)

            // 3. Start call #2 while native call #1 is STILL blocked inside the native backend.
            let call2Task = client2.GetAsync("svc-serial", "acct-serial")

            // Give the thread pool a brief turn and verify call #2 did NOT enter native backend concurrently.
            await Task.Delay(50)
            Assert.False(call2Task.IsCompleted)
            Assert.Equal(1, backend.TotalCalls)
            Assert.Equal(1, backend.MaxConcurrentCalls)

            // 4. Release call #1's native gate -> call #1 releases the process-wide lock -> call #2 enters and succeeds!
            backend.ReleaseFirstCall()
            let _ = await backend.FirstCallExitedTask.WaitAsync(TimeSpan.FromSeconds(5))

            let result2 = await call2Task.WaitAsync(TimeSpan.FromSeconds(5))
            Assert.Equal(KeychainStatus.Success, result2.Status)
            Assert.Equal("value-for-svc-serial/acct-serial", result2.Secret)
            Assert.Equal(2, backend.TotalCalls)
            Assert.Equal(1, backend.MaxConcurrentCalls)
        } finally {
            backend.ReleaseFirstCall()
            if backend.FirstCallEnteredTask.IsCompleted {
                let _ = await backend.FirstCallExitedTask.WaitAsync(TimeSpan.FromSeconds(5))
            }
        }
    }

    @Fact
    public async func SecondCaller_AlsoTimesOutAt5sWithoutEnteringNativeBackend_WhenFirstRemainsBlocked() Task {
        let clock = ManualTimeProvider(DateTimeOffset(2026, 12, 17, 1, 0, 0, TimeSpan.Zero))
        let backend = GatedHangingBackend()
        let client = KeychainClient(backend, clock)

        try {
            let call1Task = client.ProbeAsync()
            let _ = await backend.FirstCallEnteredTask.WaitAsync(TimeSpan.FromSeconds(5))

            clock.Advance(TimeSpan.FromSeconds(5))
            let result1 = await call1Task.WaitAsync(TimeSpan.FromSeconds(5))
            Assert.Equal(KeychainStatus.TimedOut, result1.Status)

            // Call #2 starts at t = 5s; call #1 is STILL holding the process-wide lock.
            let call2Task = client.GetAsync("svc-blocked", "acct-blocked")
            Assert.False(call2Task.IsCompleted)
            Assert.Equal(1, backend.TotalCalls)

            // Advance another 5 s -> call #2 must time out waiting for the lock without ever entering the native backend.
            clock.Advance(TimeSpan.FromSeconds(5))
            let result2 = await call2Task.WaitAsync(TimeSpan.FromSeconds(5))
            Assert.Equal(KeychainStatus.TimedOut, result2.Status)
            Assert.True(result2.IsUnavailable)
            Assert.Equal(1, backend.TotalCalls)
            Assert.Equal(1, backend.MaxConcurrentCalls)

            // Once call #1 finally returns and releases the lock, call #3 succeeds cleanly.
            backend.ReleaseFirstCall()
            let _ = await backend.FirstCallExitedTask.WaitAsync(TimeSpan.FromSeconds(5))

            let result3 = await client.GetAsync("svc-after", "acct-after").WaitAsync(TimeSpan.FromSeconds(5))
            Assert.Equal(KeychainStatus.Success, result3.Status)
            Assert.Equal("value-for-svc-after/acct-after", result3.Secret)
            Assert.Equal(2, backend.TotalCalls)
            Assert.Equal(1, backend.MaxConcurrentCalls)
        } finally {
            backend.ReleaseFirstCall()
            if backend.FirstCallEnteredTask.IsCompleted {
                let _ = await backend.FirstCallExitedTask.WaitAsync(TimeSpan.FromSeconds(5))
            }
        }
    }

    @Fact
    public async func CliFakeHang_TimesOutAt5sViaRuntimeClockHook_ExitsNonZeroAndWritesNoFallbackFiles() Task {
        let hookDll = await fixture.EnsureDebugTestHooksDllAsync()
        using let dataDir = TestTempDirectory("s5-fake-hang-data")

        let clock = ManualTimeProvider(DateTimeOffset(2026, 12, 17, 2, 0, 0, TimeSpan.Zero))
        let enteredTcs = TaskCompletionSource[bool](TaskCreationOptions.RunContinuationsAsynchronously)

        let options = ChildProcessOptions(RepoPaths.ResolveDotnetPath())
        options.WorkingDirectory = fixture.RepoRoot
        options.Arguments.Add(hookDll)
        options.Arguments.Add("--mode")
        options.Arguments.Add("os-keychain")
        options.Arguments.Add("--data-dir")
        options.Arguments.Add(dataDir.Path)
        options.Arguments.Add("--action")
        options.Arguments.Add("probe")
        options.Arguments.Add("--fake-hang")
        options.Arguments.Add("--fake-hang-ms")
        options.Arguments.Add("60000")
        options.TimeProvider = clock
        options.EnableClockHook = true
        options.Timeout = TimeSpan.FromSeconds(30)
        options.OnStderrLine = (line string) -> {
            if line.Contains("FAKE_HANG_ENTERED", StringComparison.Ordinal) {
                let _ = enteredTcs.TrySetResult(true)
            }
        }

        let wallWatch = Stopwatch.StartNew()
        using let running = ChildProcessRunner.Start(options)
        let _ = await enteredTcs.Task.WaitAsync(TimeSpan.FromSeconds(15))
        if let server = running.ClockServer {
            Assert.True(server.WaitForClientConnected(TimeSpan.FromSeconds(10)))
        } else {
            Assert.Fail("Expected ClockServer to be initialized.")
        }

        clock.Advance(TimeSpan.FromSeconds(5))

        let result = await running.WaitForExitAsync().WaitAsync(TimeSpan.FromSeconds(15))
        wallWatch.Stop()

        Assert.Equal(4, result.ExitCode)
        Assert.False(result.TimedOut)
        Assert.Contains("STATUS=timeout", result.StderrUtf8, StringComparison.Ordinal)
        Assert.True(wallWatch.Elapsed < TimeSpan.FromSeconds(10), "Expected prompt 5 s virtual-clock timeout, took ${wallWatch.Elapsed}.")
        S5TestSecrets.AssertDirectoryCompletelyEmpty(dataDir.Path)
    }
}
