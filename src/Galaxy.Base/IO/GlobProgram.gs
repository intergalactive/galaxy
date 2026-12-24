package Galaxy.Base.IO

import System
import System.Collections.Generic
import System.Text

// Forward-only epsilon transitions and consuming loops avoid recursive matching and backtracking.
internal class GlobProgram {
    private enum Op { Literal, Any, Set, Star, DeepStar, RecursiveStar, Directories, Fork, Jump }
    private enum Position { MidSegment, SegmentStart, AwaitingSlash }
    private data class Step(Kind Op, Value char = '\0', Target int32 = 0, Characters CharacterSet? = nil)
    private class Branch(start int32) {
        internal var Fork int32 = start
        internal let Exits List[int32] = List[int32]()
    }

    private class Frontier {
        private let seen HashSet[int32] = HashSet[int32]()
        internal let States List[int32] = List[int32]()

        internal func Add(index int32, position Position) {
            let state = index * 3 + int32(position)
            if seen.Add(state) { States.Add(state) }
        }

        internal func Clear() {
            // Recycle only occupied entries, even if an earlier frontier grew much larger.
            for state in States { let _ = seen.Remove(state) }
            States.Clear()
        }
    }

    private const WorkBudget int32 = 1_000_000
    private let steps []Step
    private let fold bool
    private let fixedWidth bool
    private let minimumWidth int32

    private init(steps []Step, fold bool) {
        this.steps = steps
        this.fold = fold
        var linear = true
        for step in steps {
            if step.Kind != Op.Literal && step.Kind != Op.Any && step.Kind != Op.Set {
                linear = false
                break
            }
        }
        fixedWidth = linear
        minimumWidth = linear ? steps.Length : MinimumWidth(steps)
    }

    // Null represents an undecided match; callers must not invert it or skip to a lower-priority rule.
    internal func Matches(path ReadOnlySpan[char], workBudget int32 = WorkBudget) bool? {
        let end = steps.Length
        if path.Length < minimumWidth { return false }
        if fixedWidth {
            if path.Length != end { return false }
            for var index = 0; index < end; index++ {
                let ch = path[index]
                if !Consumes(steps[index], fold ? Lower(ch) : ch) { return false }
            }
            return true
        }
        var current = Frontier()
        var next = Frontier()
        var remaining = workBudget
        current.Add(0, Position.SegmentStart)
        for var offset = 0; offset <= path.Length; offset++ {
            let hasChar = offset < path.Length
            let raw = hasChar ? path[offset] : '\0'
            let ch = fold ? Lower(raw) : raw
            for var slot = 0; slot < current.States.Count; slot++ {
                if remaining <= 0 { return nil }
                remaining--
                let state = current.States[slot]
                let index = state / 3
                let position = Position(state % 3)
                if index == end {
                    if !hasChar && position != Position.AwaitingSlash { return true }
                    continue
                }
                let step = steps[index]
                if position == Position.AwaitingSlash {
                    // A zero-directory recursive star can skip the next slash token,
                    // but only along branches where nothing intervenes.
                    if step.Kind == Op.Fork {
                        current.Add(step.Target, position)
                        current.Add(index + 1, position)
                    } else if step.Kind == Op.Jump {
                        current.Add(step.Target, position)
                    } else if step.Kind == Op.Literal && step.Value == '/' {
                        current.Add(index + 1, Position.SegmentStart)
                    }
                    continue
                }
                switch step.Kind {
                    case Op.Fork {
                        current.Add(step.Target, position)
                        current.Add(index + 1, position)
                    }
                    case Op.Jump { current.Add(step.Target, position) }
                    case Op.Star, Op.DeepStar, Op.RecursiveStar {
                        current.Add(index + 1, Position.MidSegment)
                        if step.Kind == Op.RecursiveStar && position == Position.SegmentStart {
                            current.Add(index + 1, Position.AwaitingSlash)
                        }
                        if hasChar && (step.Kind != Op.Star || ch != '/') {
                            next.Add(index, Position.MidSegment)
                        }
                    }
                    case Op.Directories {
                        if hasChar {
                            next.Add(index, Position.MidSegment)
                            if ch == '/' { next.Add(index + 1, Position.SegmentStart) }
                        }
                    }
                    default {
                        if hasChar && Consumes(step, ch) {
                            let after = step.Kind == Op.Literal && step.Value == '/' ?
                                Position.SegmentStart : Position.MidSegment
                            next.Add(index + 1, after)
                        }
                    }
                }
            }
            if next.States.Count == 0 { return false }
            let previous = current
            current = next
            next = previous
            next.Clear()
        }
        return false
    }

