package Galaxy.Runtime.Replay.Tests

import Galaxy.Testing.Common
import System
import System.Linq
import Xunit
import Xunit.Sdk

public class PromptContractTests {
    @Fact
    @Trait("CiScope", "PrPortable")
    public func NamesTheMissingDirective() {
        let contract = PromptContract(5, []PromptDirective{
            PromptDirective("State a purpose", (text string) -> text.Contains("purpose", StringComparison.Ordinal)),
            PromptDirective("Disclose uncertainty", (text string) -> text.Contains("uncertain", StringComparison.Ordinal))
        })
        let error = Assert.Throws[XunitException](() -> PromptContractCheck.Matches("State the purpose up front.", contract))
        Assert.Contains("Missing directive: Disclose uncertainty", error.Message)
        Assert.DoesNotContain("State a purpose", error.Message)
    }

    @Theory
    @InlineData(74, false)
    @InlineData(75, true)
    @InlineData(125, true)
    @InlineData(126, false)
    @Trait("CiScope", "PrPortable")
    public func AppliesInclusiveWordCountBounds(count int32, passes bool) {
        let text = " \t" + string.Join("\r\n ", Enumerable.Repeat("word", count)) + "\t"
        let failures = PromptContractCheck.Check(text, PromptContract(100, Array.Empty[PromptDirective]()))
        if passes {
            Assert.Empty(failures)
        } else {
            Assert.Contains("Word count $count", Assert.Single(failures))
        }
    }
}
