package Galaxy.Base.Redaction

import System
import System.Collections.Generic

// Full-length Aho-Corasick states. Most states have one edge, so only
// branching states pay for a dictionary. Zero is the root / absent edge.
internal class PrefixIndex {
    private data struct State {
        internal var Edge char
        internal var Next int32
        internal var Failure int32
        internal var Hit int32
        internal var Depth int32
    }

    private class Machine {
        private const PageShift int32 = 12
        private const PageLength int32 = 1 << PageShift
        // Grow in pages so compiling a large literal index does not keep a
        // doubled backing array or copy all existing states on expansion.
        private let first List[State] = List[State](){State()}
        private let pages List[[]State] = List[[]State]()
        private var count int32 = 1
        private let branches List[Dictionary[char, int32]] = List[Dictionary[char, int32]]()
        private let ascii []int32 = [128]int32

        private func At(state int32) State {
            return if state < PageLength { first[state] } else { pages[(state >> PageShift) - 1][state & (PageLength - 1)] }
        }

        private func Set(state int32, value State) {
            if state < PageLength {
                first[state] = value
            } else {
                pages[(state >> PageShift) - 1][state & (PageLength - 1)] = value
            }
        }

        private func Child(node State, c char) int32 {
            if node.Next < 0 {
                return branches[-node.Next - 1].GetValueOrDefault(c)
            }
            return if node.Edge == c { node.Next } else { 0 }
        }

        internal func Add(value string, hit int32) {
            var current = 0
            for c in value {
                var parent = At(current)
                var next = Child(parent, c)
                if next == 0 {
                    next = count
                    var child = State()
                    child.Depth = parent.Depth + 1
                    if next < PageLength {
                        first.Add(child)
                    } else {
                        if (next & (PageLength - 1)) == 0 {
                            pages.Add([PageLength]State)
                        }
                        Set(next, child)
                    }
                    count++
                    if parent.Next == 0 {
                        parent.Edge = c
                        parent.Next = next
                    } else {
                        if parent.Next > 0 {
                            let edges = Dictionary[char, int32]()
                            edges.Add(parent.Edge, parent.Next)
                            branches.Add(edges)
                            parent.Next = -branches.Count
                        }
                        branches[-parent.Next - 1].Add(c, next)
                    }
                    Set(current, parent)
                }
                current = next
            }
            var terminal = At(current)
            terminal.Hit = hit
            Set(current, terminal)
        }

        internal func Step(state int32, c char) int32 {
            var current = state
            while current != 0 {
                let node = At(current)
                let next = Child(node, c)
                if next != 0 {
                    return next
                }
                current = node.Failure
            }
            return if int32(c) < 128 { ascii[int32(c)] } else { Child(At(0), c) }
        }

        internal func Hit(state int32) int32 {
            let hit = At(state).Hit
            return if hit < 0 { At(-hit).Hit } else { hit }
        }

        internal func Depth(state int32) int32 -> At(state).Depth

        private func Link(queue Queue[int32], parent int32, c char, child int32) {
            var node = At(child)
            if parent != 0 {
                node.Failure = Step(At(parent).Failure, c)
                // Negative hits point straight to the longest terminal suffix.
                if node.Hit == 0 {
                    let suffix = At(node.Failure).Hit
                    node.Hit = if suffix > 0 { -node.Failure } else { suffix }
                }
                Set(child, node)
            }
            queue.Enqueue(child)
        }

        internal func Build() {
            for i in 0 ... ascii.Length {
                ascii[i] = Child(At(0), char(i))
            }
            let queue = Queue[int32]()
            queue.Enqueue(0)
            while queue.Count != 0 {
                let current = queue.Dequeue()
                let node = At(current)
                if node.Next > 0 {
                    Link(queue, current, node.Edge, node.Next)
                } else if node.Next < 0 {
                    for edge in branches[-node.Next - 1] {
                        Link(queue, current, edge.Key, edge.Value)
                    }
                }
            }
        }
    }

    private let literals Machine = Machine()
    private var longest int32 = 0
    internal prop Longest int32 -> longest

    internal func AddLiteral(value string) {
        longest = Math.Max(longest, value.Length)
        literals.Add(value, value.Length)
    }

    internal func Build() { literals.Build() }

    internal func Step(state int32, c char) int32 -> literals.Step(state, c)
    internal func Hit(state int32) int32 -> literals.Hit(state)
    internal func Depth(state int32) int32 -> literals.Depth(state)

    shared {
        private let signatures Machine = TokenMachine()

        private func TokenMachine() Machine {
            let machine = Machine()
            for i in 0 ... TokenPatterns.Signatures.Length {
                machine.Add(TokenPatterns.Signatures[i].ToLowerInvariant(), i + 1)
            }
            machine.Build()
            return machine
        }

        internal func ScanTokens(text string, pass RedactionPass) {
            var tokenState = 0
            var i = 0
            while i < pass.TokenStop {
                let c = text[i]
                let folded = if c >= 'A' && c <= 'Z' { char(int32(c) + 32) } else { c }
                tokenState = signatures.Step(tokenState, folded)
                if tokenState != 0 {
                    let hit = signatures.Hit(tokenState)
                    if hit > 0 {
                        TokenPatterns.Check(text, i + 1, TokenPatterns.Signatures[hit - 1], pass)
                    }
                }
                i++
            }
        }
    }
}

