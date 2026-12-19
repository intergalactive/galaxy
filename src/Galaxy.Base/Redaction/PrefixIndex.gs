package Galaxy.Base.Redaction

import System
import System.Collections.Generic

internal data struct ClientTerminal(Id int32, Next int32, Length int32, EligibleAt int64)
internal data struct ClientSuffix(Rank int32, Jump int32, GroupAt int64, ChainAt int64, Terminal ClientTerminal)

internal class ClientSuffixCache {
    internal let StartedAt int64
    private let suffixes Dictionary[int32, ClientSuffix] = Dictionary[int32, ClientSuffix]()
    private let pending List[ClientTerminal] = List[ClientTerminal]()
    internal var Visits int64 = 0

    internal init(startedAt int64) { StartedAt = startedAt }

    internal func Knows(id int32) bool -> suffixes.ContainsKey(id)

    internal func Remember(terminal ClientTerminal) { pending.Add(terminal) }

    private func FinishChain() {
        var i = pending.Count - 1
        while i >= 0 {
            let terminal = pending[i]
            let parent = suffixes.GetValueOrDefault(terminal.Next)
            let rank = parent.Rank + 1
            let lower = rank & (rank - 1)
            var jump = terminal.Next
            var groupAt = terminal.EligibleAt
            // A Fenwick-style block covers suffix ranks (lower, rank].
            // Smaller cached blocks partition that interval without overlap.
            while jump != 0 {
                Visits++
                let suffix = suffixes[jump]
                if suffix.Rank <= lower {
                    break
                }
                groupAt = Math.Min(groupAt, suffix.GroupAt)
                jump = suffix.Jump
            }
            let chainAt = if terminal.Next == 0 { terminal.EligibleAt } else { Math.Min(terminal.EligibleAt, parent.ChainAt) }
            suffixes.Add(terminal.Id, ClientSuffix(rank, jump, groupAt, chainAt, terminal))
            i--
        }
        pending.Clear()
    }

    internal func Find(first int32, end int64) int32 {
        FinishChain()
        var current = first
        while current != 0 {
            Visits++
            let suffix = suffixes[current]
            if end >= suffix.Terminal.EligibleAt {
                return suffix.Terminal.Length
            }
            if end < suffix.ChainAt {
                break
            }
            current = if end < suffix.GroupAt { suffix.Jump } else { suffix.Terminal.Next }
        }
        return 0
    }
}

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
        // Grow in pages so compiling a large client index does not keep a
        // doubled backing array or copy all existing states on expansion.
        private let first List[State] = List[State](){State()}
        private let pages List[[]State] = List[[]State]()
        private var count int32 = 1
        private let branches List[Dictionary[char, int32]] = List[Dictionary[char, int32]]()
        private let ascii []int32 = [128]int32
        private let owners Dictionary[int32, int32] = Dictionary[int32, int32]()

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

        internal func Add(value string, hit int32, owner int32 = -1) {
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
            if owner >= 0 {
                let _ = owners.TryAdd(current, owner)
            }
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

        private func Terminal(state int32) int32 {
            let hit = At(state).Hit
            return if hit <= 0 { -hit } else { state }
        }

        internal func ClientHit(state int32, end int64, activation List[int64], cache ClientSuffixCache) int32 {
            let first = Terminal(state)
            if first == 0 {
                return 0
            }
            var current = first
            while current != 0 && !cache.Knows(current) {
                cache.Visits++
                let node = At(current)
                let eligibleAt = activation[owners[current]] + node.Hit
                if current == first && end >= eligibleAt {
                    return node.Hit
                }
                let next = Terminal(node.Failure)
                cache.Remember(ClientTerminal(current, next, node.Hit, eligibleAt))
                current = next
            }
            return cache.Find(first, end)
        }
        internal func Depth(state int32) int32 -> At(state).Depth

        private func Link(queue Queue[int32], parent int32, c char, child int32) {
            var node = At(child)
            if parent != 0 {
                node.Failure = Step(At(parent).Failure, c)
                // Negative hits point straight to the longest terminal suffix.
                // Clients can walk shorter terminals if that hit is too new.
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

    internal func AddLiteral(value string, owner int32 = -1) {
        longest = Math.Max(longest, value.Length)
        literals.Add(value, value.Length, owner)
    }

    internal func Build() { literals.Build() }

    // A raw match touching syntax, including any part of an escape,
    // cannot safely be replaced by rewriting just the decoded leaves.
    internal func SpansJsonSyntax(text string) bool {
        var state = 0
        var syntax = -1
        var quoted = false
        var escapeEnd = 0
        for i in 0 ... text.Length {
            let c = text[i]
            if i < escapeEnd {
                syntax = i
            } else if c == '"' {
                quoted = !quoted
                syntax = i
            } else if !quoted {
                syntax = i
            } else if c == '\\' {
                escapeEnd = i + (if i + 1 < text.Length && text[i + 1] == 'u' { 6 } else { 2 })
                syntax = i
            }
            state = literals.Step(state, c)
            let length = literals.Hit(state)
            if length > 0 && i + 1 - length <= syntax {
                return true
            }
        }
        return false
    }

    internal func Step(state int32, c char) int32 -> literals.Step(state, c)
    internal func Hit(state int32) int32 -> literals.Hit(state)
    internal func ClientHit(state int32, end int64, activation List[int64], cache ClientSuffixCache) int32 {
        return literals.ClientHit(state, end, activation, cache)
    }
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

internal data class ClientShard(Start int32, Count int32, Index PrefixIndex)
internal data class ClientMatcher(Shards []ClientShard, Count int32)

internal data class MatcherSnapshot(Client ClientMatcher, Rotating PrefixIndex) {
    internal func SpansJsonSyntax(text string) bool {
        for shard in Client.Shards {
            if shard.Index.SpansJsonSyntax(text) {
                return true
            }
        }
        return Rotating.SpansJsonSyntax(text)
    }

    internal func Redact(text string, budget MatchBudget) string {
        return RedactionPass().Run(this, text, text.Length, budget)
    }

    internal func Scan(text string, pass RedactionPass) {
        let clientStates = [Client.Shards.Length]int32
        var rotatingState = 0
        for i in 0 ... text.Length {
            var length = 0
            for j in 0 ... clientStates.Length {
                let index = Client.Shards[j].Index
                clientStates[j] = index.Step(clientStates[j], text[i])
                length = Math.Max(length, index.Hit(clientStates[j]))
            }
            if Rotating.Longest != 0 {
                rotatingState = Rotating.Step(rotatingState, text[i])
            }
            length = Math.Max(length, Rotating.Hit(rotatingState))
            if length > 0 {
                pass.Mask(i + 1 - length, i + 1)
            }
        }
    }
}
