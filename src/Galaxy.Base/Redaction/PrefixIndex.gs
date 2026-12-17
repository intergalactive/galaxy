package Galaxy.Base.Redaction

import System
import System.Collections.Generic

// One Aho-Corasick traversal for both literal registrations and token
// signatures. Fold only routing characters; verify case at the candidate.
internal class PrefixIndex {
    shared {
        private const AnchorLength int32 = 24
    }

    private class Node {
        internal let Edges Dictionary[char, Node] = Dictionary[char, Node]()
        internal var Failure Node? = nil
        internal var Output Node? = nil
        internal var Signature string? = nil
        internal var Literals HashSet[string]? = nil

        internal func Visit(text string, end int32, pass RedactionPass) {
            if let literals = Literals {
                for literal in literals {
                    let start = end - Math.Min(literal.Length, PrefixIndex.AnchorLength)
                    if start < pass.Cut && literal.Length <= text.Length - start &&
                            string.CompareOrdinal(text, start, literal, 0, literal.Length) == 0 {
                        pass.Mask(start, start + literal.Length)
                    }
                }
            }
            if let signature = Signature {
                TokenPatterns.Check(text, end, signature, pass)
            }
        }
    }

    private let root Node = Node()
    private let ascii []Node? = [128]Node?
    private var longest int32 = 160
    internal prop Tail int32 -> longest

    internal init() {
        for signature in TokenPatterns.Signatures {
            Add(signature, signature.Length).Signature = signature
        }
    }

    // Index bounded anchors so 1,024 large escaped registrations do not
    // allocate millions of trie nodes. Full comparisons are ordinal.
    internal func AddLiteral(value string) {
        longest = Math.Max(longest, value.Length)
        let node = Add(value, Math.Min(value.Length, PrefixIndex.AnchorLength))
        if node.Literals == nil {
            node.Literals = HashSet[string](StringComparer.Ordinal)
        }
        let _ = node.Literals!!.Add(value)
    }

    internal func IsLiteral(text string) bool {
        var node = root
        for i in 0 ... Math.Min(text.Length, PrefixIndex.AnchorLength) {
            if !node.Edges.TryGetValue(Fold(text[i]), out let child) {
                return false
            }
            node = child
        }
        return node.Literals?.Contains(text) ?? false
    }

    private func Fold(c char) char {
        return if c >= 'A' && c <= 'Z' { char(int32(c) + 32) } else { c }
    }

    private func Add(value string, count int32) Node {
        var node = root
        for i in 0 ... count {
            let c = Fold(value[i])
            if !node.Edges.ContainsKey(c) {
                node.Edges.Add(c, Node())
            }
            node = node.Edges[c]
        }
        return node
    }

    internal func Build() {
        let queue = Queue[Node]()
        for first in root.Edges.Values {
            first.Failure = root
            queue.Enqueue(first)
        }
        while queue.Count > 0 {
            let node = queue.Dequeue()
            for edge in node.Edges {
                let child = edge.Value
                let fallback = Advance(node.Failure!!, edge.Key)
                child.Failure = fallback
                child.Output = if fallback.Signature != nil || fallback.Literals != nil {
                    fallback
                } else { fallback.Output }
                queue.Enqueue(child)
            }
        }
        for i in 0 ... ascii.Length {
            ascii[i] = Advance(root, Fold(char(i)))
        }
    }

    private func Advance(state Node, c char) Node {
        var node = state
        for {
            if node.Edges.TryGetValue(c, out let next) {
                return next
            }
            if node == root {
                return root
            }
            node = node.Failure!!
        }
    }

    internal func Scan(text string, pass RedactionPass) {
        var node = root
        // A signature can follow up to 76 characters of key material.
        let stop = pass.Cut + Math.Min(text.Length - pass.Cut, 80)
        for i in 0 ... stop {
            let c = text[i]
            if node == root && int32(c) < ascii.Length {
                node = ascii[int32(c)]!!
                if node == root {
                    continue
                }
            } else {
                node = Advance(node, Fold(c))
            }
            node.Visit(text, i + 1, pass)
            var output = node.Output
            while let suffix = output {
                suffix.Visit(text, i + 1, pass)
                output = suffix.Output
            }
        }
    }

    internal func Redact(text string, budget MatchBudget) string {
        return RedactionPass().Run(this, text, text.Length, budget)
    }
}