    private func MinimumWidth(code []Step) int32 {
        let unreachable = Int32.MaxValue / 2
        let widths = [code.Length + 1](int32, int32, int32)
        widths[code.Length] = (0, 0, unreachable)
        // The loop edges can only add characters, so shortest paths use forward edges.
        for var index = code.Length - 1; index >= 0; index-- {
            let step = code[index]
            let (midSegment, atBoundary, awaitingSlash) = widths[index + 1]
            widths[index] = switch step.Kind {
                case Op.Fork: (Math.Min(midSegment, widths[step.Target].Item1),
                               Math.Min(atBoundary, widths[step.Target].Item2),
                               Math.Min(awaitingSlash, widths[step.Target].Item3))
                case Op.Jump: widths[step.Target]
                case Op.RecursiveStar: (midSegment, Math.Min(midSegment, awaitingSlash), unreachable)
                case Op.Star, Op.DeepStar: (midSegment, midSegment, unreachable)
                case Op.Directories: (1 + atBoundary, 1 + atBoundary, unreachable)
                default: step.Kind == Op.Literal && step.Value == '/' ?
                    (1 + atBoundary, 1 + atBoundary, atBoundary) : (1 + midSegment, 1 + midSegment, unreachable)
            }
        }
        return widths[0].Item2
    }

    private func Consumes(step Step, ch char) bool {
        if step.Kind == Op.Literal { return step.Value == ch }
        if ch == '/' { return false }
        return step.Kind == Op.Any || step.Characters!!.Matches(ch, fold)
    }

    shared {
        internal func Compile(pattern string, git bool, fold bool = false) GlobProgram? {
            if pattern.Contains('\0') { return nil }
            let code = List[Step]()
            let branches = Stack[Branch]()
            var index = 0
            while index < pattern.Length {
                let ch = pattern[index++]
                switch ch {
                    case '\\' {
                        if index == pattern.Length { return nil }
                        // Git folds the candidate but not the byte following a backslash.
                        code.Add(Step(Op.Literal, pattern[index++]))
                    }
                    case '?' { code.Add(Step(Op.Any)) }
                    case '*' {
                        let start = index - 1
                        while index < pattern.Length && pattern[index] == '*' { index++ }
                        if !git {
                            code.Add(Step(index - start >= 2 ? Op.RecursiveStar : Op.Star))
                            continue
                        }
                        let left = start == 0 || pattern[start - 1] == '/'
                        let slash = index < pattern.Length && pattern[index] == '/'
                        let right = index == pattern.Length || slash ||
                            (index + 1 < pattern.Length && pattern[index] == '\\' && pattern[index + 1] == '/')
                        let deep = index - start >= 2 && left && right
                        if deep && slash {
                            index++
                            code.Add(Step(Op.Fork, Target: code.Count + 2))
                            code.Add(Step(Op.Directories))
                        } else {
                            code.Add(Step(deep ? Op.DeepStar : Op.Star))
                        }
                    }
                    case '[' {
                        let characters = ReadSet(pattern, ref index, git)
                        if characters == nil { return nil }
                        code.Add(Step(Op.Set, Characters: characters))
                    }
                    case '{' when !git {
                        branches.Push(Branch(code.Count))
                        code.Add(Step(Op.Fork, Target: code.Count + 1))
                    }
                    case ',' when !git && branches.Count != 0 {
                        let branch = branches.Peek()
                        branch.Exits.Add(code.Count)
                        code.Add(Step(Op.Jump))
                        code[branch.Fork] = Step(Op.Fork, Target: code.Count)
                        branch.Fork = code.Count
                        code.Add(Step(Op.Fork, Target: code.Count + 1))
                    }
                    case '}' when !git {
                        if !branches.TryPop(out let branch) { return nil }
                        if branch.Exits.Count == 0 {
                            code[branch.Fork] = Step(Op.Literal, '{')
                            code.Add(Step(Op.Literal, '}'))
                            continue
                        }
                        for exit in branch.Exits { code[exit] = Step(Op.Jump, Target: code.Count) }
                    }
                    default { code.Add(Step(Op.Literal, fold ? Lower(ch) : ch)) }
                }
            }
            return branches.Count == 0 ? GlobProgram(code.ToArray(), fold) : nil
        }

        internal func Utf8Units(value string) string {
            // Git's wildmatch consumes UTF-8 bytes, including for '?' and bracket expressions.
            for ch in value {
                if ch > '\u007f' { return Encoding.Latin1.GetString(Encoding.UTF8.GetBytes(value)) }
            }
            return value
        }

        internal func Lower(ch char) char {
            return ch >= 'A' && ch <= 'Z' ? char(ch + 32) : ch
        }

        private func ReadSet(pattern string, ref index int32, git bool) CharacterSet? {
            let result = CharacterSet()
            if index < pattern.Length && (pattern[index] == '!' || pattern[index] == '^') {
                result.Negated = true
                index++
            }
            var previous char = '\0'
            var first = true
            while index < pattern.Length {
                let ch = pattern[index++]
                if ch == ']' && !first { return result }
                first = false
                if ch == '\\' {
                    if index == pattern.Length { return nil }
                    previous = pattern[index++]
                    result.Literals.Add(previous)
                } else if ch == '-' && previous != '\0' && index < pattern.Length && pattern[index] != ']' {
                    if pattern[index] == '\\' { index++ }
                    if index == pattern.Length { return nil }
                    let last = pattern[index++]
                    if !git && previous > last { return nil }
                    result.Ranges.Add((previous, last))
                    previous = '\0'
                } else if git && ch == '[' && index < pattern.Length && pattern[index] == ':' {
                    let close = pattern.IndexOf(']', index + 1)
                    if close < 0 { return nil }
                    if close > index + 1 && pattern[close - 1] == ':' {
                        let category = pattern.Substring(index + 1, close - index - 2)
                        if !CharacterSet.IsCategory(category) { return nil }
                        result.Categories.Add(category)
                        index = close + 1
                        previous = '\0'
                    } else {
                        previous = ch
                        result.Literals.Add(ch)
                    }
                } else {
                    previous = ch
                    result.Literals.Add(ch)
                }
            }
            return nil
        }
    }

