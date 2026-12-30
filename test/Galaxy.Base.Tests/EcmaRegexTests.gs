package Galaxy.Base.Tests

import Galaxy.Base.Patterns
import Galaxy.Base.Time
import Galaxy.Testing.Common
import Galaxy.Testing.Patterns
import System
import System.Threading
import System.Threading.Tasks
import Xunit

public class EcmaRegexTests {
    @Fact
    public async func MatchesTheEcmaScriptTable() Task {
        for row in EcmaRegexCases.All() {
            let actual = await row.RunAsync(TestWatchdog.Timeout)
            Assert.True(actual == row.Expected, "${row.Name}: expected ${row.Expected}, got $actual")
        }
    }

    @Fact
    public async func BacktrackingReportsNoMatchWithBudgetReasonAndDoesNotPoisonReuse() Task {
        let regex = Compile("^(a+)+$")
        Assert.Equal(EcmaMatchOutcome.Match, await regex.MatchAsync("a", TestWatchdog.Timeout))
        let outcome = await regex.MatchAsync(String('a', 4096) + "!", TimeSpan.FromMilliseconds(2))
        Assert.Equal(EcmaMatchOutcome.BudgetExceeded, outcome)
        Assert.Equal(EcmaMatchOutcome.Match, await regex.MatchAsync("a", TestWatchdog.Timeout))
    }

    @Fact
    public async func CancellationStopsAnOutstandingMatch() Task {
        let regex = Compile("^(a+)+$")
        using let cancel = CancellationTokenSource()
        let pending = regex.MatchAsync(String('a', 4096) + "!", TestWatchdog.Timeout, cancel.Token)
        await cancel.CancelAsync()
        Assert.Equal(EcmaMatchOutcome.Cancelled, await pending)
        Assert.Equal(EcmaMatchOutcome.Cancelled, await regex.MatchAsync("a", TestWatchdog.Timeout, cancel.Token))
    }

    @Theory
    @InlineData(false)
    @InlineData(true)
    public async func StopsBeforeTheQueuedWorkerIsReleased(cancelFirst bool) Task {
        let regex = Compile("^a$")
        let clock = ManualTimeProvider()
        using let cancel = CancellationTokenSource()
        let budget = TimeSpan.FromSeconds(1)
        var held Action? = nil
        let pending = regex.MatchAsync("a", budget, cancel.Token, clock, (run Action) -> {
            held = run
            return true
        })
        Assert.False(pending.IsCompleted)
        let release = Assert.IsType[Action](held)
        if cancelFirst {
            cancel.Cancel()
        } else {
            clock.Advance(budget)
        }
        let expected = if cancelFirst { EcmaMatchOutcome.Cancelled } else { EcmaMatchOutcome.BudgetExceeded }
        Assert.Equal(expected, await pending.WaitAsync(TestWatchdog.Timeout))
        release()
        Assert.Equal(expected, await pending)
    }

    @Fact
    public async func TimeoutCompletesOnlyAfterTheNativeWorkerUnwinds() Task {
        let regex = Compile("^(a+)+$")
        using let gate = ManualResetEventSlim(false)
        let clock = PauseDuringNativeMatch(gate)
        let budget = TimeSpan.FromSeconds(1)
        let pending = regex.MatchAsync(String('a', 4096) + "!", budget,
                                      CancellationToken.None, clock)
        try {
            await clock.NativeEntered.WaitAsync(TestWatchdog.Timeout)
            clock.Advance(budget)
            Assert.False(pending.IsCompleted)
        } finally {
            gate.Set()
        }
        Assert.Equal(EcmaMatchOutcome.BudgetExceeded, await pending.WaitAsync(TestWatchdog.Timeout))
        // Start, caller check, worker check, native interrupt, and post-native check.
        Assert.True(clock.Reads >= 5)
        Assert.Equal(EcmaMatchOutcome.Match, await regex.MatchAsync("a", TestWatchdog.Timeout))
    }

    @Fact
    public func OverlongGroupNamesAreAResourceLimit() {
        let withinLimit = String('a', 300)
        let _ = Compile("(?<" + withinLimit + ">a)\\k<" + withinLimit + ">")
        for pattern in []string{"(?<" + withinLimit + "a>a)", "(?<x>a)\\k<" + withinLimit + "a>"} {
            Assert.False(EcmaRegex.TryCompile(pattern, "", true, out _, out let error, out _))
            Assert.Equal(EcmaRegexError.ResourceLimit, error)
        }
    }

    @Fact
    public func InvalidPatternAndInvalidFlagsHaveStableDiagnostics() {
        Assert.False(EcmaRegex.TryCompile("[", "", true, out let invalid, out let patternError, out let patternMessage))
        Assert.Null(invalid)
        Assert.Equal(EcmaRegexError.InvalidPattern, patternError)
        Assert.Equal("Invalid ECMAScript regular expression pattern.", patternMessage)

        Assert.False(EcmaRegex.TryCompile("a", "ii", true, out _, out let flagError, out let flagMessage))
        Assert.Equal(EcmaRegexError.InvalidFlags, flagError)
        Assert.Equal("Invalid ECMAScript regular expression flags.", flagMessage)
    }

    internal class PauseDuringNativeMatch(gate ManualResetEventSlim) : TimeProvider {
        private let clock ManualTimeProvider = ManualTimeProvider()
        private let entered TaskCompletionSource = TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously)
        private var reads int32
        internal prop Reads int32 -> Volatile.Read(in reads)
        internal prop NativeEntered Task -> entered.Task
        internal func Advance(delta TimeSpan) { clock.Advance(delta) }
        public override prop TimestampFrequency int64 -> TimeSpan.TicksPerSecond
        public override func GetTimestamp() int64 {
            if Interlocked.Increment(ref reads) == 4 {
                let _ = entered.TrySetResult()
                // The test always opens the gate; it waits on the native entry with the watchdog.
                gate.Wait()
            }
            return clock.GetTimestamp()
        }
        public override func CreateTimer(callback TimerCallback, state object?, dueTime TimeSpan, period TimeSpan) ITimer ->
            clock.CreateTimer(callback, state, dueTime, period)
    }

    private func Compile(pattern string) EcmaRegex {
        if !EcmaRegex.TryCompile(pattern, "", true, out let regex, out _, out let message) || regex == nil {
            throw InvalidOperationException(message)
        }
        return regex
    }
}
