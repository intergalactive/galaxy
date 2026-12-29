package Galaxy.Runtime

import System
import System.Collections.Generic
import System.Text.RegularExpressions

internal shared class EditMissRegion {
    private let token Regex = Regex("[\\p{L}\\p{N}_][\\p{L}\\p{N}\\p{M}_]*",
        RegexOptions.CultureInvariant | RegexOptions.NonBacktracking)

    internal func Find(source List[EditSourceLine], pattern []string) EditClosestRegion? {
        if pattern.Length == 0 || pattern.Length > source.Count { return nil }
        let expected = [pattern.Length]HashSet[string]
        var significant = 0
        for i in 0 ... pattern.Length {
            expected[i] = Tokens(pattern[i])
            if expected[i].Count != 0 { significant++ }
        }
        if significant == 0 { return nil }
        let actual = [source.Count]HashSet[string]
        for i in 0 ... source.Count { actual[i] = Tokens(source[i].Text) }
        var best = -1
        var bestScore = 0.0
        var bestExact = 0
        for start in 0 ... source.Count - pattern.Length + 1 {
            var score = 0.0
            var exact = 0
            for i in 0 ... pattern.Length {
                let old = expected[i]
                if old.Count == 0 { continue }
                let line = actual[start + i]
                var overlap = 0
                for value in old {
                    if line.Contains(value) { overlap++ }
                }
                score += double(overlap) / (old.Count + line.Count - overlap)
                if pattern[i].Trim() == source[start + i].Text.Trim() { exact++ }
            }
            if score > bestScore || (score == bestScore && exact > bestExact) {
                best = start
                bestScore = score
                bestExact = exact
            }
        }
        if best < 0 || bestScore / significant < 0.20 { return nil }
        let lines = [pattern.Length]string
        for i in 0 ... lines.Length { lines[i] = source[best + i].Text }
        return EditClosestRegion(EditLineRange(best + 1, best + lines.Length), lines)
    }

    private func Tokens(text string) HashSet[string] {
        let result = HashSet[string](StringComparer.Ordinal)
        var matches = token.EnumerateMatches(text.AsSpan()).GetEnumerator()
        while matches.MoveNext() {
            let match = matches.Current
            let _ = result.Add(text.Substring(match.Index, match.Length))
        }
        return result
    }
}
