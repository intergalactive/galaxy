package Galaxy.Tools.SchemaGen

import System
import System.Collections.Generic
import System.Globalization
import System.Text

internal enum PatternRelation { Equal, Relaxed, Tightened, Unknown }

internal class RegexCharSet {
    internal let MatchAny bool
    internal let Negated bool
    internal let Chars HashSet[char]

    internal init(matchAny bool, negated bool, chars HashSet[char]) {
        MatchAny = matchAny
        Negated = negated
        Chars = chars
    }

    internal func IsSubsetOf(other RegexCharSet) bool {
        if other.MatchAny {
            return true
        }
        if MatchAny {
            return false
        }
        if !Negated && !other.Negated {
            return Chars.IsSubsetOf(other.Chars)
        }
        if Negated && other.Negated {
            return other.Chars.IsSubsetOf(Chars)
        }
        if !Negated && other.Negated {
            for c in Chars {
                if other.Chars.Contains(c) {
                    return false
                }
            }
            return true
        }
        return false
    }

    internal func EqualsSet(other RegexCharSet) bool {
        return IsSubsetOf(other) && other.IsSubsetOf(this)
    }
}

internal class RegexToken {
    internal let Kind string
    internal let CharSet RegexCharSet?
    internal let Min int32
    internal let Max int32?

    internal init(kind string, charSet RegexCharSet?, min int32, max int32?) {
        Kind = kind
        CharSet = charSet
        Min = min
        Max = max
    }

    internal func IsRelaxedBy(other RegexToken) bool {
        if Kind != other.Kind {
            return false
        }
        if Kind != "charset" {
            return true
        }
        if let a = CharSet, let b = other.CharSet {
            if !a.IsSubsetOf(b) {
                return false
            }
            if other.Min > Min {
                return false
            }
            if let otherMax = other.Max {
                if let myMax = Max {
                    if otherMax < myMax {
                        return false
                    }
                } else {
                    return false
                }
            }
            return true
        }
        return false
    }
}

