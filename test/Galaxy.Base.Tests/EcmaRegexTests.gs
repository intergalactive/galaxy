package Galaxy.Base.Tests

import Galaxy.Base.Patterns
import Galaxy.Testing.Patterns
import System
import System.Threading
import System.Threading.Tasks
import Xunit

public class EcmaRegexTests {
    @Fact
    public async func MatchesTheEcmaScriptTable() Task {
        for row in EcmaRegexCases.All() {
            let actual = await row.RunAsync()
            Assert.True(actual == row.Expected, "${row.Name}: expected ${row.Expected}, got $actual")
        }
    }

    @Fact
    public async func BacktrackingReportsNoMatchWithBudgetReasonAndDoesNotPoisonReuse() Task {
        let regex = Compile("^(a+)+$")
        Assert.Equal(EcmaMatchOutcome.Match, await regex.MatchAsync("a", TimeSpan.FromSeconds(5)))
        let outcome = await regex.MatchAsync(String('a', 4096) + "!", TimeSpan.FromMilliseconds(2))
        Assert.Equal(EcmaMatchOutcome.BudgetExceeded, outcome)
        Assert.Equal(EcmaMatchOutcome.Match, await regex.MatchAsync("a", TimeSpan.FromSeconds(5)))
    }

    @Fact
    public async func CancellationStopsAnOutstandingMatch() Task {
        let regex = Compile("^(a+)+$")
        using let cancel = CancellationTokenSource()
        let pending = regex.MatchAsync(String('a', 4096) + "!", TimeSpan.FromSeconds(5), cancel.Token)
        await cancel.CancelAsync()
        Assert.Equal(EcmaMatchOutcome.Cancelled, await pending)
        Assert.Equal(EcmaMatchOutcome.Cancelled, await regex.MatchAsync("a", TimeSpan.FromSeconds(5), cancel.Token))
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

    private func Compile(pattern string) EcmaRegex {
        if !EcmaRegex.TryCompile(pattern, "", true, out let regex, out _, out let message) || regex == nil {
            throw InvalidOperationException(message)
        }
        return regex
    }
}