internal data class MatcherSnapshot(Client ClientMatcher, Rotating PrefixIndex, RotationVersion int64) {
    // A complete string has one registration snapshot and no stream history.
    private class RawScan {
        private let snapshot MatcherSnapshot
        private let states []int32
        private var rotatingState int32 = 0
        private var steps int64 = 0

        internal init(snapshot MatcherSnapshot) {
            this.snapshot = snapshot
            states = [snapshot.Client.Shards.Length]int32
        }

        internal func Step(c char) int32 {
            var length = 0
            if snapshot.Rotating.Longest != 0 {
                rotatingState = snapshot.Rotating.Step(rotatingState, c)
                length = snapshot.Rotating.Hit(rotatingState)
            }
            let shards = snapshot.Client.Shards
            for i in 0 ... shards.Length {
                let index = shards[i].Index
                let state = index.Step(states[i], c, ref steps)
                states[i] = state
                let hit = index.Output(state)
                if hit != 0 {
                    length = Math.Max(length, index.Depth(index.Term(hit).State))
                }
            }
            return length
        }
    }

    // Raw matches cannot touch escapes; no match can touch structure. These
    // spans cannot safely be replaced by rewriting just the decoded leaves.
    internal func SpansJsonSyntax(text string) bool {
        if Client.Count == 0 && Rotating.Longest == 0 {
            return false
        }
        let scan RegisteredScan? = if text.Contains('\\') { RegisteredScan() } else { nil }
        scan?.Prepare(this, maxLength: text.Length)
        let raw RawScan? = if scan == nil { RawScan(this) } else { nil }
        let structureAt = if scan == nil { []int32{} } else { [RegisteredScan.RecentEnds]int32 }
        var syntax = -1
        var structure = -1
        var quoted = false
        var escapeEnd = 0
        for i in 0 ... text.Length {
            let c = text[i]
            if i < escapeEnd {
                syntax = i
            } else if c == '"' {
                quoted = !quoted
                syntax = i
                structure = i
            } else if !quoted {
                syntax = i
                structure = i
            } else if c == '\\' {
                escapeEnd = i + (if i + 1 < text.Length && text[i + 1] == 'u' { 6 } else { 2 })
                syntax = i
            }
            if let decoded = scan {
                // A failed escape may emit a match ending before this
                // character, so check the structure as of its actual end.
                structureAt[i % structureAt.Length] = structure
                for hit in decoded.Step(Client, c, int64(i) + 1) {
                    if TouchesStructure(hit, structureAt) { return true }
                }
                if decoded.RawLength > 0 && i + 1 - decoded.RawLength <= syntax {
                    return true
                }
            } else {
                let length = raw!!.Step(c)
                if length > 0 && i + 1 - length <= syntax { return true }
            }
        }
        if let decoded = scan {
            for hit in decoded.Finish(Client) {
                if TouchesStructure(hit, structureAt) { return true }
            }
        }
        return false
    }

    private func TouchesStructure(hit RegisteredMatch, structureAt []int32) bool ->
        hit.Start <= structureAt[int32(hit.End - 1) % structureAt.Length]

    internal func Redact(text string, budget MatchBudget, scanTokens bool = true) string {
        return RedactionPass().Run(this, text, text.Length, budget, scanTokens: scanTokens)
    }

    internal func RedactText(text string, scanTokens bool) string {
        try { return Redact(text, MatchBudget(), scanTokens) }
        catch (RedactionLimitException) { return RedactionFilter.Marker }
    }

    internal func HasMatch(text string) bool {
        try {
            let _ = Redact(text, MatchBudget(0))
            return false
        } catch (RedactionLimitException) {
            return true
        }
    }

    internal func ScanRegistered(text string, pass RedactionPass? = nil) bool {
        if Client.Count == 0 && Rotating.Longest == 0 {
            return false
        }
        // Without escape introducers both decoded views are identical to the
        // source. This test is only valid for a complete string, not a chunk.
        if !text.Contains('\\') {
            return ScanRaw(text, pass)
        }
        let scan = RegisteredScan()
        scan.Prepare(this, maxLength: text.Length)
        var matched = false
        for i in 0 ... text.Length {
            for hit in scan.Step(Client, text[i], int64(i) + 1) {
                if pass == nil { return true }
                pass.Mask(int32(hit.Start), int32(hit.End))
                matched = true
            }
        }
        for hit in scan.Finish(Client) {
            if pass == nil { return true }
            pass.Mask(int32(hit.Start), int32(hit.End))
            matched = true
        }
        return matched
    }

    private func ScanRaw(text string, pass RedactionPass?) bool {
        let scan = RawScan(this)
        var matched = false
        for i in 0 ... text.Length {
            let length = scan.Step(text[i])
            if length != 0 {
                if pass == nil { return true }
                pass.Mask(i + 1 - length, i + 1)
                matched = true
            }
        }
        return matched
    }
}
