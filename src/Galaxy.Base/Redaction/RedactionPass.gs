package Galaxy.Base.Redaction

import System
import System.Collections.Generic
import System.Text

internal enum RunKind { Bearer, Password, Signature, Jwt }

internal data struct RunState(
    Kind RunKind, Quote char, Escaped bool, PendingQuote bool, Waiting bool, Dots int32, Segment bool
)

// A credential argument can be arbitrarily long. Across windows retain only
// its lexical state, never a growing copy of the argument.
internal class TokenRun {
    internal let Kind RunKind
    private var quote char = char(0)
    private var escaped bool = false
    private var pendingQuote bool = false
    private var waiting bool = true
    private var closed bool = false
    private var dots int32 = 0
    private var segment bool = true
    internal init(kind RunKind, jwtDots int32 = 0, jwtSegment bool = true) {
        Kind = kind
        waiting = kind != RunKind.Jwt
        dots = jwtDots
        segment = jwtSegment
    }

    internal prop Open bool -> !closed
    internal prop Quote char -> quote
    internal prop State RunState -> RunState(Kind, quote, escaped, pendingQuote, waiting, dots, segment)

    internal func Consume(text string, start int32, finalWindow bool) int32 {
        var i = start
        if pendingQuote {
            pendingQuote = false
            if i == text.Length || text[i] != quote {
                closed = true
                return i
            }
            i++
        }
        if waiting {
            while i < text.Length && (text[i] == ' ' || text[i] == '\t') {
                i++
            }
            if i == text.Length {
                return if finalWindow { start } else { i }
            }
            waiting = false
            if Kind == RunKind.Password && (text[i] == '"' || text[i] == '\'') {
                quote = text[i]
                i++
            }
        }
        let first = i
        while i < text.Length {
            let c = text[i]
            if quote != char(0) {
                if !escaped && c == quote {
                    if i + 1 < text.Length && text[i + 1] == quote {
                        i += 2
                        continue
                    }
                    if i + 1 == text.Length && !finalWindow {
                        pendingQuote = true
                        return i + 1
                    }
                    closed = true
                    return i + 1
                }
                escaped = !escaped && c == '\\'
            } else if Kind == RunKind.Jwt {
                if c == '.' && segment && dots < 2 {
                    dots++
                    segment = false
                } else if TokenRun.IsJwtChar(c) {
                    segment = true
                } else {
                    break
                }
            } else if Kind == RunKind.Bearer {
                if !char.IsAsciiLetterOrDigit(c) && !"-._~+/=".Contains(c) {
                    break
                }
            } else if char.IsWhiteSpace(c) || ";,\"'&".Contains(c) {
                break
            }
            i++
        }
        if i == first && quote == char(0) {
            return start
        }
        return i
    }

    shared {
        internal func IsJwtChar(c char) bool {
            return char.IsAsciiLetterOrDigit(c) || c == '-' || c == '_' || c == '='
        }
    }
}

internal class RedactionPass {
    private data struct SpanMatch(Start int32, End int32)

    private let matches List[SpanMatch] = List[SpanMatch]()
    private let counted HashSet[SpanMatch] = HashSet[SpanMatch]()
    private let continuing List[TokenRun] = List[TokenRun]()
    private let continuationStates HashSet[RunState] = HashSet[RunState]()
    private let scanned Dictionary[RunKind, int32] = Dictionary[RunKind, int32]()
    private let passwords Dictionary[char, int32] = Dictionary[char, int32]()
    private let jwtSegments List[SpanMatch] = List[SpanMatch](3)
    private var jwtHeaderEnd int32 = -1
    private let adjacent Dictionary[int32, int32] = Dictionary[int32, int32]()
    private var carry int32 = 0
    private var cut int32 = 0
    private var budget MatchBudget? = nil
    internal prop Cut int32 -> cut
    internal prop ContinuationCount int32 -> continuing.Count

    private func Remember(run TokenRun) {
        // Every queued run resumes at the end of the same accepted buffer.
        // Its start is already masked; identical lexer states have identical futures.
        if continuationStates.Add(run.State) {
            continuing.Add(run)
        }
    }

    // A legal token character after a fixed body is ambiguous. Let the
    // automaton validate the next shape instead of accepting an overlong run.
    internal func Fixed(start int32, end int32, boundary bool) {
        if boundary {
            Token(start, end)
        } else if start < cut {
            adjacent[end] = start
        } else {
            // A chain continues into the retained tail. The validated body
            // there is enough to protect preceding tokens before emission.
            ResolveBoundary(start)
        }
    }

    private func ResolveBoundary(start int32) {
        var next = start
        while adjacent.Remove(next, out let prior) {
            Mask(prior, next)
            next = prior
        }
    }

    internal func Token(start int32, end int32) {
        ResolveBoundary(start)
        Mask(start, end)
    }

