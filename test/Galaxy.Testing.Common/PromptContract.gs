package Galaxy.Testing.Common

import System
import System.Collections.Generic
import Xunit.Sdk

public data class PromptDirective(Name string, IsPresent Func[string, bool])
public data class PromptContract(TargetWords int32, Directives IReadOnlyList[PromptDirective])

public shared class PromptContractCheck {
    public func Check(text string, contract PromptContract) IReadOnlyList[string] {
        ArgumentOutOfRangeException.ThrowIfNegativeOrZero(contract.TargetWords)
        let count = CountWords(text)
        let failures = List[string]()
        // Cross-multiply to keep both bounds exact, even for fractional word counts.
        let scaledCount = int64(count) * 4
        let target = int64(contract.TargetWords)
        if scaledCount < target * 3 || scaledCount > target * 5 {
            failures.Add("Word count $count is outside ±25% of target ${contract.TargetWords}.")
        }
        for directive in contract.Directives {
            if !directive.IsPresent(text) {
                failures.Add("Missing directive: ${directive.Name}")
            }
        }
        return failures.AsReadOnly()
    }

    public func Matches(text string, contract PromptContract) {
        let failures = Check(text, contract)
        if failures.Count > 0 {
            throw XunitException("Prompt contract failed:\n- " + string.Join("\n- ", failures))
        }
    }

    private func CountWords(text string) int32 {
        var count = 0
        var inWord = false
        for i in 0 ... text.Length {
            let isWord = !char.IsWhiteSpace(text[i])
            if isWord && !inWord { count++ }
            inWord = isWord
        }
        return count
    }
}
