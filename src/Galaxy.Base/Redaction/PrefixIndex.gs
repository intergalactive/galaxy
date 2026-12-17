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
    }

    private class Machine {
        private let states List[State] = List[State](){State()}
        private let branches List[Dictionary[char, int32]] = List[Dictionary[char, int32]]()
        private let ascii []int32 = [128]int32

        private func Child(node State, c char) int32 {
            if node.Next < 0 {
                return branches[-node.Next - 1].GetValueOrDefault(c)
            }
            return if node.Edge == c { node.Next } else { 0 }
        }

        internal func Add(value string, hit int32) {
            var current = 0
            for c in value {
                var parent = states[current]
                var next = Child(parent, c)
                if next == 0 {
                    next = states.Count
                    states.Add(State())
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
                    states[current] = parent
                }
                current = next
            }
            var terminal = states[current]
            terminal.Hit = hit
            states[current] = terminal
        }

        internal func Step(state int32, c char) int32 {
            var current = state
            while current != 0 {
                let node = states[current]
                let next = Child(node, c)
                if next != 0 {
                    return next
                }
                current = node.Failure
            }
            return if int32(c) < 128 { ascii[int32(c)] } else { Child(states[0], c) }
        }

        internal func Hit(state int32) int32 -> states[state].Hit

        private func Link(queue Queue[int32], parent int32, c char, child int32) {
            var node = states[child]
            if parent != 0 {
                node.Failure = Step(states[parent].Failure, c)
                // Shorter hits ending at the same character are entirely
                // contained in the longest hit. Their union needs one range.
                if node.Hit == 0 {
                    node.Hit = states[node.Failure].Hit
                }
                states[child] = node
            }
            queue.Enqueue(child)
        }

        internal func Build() {
            for i in 0 ... ascii.Length {
                ascii[i] = Child(states[0], char(i))
            }
            let queue = Queue[int32]()
            queue.Enqueue(0)
            while queue.Count != 0 {
                let current = queue.Dequeue()
                let node = states[current]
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
    }

    private let literals Machine = Machine()
    private var longest int32 = 0
    internal prop Tail int32 -> Math.Max(longest, 192)

    internal func AddLiteral(value string) {
        longest = Math.Max(longest, value.Length)
        literals.Add(value, value.Length)
    }

    internal func Build() { literals.Build() }

    // A nested JSON string is also text. A match spanning a delimiter
    // cannot safely be replaced by rewriting just the decoded leaves.
    internal func SpansJsonSyntax(text string) bool {
        var state = 0
        var content = -1
        var escaped = false
        for i in 0 ... text.Length {
            let c = text[i]
            if c == '"' && !escaped {
                content = if content < 0 { i + 1 } else { -1 }
            }
            escaped = c == '\\' && !escaped
            state = literals.Step(state, c)
            let length = literals.Hit(state)
            if length > 0 && (content < 0 || i + 1 - length < content) {
                return true
            }
        }
        return false
    }

    // Each accepted interval owns matches *starting* in it. Look ahead
    // far enough to finish those literals, even into a later interval.
    internal func Scan(text string, pass RedactionPass, start int32, end int32) {
        var literalState = 0
        var tokenState = 0
        let literalStop = end + Math.Min(text.Length - end, longest)
        // Scan the process-independent signatures once, including enough
        // lookahead to validate adjacent fixed tokens and embedded key tags.
        let tokenStop = if start == 0 { pass.Cut + Math.Min(text.Length - pass.Cut, 176) } else { 0 }
        for i in start ... Math.Max(literalStop, tokenStop) {
            let c = text[i]
            if i < literalStop {
                literalState = literals.Step(literalState, c)
                if literalState != 0 {
                    let length = literals.Hit(literalState)
                    if length > 0 && i + 1 - length < end {
                        pass.Mask(i + 1 - length, i + 1)
                    }
                }
            }
            if i < tokenStop {
                let folded = if c >= 'A' && c <= 'Z' { char(int32(c) + 32) } else { c }
                tokenState = PrefixIndex.signatures.Step(tokenState, folded)
                if tokenState != 0 {
                    let hit = PrefixIndex.signatures.Hit(tokenState)
                    if hit > 0 {
                        TokenPatterns.Check(text, i + 1, TokenPatterns.Signatures[hit - 1], pass)
                    }
                }
            }
        }
    }

    internal func Redact(text string, budget MatchBudget) string {
        return RedactionPass().Run(this, text, text.Length, budget)
    }
}