    internal func Mask(start int32, end int32) {
        if start < cut {
            let hit = SpanMatch(start, end)
            if let limit = budget {
                // A registered token can also be recognized by its signature.
                if !counted.Add(hit) {
                    return
                }
                limit.Count()
            }
            matches.Add(hit)
        }
    }

    internal func Variable(text string, start int32, value int32, kind RunKind) {
        if kind == RunKind.Jwt {
            Jwt(text, start, value)
            return
        }
        if start >= cut {
            if adjacent.ContainsKey(start) && TokenRun(kind).Consume(text, value, false) > value {
                ResolveBoundary(start)
            }
            return
        }
        if kind == RunKind.Password {
            var arg = value
            while arg < text.Length && (text[arg] == ' ' || text[arg] == '\t') {
                arg++
            }
            let quote = if arg < text.Length && (text[arg] == '"' || text[arg] == '\'') { text[arg] } else { char(0) }
            if passwords.GetValueOrDefault(quote) > arg {
                return
            }
        } else if scanned.GetValueOrDefault(kind) > value {
            return
        }
        let run = TokenRun(kind)
        let end = Extend(text, value, run)
        if end > value {
            Token(start, end)
        }
    }

    private func Extend(text string, value int32, run TokenRun) int32 {
        let end = run.Consume(text, value, text.Length == cut)
        if run.Kind == RunKind.Password {
            // A nested argument can start a different quote mode, or open
            // a new quoted value at the outer argument's closing quote.
            let bound = if run.Quote == char(0) { end } else { end - 1 }
            passwords[run.Quote] = Math.Max(passwords.GetValueOrDefault(run.Quote), bound)
        } else if run.Kind != RunKind.Jwt {
            scanned[run.Kind] = Math.Max(scanned.GetValueOrDefault(run.Kind), end)
        }
        if end == text.Length && cut < text.Length && run.Open {
            Remember(run)
        }
        return end
    }

    private func SegmentEnd(text string, start int32) int32 {
        // The next header can start in any of the three most recently
        // scanned segments. Reuse those boundaries as the scan advances.
        for segment in jwtSegments {
            if start >= segment.Start && start <= segment.End {
                return segment.End
            }
        }
        var end = start
        while end < text.Length && TokenRun.IsJwtChar(text[end]) {
            end++
        }
        if jwtSegments.Count == 3 {
            jwtSegments.RemoveAt(0)
        }
        jwtSegments.Add(SpanMatch(start, end))
        return end
    }

    private func Jwt(text string, start int32, value int32) {
        if start >= cut && !adjacent.ContainsKey(start) {
            return
        }
        let first = SegmentEnd(text, value)
        let duplicate = value <= jwtHeaderEnd
        jwtHeaderEnd = first
        if duplicate && !adjacent.ContainsKey(start) {
            return
        }
        var end = first
        var dots = 0
        var nonempty = true
        while dots < 2 && end < text.Length && text[end] == '.' && nonempty {
            let next = end + 1
            end = SegmentEnd(text, next)
            nonempty = end > next
            dots++
        }
        let incomplete = end == text.Length && cut < text.Length
        if end > value && ((dots == 2 && nonempty) || incomplete) {
            Token(start, end)
            if incomplete && start < cut && !duplicate {
                Remember(TokenRun(RunKind.Jwt, dots, nonempty))
            }
        }
    }

    internal func Run(index MatcherSnapshot?, text string, boundary int32, limit MatchBudget?,
            literalHits List[StreamMatch]? = nil, offset int64 = 0) string {
        cut = boundary
        budget = limit
        matches.Clear()
        counted.Clear()
        scanned.Clear()
        passwords.Clear()
        jwtSegments.Clear()
        jwtHeaderEnd = -1
        adjacent.Clear()
        continuationStates.Clear()
        var cursor = carry
        if continuing.Count > 0 {
            let previous = continuing.ToArray()
            continuing.Clear()
            for run in previous {
                cursor = Math.Max(cursor, Extend(text, carry, run))
            }
        }
        if let hits = literalHits {
            for hit in hits {
                Mask(int32(hit.Start - offset), int32(hit.End - offset))
            }
        }
        if let snapshot = index {
            snapshot.Scan(text, this)
        }
        PrefixIndex.ScanTokens(text, this)
        if cursor == 0 && matches.Count == 0 {
            return text.Substring(0, cut)
        }

        // Embedded signatures can report a start before a previous match.
        // Take the union so neither suffixes nor overlapping literals leak.
        matches.Sort((a, b) -> a.Start.CompareTo(b.Start))
        let output = StringBuilder()
        for hit in matches {
            if hit.Start >= cursor {
                let _ = output.Append(text, cursor, hit.Start - cursor)
                let _ = output.Append(RedactionFilter.Marker)
            }
            cursor = Math.Max(cursor, hit.End)
        }
        if cursor < cut {
            let _ = output.Append(text, cursor, cut - cursor)
        }
        carry = Math.Max(0, cursor - cut)
        return output.ToString()
    }
}