    private class CharacterSet {
        internal var Negated bool
        internal let Literals HashSet[char] = HashSet[char]()
        internal let Ranges List[(char, char)] = List[(char, char)]()
        internal let Categories List[string] = List[string]()

        internal func Matches(ch char, fold bool) bool {
            // Git checks singleton literals only against the folded candidate, unlike ranges.
            if Literals.Contains(ch) { return !Negated }
            let upper = fold && IsLower(ch) ? char(ch - 32) : ch
            for (low, high) in Ranges {
                if (ch >= low && ch <= high) || (upper >= low && upper <= high) {
                    return !Negated
                }
            }
            for category in Categories {
                if InCategory(ch, category, fold) { return !Negated }
            }
            return Negated
        }

        shared {
            internal func IsCategory(name string) bool {
                return switch name {
                    case "alnum", "alpha", "blank", "cntrl", "digit", "graph",
                         "lower", "print", "punct", "space", "upper", "xdigit": true
                    default: false
                }
            }

            private func IsLower(ch char) bool -> ch >= 'a' && ch <= 'z'

            private func InCategory(ch char, name string, fold bool) bool {
                let lower = IsLower(ch)
                let upper = ch >= 'A' && ch <= 'Z'
                let digit = ch >= '0' && ch <= '9'
                let graph = ch >= '!' && ch <= '~'
                return switch name {
                    case "alnum": lower || upper || digit
                    case "alpha": lower || upper
                    case "blank": ch == ' ' || ch == '\t'
                    case "cntrl": ch <= '\u001f' || ch == '\u007f'
                    case "digit": digit
                    case "graph": graph
                    case "lower": lower
                    case "print": ch >= ' ' && ch <= '~'
                    case "punct": graph && !lower && !upper && !digit
                    case "space": ch == ' ' || (ch >= '\t' && ch <= '\r')
                    case "upper": upper || (fold && lower)
                    default: digit || (ch >= 'A' && ch <= 'F') || (ch >= 'a' && ch <= 'f')
                }
            }
        }
    }
}