internal shared class PatternCompat {
    internal func Compare(basePattern string, candPattern string) PatternRelation {
        if basePattern == candPattern {
            return PatternRelation.Equal
        }
        if basePattern == "" {
            return PatternRelation.Tightened
        }
        if candPattern == "" {
            return PatternRelation.Relaxed
        }

        // 1. Check anchor relaxation/tightening with identical core.
        let (bStart, bEnd, bCore) = StripOuterAnchors(basePattern)
        let (cStart, cEnd, cCore) = StripOuterAnchors(candPattern)
        if bCore == cCore {
            let loosened = (bStart && !cStart) || (bEnd && !cEnd)
            let tightened = (!bStart && cStart) || (!bEnd && cEnd)
            if loosened && !tightened {
                return PatternRelation.Relaxed
            }
            if tightened && !loosened {
                return PatternRelation.Tightened
            }
        }

        // 2. Check top-level alternation branches.
        let baseAlts = SplitTopAlternations(basePattern)
        let candAlts = SplitTopAlternations(candPattern)
        if baseAlts.Count > 1 || candAlts.Count > 1 {
            if EveryBranchCovered(baseAlts, candAlts) && !EveryBranchCovered(candAlts, baseAlts) {
                return PatternRelation.Relaxed
            }
            if EveryBranchCovered(candAlts, baseAlts) && !EveryBranchCovered(baseAlts, candAlts) {
                return PatternRelation.Tightened
            }
            if EveryBranchCovered(baseAlts, candAlts) && EveryBranchCovered(candAlts, baseAlts) {
                return PatternRelation.Equal
            }
        }

        // 3. Check anchored inner alternations: ^(a|b)$ vs ^(a|b|c)$
        if bStart == cStart && bEnd == cEnd {
            let innerB = UnwrapSingleGroup(bCore)
            let innerC = UnwrapSingleGroup(cCore)
            let bInnerAlts = SplitTopAlternations(innerB)
            let cInnerAlts = SplitTopAlternations(innerC)
            if bInnerAlts.Count > 1 || cInnerAlts.Count > 1 {
                if EveryBranchCovered(bInnerAlts, cInnerAlts) && !EveryBranchCovered(cInnerAlts, bInnerAlts) {
                    return PatternRelation.Relaxed
                }
                if EveryBranchCovered(cInnerAlts, bInnerAlts) && !EveryBranchCovered(bInnerAlts, cInnerAlts) {
                    return PatternRelation.Tightened
                }
            }
        }

        // 4. Token-by-token structural subset comparison.
        if bStart == cStart && bEnd == cEnd {
            if TryTokenize(bCore, out let baseTokens) && TryTokenize(cCore, out let candTokens) &&
               baseTokens.Count == candTokens.Count {
                var allRelaxed = true
                var allTightened = true
                for i in 0 ... baseTokens.Count {
                    if !baseTokens[i].IsRelaxedBy(candTokens[i]) {
                        allRelaxed = false
                    }
                    if !candTokens[i].IsRelaxedBy(baseTokens[i]) {
                        allTightened = false
                    }
                }
                if allRelaxed && allTightened {
                    return PatternRelation.Equal
                }
                if allRelaxed {
                    return PatternRelation.Relaxed
                }
                if allTightened {
                    return PatternRelation.Tightened
                }
            }
        }

        return PatternRelation.Unknown
    }

    private func EveryBranchCovered(sub List[string], sup List[string]) bool {
        for s in sub {
            var covered = false
            for t in sup {
                let rel = if s == t { PatternRelation.Equal } else { CompareNoAlt(s, t) }
                if rel == PatternRelation.Equal || rel == PatternRelation.Relaxed {
                    covered = true
                    break
                }
            }
            if !covered {
                return false
            }
        }
        return true
    }

    private func CompareNoAlt(basePattern string, candPattern string) PatternRelation {
        if basePattern == candPattern {
            return PatternRelation.Equal
        }
        let (bStart, bEnd, bCore) = StripOuterAnchors(basePattern)
        let (cStart, cEnd, cCore) = StripOuterAnchors(candPattern)
        if bStart == cStart && bEnd == cEnd && TryTokenize(bCore, out let bt) && TryTokenize(cCore, out let ct) && bt.Count == ct.Count {
            var allRelaxed = true
            var allTightened = true
            for i in 0 ... bt.Count {
                if !bt[i].IsRelaxedBy(ct[i]) { allRelaxed = false }
                if !ct[i].IsRelaxedBy(bt[i]) { allTightened = false }
            }
            if allRelaxed && allTightened { return PatternRelation.Equal }
            if allRelaxed { return PatternRelation.Relaxed }
            if allTightened { return PatternRelation.Tightened }
        }
        return PatternRelation.Unknown
    }

    private func StripOuterAnchors(pattern string) (bool, bool, string) {
        var s = pattern
        var hasStart = false
        var hasEnd = false
        if s.StartsWith("^", StringComparison.Ordinal) {
            hasStart = true
            s = s.Substring(1)
        }
        if s.EndsWith("$", StringComparison.Ordinal) && !IsEscapedAt(s, s.Length - 1) {
            hasEnd = true
            s = s.Substring(0, s.Length - 1)
        }
        return (hasStart, hasEnd, s)
    }

    private func IsEscapedAt(s string, index int32) bool {
        var slashes = 0
        var i = index - 1
        while i >= 0 && s[i] == '\\' {
            slashes++
            i--
        }
        return slashes % 2 == 1
    }

    private func UnwrapSingleGroup(s string) string {
        if s.Length < 2 || s[0] != '(' || s[s.Length - 1] != ')' {
            return s
        }
        var depth = 0
        var inClass = false
        var i = 0
        while i < s.Length {
            let c = s[i]
            if c == '\\' {
                i += 2
                continue
            }
            if c == '[' && !inClass {
                inClass = true
            } else if c == ']' && inClass {
                inClass = false
            } else if !inClass {
                if c == '(' { depth++ }
                else if c == ')' {
                    depth--
                    if depth == 0 && i < s.Length - 1 {
                        return s
                    }
                }
            }
            i++
        }
        let inner = s.Substring(1, s.Length - 2)
        if inner.StartsWith("?:", StringComparison.Ordinal) {
            return inner.Substring(2)
        }
        return inner
    }

    private func SplitTopAlternations(pattern string) List[string] {
        let parts = List[string]()
        var depth = 0
        var inClass = false
        var start = 0
        var i = 0
        while i < pattern.Length {
            let c = pattern[i]
            if c == '\\' {
                i += 2
                continue
            }
            if c == '[' && !inClass {
                inClass = true
            } else if c == ']' && inClass {
                inClass = false
            } else if !inClass {
                if c == '(' { depth++ }
                else if c == ')' { depth-- }
                else if c == '|' && depth == 0 {
                    parts.Add(pattern.Substring(start, i - start))
                    start = i + 1
                }
            }
            i++
        }
        parts.Add(pattern.Substring(start))
        return parts
    }

    private func TryTokenize(core string, out tokens List[RegexToken]) bool {
        tokens = List[RegexToken]()
        var i = 0
        while i < core.Length {
            let c = core[i]
            if c == '(' || c == ')' || c == '|' || c == '^' || c == '$' {
                return false
            }
            var charSet RegexCharSet? = nil
            if c == '.' {
                charSet = RegexCharSet(true, false, HashSet[char]())
                i++
            } else if c == '\\' {
                if i + 1 >= core.Length {
                    return false
                }
                let esc = core[i + 1]
                charSet = ExpandEscape(esc)
                if charSet == nil {
                    return false
                }
                i += 2
            } else if c == '[' {
                if !TryParseCharClass(core, ref i, out let parsedSet) {
                    return false
                }
                charSet = parsedSet
            } else {
                charSet = RegexCharSet(false, false, HashSet[char]{c})
                i++
            }

            var minCount int32 = 1
            var maxCount int32? = 1
            if i < core.Length {
                let q = core[i]
                if q == '?' {
                    minCount = 0
                    maxCount = 1
                    i++
                } else if q == '*' {
                    minCount = 0
                    maxCount = nil
                    i++
                } else if q == '+' {
                    minCount = 1
                    maxCount = nil
                    i++
                } else if q == '{' {
                    if !TryParseQuantifier(core, ref i, out minCount, out maxCount) {
                        return false
                    }
                }
                // Reject lazy/possessive modifiers from structural subset inference.
                if i < core.Length && (core[i] == '?' || core[i] == '+') {
                    return false
                }
            }

            tokens.Add(RegexToken("charset", charSet, minCount, maxCount))
        }
        return true
    }

    private func ExpandEscape(esc char) RegexCharSet? {
        if esc == 'd' {
            return RegexCharSet(false, false, CharRange('0', '9'))
        }
        if esc == 'D' {
            return RegexCharSet(false, true, CharRange('0', '9'))
        }
        if esc == 'w' {
            let set = CharRange('a', 'z')
            set.UnionWith(CharRange('A', 'Z'))
            set.UnionWith(CharRange('0', '9'))
            let _ = set.Add('_')
            return RegexCharSet(false, false, set)
        }
        if esc == 'W' {
            let set = CharRange('a', 'z')
            set.UnionWith(CharRange('A', 'Z'))
            set.UnionWith(CharRange('0', '9'))
            let _ = set.Add('_')
            return RegexCharSet(false, true, set)
        }
        if esc == 's' {
            return RegexCharSet(false, false, HashSet[char]{' ', '\t', '\r', '\n', '\f', '\v'})
        }
        if esc == 'S' {
            return RegexCharSet(false, true, HashSet[char]{' ', '\t', '\r', '\n', '\f', '\v'})
        }
        if esc == 'b' || esc == 'B' || (esc >= '1' && esc <= '9') {
            return nil
        }
        return RegexCharSet(false, false, HashSet[char]{esc})
    }

    private func TryParseCharClass(s string, ref index int32, out result RegexCharSet) bool {
        result = RegexCharSet(false, false, HashSet[char]())
        index++ // skip '['
        if index >= s.Length {
            return false
        }
        var negated = false
        if s[index] == '^' {
            negated = true
            index++
        }
        let chars = HashSet[char]()
        var first = true
        while index < s.Length {
            if s[index] == ']' && !first {
                index++
                result = RegexCharSet(false, negated, chars)
                return true
            }
            first = false
            if s[index] == '\\' {
                if index + 1 >= s.Length {
                    return false
                }
                let esc = s[index + 1]
                let expanded = ExpandEscape(esc)
                if expanded == nil || expanded.Negated || expanded.MatchAny {
                    return false
                }
                chars.UnionWith(expanded.Chars)
                index += 2
                continue
            }
            let startChar = s[index]
            if index + 2 < s.Length && s[index + 1] == '-' && s[index + 2] != ']' {
                let endChar = s[index + 2]
                if endChar < startChar {
                    return false
                }
                for code in int32(startChar) ... int32(endChar) + 1 {
                    let _ = chars.Add(char(code))
                }
                index += 3
            } else {
                let _ = chars.Add(startChar)
                index++
            }
        }
        return false
    }

    private func TryParseQuantifier(s string, ref index int32, out minCount int32, out maxCount int32?) bool {
        minCount = 0
        maxCount = nil
        let close = s.IndexOf('}', index + 1)
        if close < 0 {
            return false
        }
        let body = s.Substring(index + 1, close - index - 1)
        let comma = body.IndexOf(',')
        if comma < 0 {
            if !int32.TryParse(body, NumberStyles.None, CultureInfo.InvariantCulture, out minCount) {
                return false
            }
            maxCount = minCount
            index = close + 1
            return true
        }
        let left = body.Substring(0, comma)
        let right = body.Substring(comma + 1)
        if !int32.TryParse(left, NumberStyles.None, CultureInfo.InvariantCulture, out minCount) {
            return false
        }
        if right.Length == 0 {
            maxCount = nil
        } else {
            if !int32.TryParse(right, NumberStyles.None, CultureInfo.InvariantCulture, out let maxVal) || maxVal < minCount {
                return false
            }
            maxCount = maxVal
        }
        index = close + 1
        return true
    }

    private func CharRange(lo char, hi char) HashSet[char] {
        let set = HashSet[char]()
        for code in int32(lo) ... int32(hi) + 1 {
            let _ = set.Add(char(code))
        }
        return set
    }
}
