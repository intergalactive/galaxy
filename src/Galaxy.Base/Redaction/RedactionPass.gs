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
    internal prop Waiting bool -> waiting
    internal var ArgumentOffset int32 = 0
    internal prop State RunState -> RunState(Kind, quote, escaped, pendingQuote, waiting, dots, segment)

    internal func Consume(text string, start int32, finalWindow bool, sealedArgument bool = false) int32 {
        var i = start
        ArgumentOffset = start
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
            ArgumentOffset = i
            if i == text.Length {
                return if finalWindow && !sealedArgument { start } else { i }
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
            return if sealedArgument { i } else { start }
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
    private data struct Adjacency(Start int32, Root int32)
    private data struct Continuation(Start int32, Run TokenRun)
    private const TokenLookahead int32 = 176
    private const AdjacencyLimit int32 = 4096

    private let matches List[SpanMatch] = List[SpanMatch]()
    private let counted HashSet[SpanMatch] = HashSet[SpanMatch]()
    private var proxySchemes HashSet[int32]? = nil
    private let continuing List[Continuation] = List[Continuation]()
    private let continuationStates Dictionary[RunState, int32] = Dictionary[RunState, int32]()
    private let scanned Dictionary[RunKind, int32] = Dictionary[RunKind, int32]()
    private let passwords Dictionary[char, int32] = Dictionary[char, int32]()
    private let jwtSegments List[SpanMatch] = List[SpanMatch](3)
    private var jwtHeaderEnd int32 = -1
    private let adjacent Dictionary[int32, Adjacency] = Dictionary[int32, Adjacency]()
    private let awaitingArguments HashSet[int32] = HashSet[int32]()
    private let sealedChains List[SpanMatch] = List[SpanMatch]()
    private var carry int32 = 0
    private var cut int32 = 0
    private var inputLength int32 = 0
    private var tokenStop int32 = 0
    private var finalWindow bool = true
    private var heldArgument int32 = 0
    private var atInputStart bool = true
    private var beforeWindow char = char(0)
    private var budget MatchBudget? = nil
    internal prop Cut int32 -> cut
    internal prop TokenStop int32 -> tokenStop
    internal prop FinalWindow bool -> finalWindow
    internal prop ContinuationCount int32 -> continuing.Count

    internal func AtQueryBoundary(text string, start int32) bool {
        return (start == 0 && atInputStart) || "?;&".Contains(if start == 0 { beforeWindow } else { text[start - 1] })
    }

    private func Remember(start int32, run TokenRun) {
        // Every queued run resumes at the end of the same accepted buffer.
        // Keep the earliest origin so a held-back token does not lose a
        // continuation that is already covered by an emitted marker.
        if continuationStates.TryGetValue(run.State, out let slot) {
            if start < continuing[slot].Start {
                continuing[slot] = Continuation(start, run)
            }
        } else {
            continuationStates.Add(run.State, continuing.Count)
            continuing.Add(Continuation(start, run))
        }
    }

    // A legal token character after a fixed body is ambiguous. Let the
    // automaton validate the next shape instead of accepting an overlong run.
    internal func Fixed(start int32, end int32, boundary bool) {
        if boundary {
            Token(start, end)
        } else {
            var root = start
            if adjacent.TryGetValue(start, out let previous) {
                root = previous.Root
            } else if start >= cut {
                return
            }
            if end - root >= AdjacencyLimit && (finalWindow || inputLength - end >= TokenLookahead) {
                // An arbitrary chain cannot be buffered losslessly forever.
                // Both text and streams seal the same bounded block of bodies.
                Token(start, end)
                if !finalWindow {
                    sealedChains.Add(SpanMatch(root, end))
                }
            } else {
                if !adjacent.TryGetValue(end, out let existing) || root < existing.Root {
                    adjacent[end] = Adjacency(start, root)
                }
                tokenStop = Math.Max(tokenStop, end + Math.Min(inputLength - end, TokenLookahead))
            }
        }
    }

    private func ResolveBoundary(start int32) {
        var next = start
        while adjacent.Remove(next, out let prior) {
            Mask(prior.Start, next)
            next = prior.Start
        }
    }

    internal func Token(start int32, end int32) {
        ResolveBoundary(start)
        Mask(start, end)
    }

    private func ArgumentBoundary(start int32, evidence int32, incomplete bool) {
        if adjacent.TryGetValue(start, out let previous) {
            // Both paths seal at the limit even if the eventual argument is
            // rejected: a stream may already have reached it before deciding.
            if evidence - previous.Root >= AdjacencyLimit {
                ResolveBoundary(start)
                if !finalWindow {
                    sealedChains.Add(SpanMatch(previous.Root, start))
                }
            } else if incomplete {
                awaitingArguments.Add(start)
            }
        }
    }

    internal func Mask(start int32, end int32, addProxyScheme bool = false) {
        if start < cut {
            if addProxyScheme {
                if proxySchemes == nil { proxySchemes = HashSet[int32]() }
                let _ = proxySchemes!!.Add(start)
            }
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
        let followsFixed = adjacent.ContainsKey(start)
        if start >= cut && !followsFixed {
            return
        }
        if kind == RunKind.Password && !followsFixed {
            var arg = value
            while arg < text.Length && (text[arg] == ' ' || text[arg] == '\t') {
                arg++
            }
            let quote = if arg < text.Length && (text[arg] == '"' || text[arg] == '\'') { text[arg] } else { char(0) }
            if CoveredPassword(text, arg, quote) {
                return
            }
        } else if !followsFixed && scanned.GetValueOrDefault(kind) > value {
            return
        }
        let run = TokenRun(kind)
        let end = run.Consume(text, value, finalWindow)
        let incomplete = run.Waiting && !finalWindow
        let evidence = run.ArgumentOffset
        ArgumentBoundary(start, evidence, incomplete)
        if incomplete && evidence - start < AdjacencyLimit {
            heldArgument = Math.Min(heldArgument, start)
            return
        }
        if !run.Waiting && end > value {
            Token(start, end)
            TrackRun(text, start, end, run)
        } else if evidence - start >= AdjacencyLimit {
            Mask(start, evidence)
            TrackRun(text, start, evidence, run)
        }
    }

    private func Extend(text string, start int32, value int32, run TokenRun) int32 {
        let end = run.Consume(text, value, finalWindow, true)
        TrackRun(text, start, end, run)
        return end
    }

    private func CoveredPassword(text string, arg int32, quote char) bool {
        let bound = passwords.GetValueOrDefault(quote)
        if bound <= arg {
            return false
        }
        if quote == char(0) {
            return true
        }
        // The argument starts after a separator or space, so its opening
        // quote is unescaped in the outer run. An even run closes the inner
        // argument on its last quote; an odd run can instead close the outer.
        var after = arg + 1
        while after < text.Length && text[after] == quote {
            after++
        }
        return (after - arg) % 2 == 0 && after <= bound && (after < text.Length || finalWindow)
    }

    private func TrackRun(text string, start int32, end int32, run TokenRun) {
        if run.Kind == RunKind.Password {
            passwords[run.Quote] = Math.Max(passwords.GetValueOrDefault(run.Quote), end)
        } else if run.Kind != RunKind.Jwt {
            scanned[run.Kind] = Math.Max(scanned.GetValueOrDefault(run.Kind), end)
        }
        if start < cut && end == text.Length && !finalWindow && run.Open {
            Remember(start, run)
        }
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
        var segmentStart = value
        while dots < 2 && end < text.Length && text[end] == '.' && nonempty {
            let next = end + 1
            segmentStart = next
            end = SegmentEnd(text, next)
            nonempty = end > next
            dots++
        }
        let valid = dots == 2 && nonempty
        let incomplete = !valid && end == text.Length && !finalWindow
        let evidence = if valid { segmentStart + 1 } else { end }
        ArgumentBoundary(start, evidence, incomplete)
        if incomplete && evidence - start < AdjacencyLimit {
            heldArgument = Math.Min(heldArgument, start)
            return
        }
        if valid {
            Token(start, end)
        } else if evidence - start >= AdjacencyLimit {
            Mask(start, end)
        } else {
            return
        }
        if end == text.Length && !finalWindow && start < cut && !duplicate {
            Remember(start, TokenRun(RunKind.Jwt, dots, nonempty))
        }
    }

    internal func Run(index MatcherSnapshot?, text string, boundary int32, limit MatchBudget?,
            literalHits List[RegisteredMatch]? = nil, offset int64 = 0, preceding char = char(0),
            proxyText string? = nil, proxyOffset int32 = 0, scanTokens bool = true,
            additional MatcherSnapshot? = nil, omit IReadOnlyList[RegisteredMatch]? = nil,
            segment Action[string, int32, int32, bool]? = nil, finalInput bool = true) string {
        cut = boundary
        atInputStart = offset == 0
        beforeWindow = preceding
        inputLength = text.Length
        finalWindow = finalInput && cut == inputLength
        tokenStop = cut + Math.Min(inputLength - cut, TokenLookahead)
        budget = limit
        matches.Clear()
        counted.Clear()
        proxySchemes = nil
        scanned.Clear()
        passwords.Clear()
        jwtSegments.Clear()
        jwtHeaderEnd = -1
        adjacent.Clear()
        awaitingArguments.Clear()
        heldArgument = boundary
        sealedChains.Clear()
        continuationStates.Clear()
        var cursor = carry
        if continuing.Count > 0 {
            let previous = continuing.ToArray()
            continuing.Clear()
            for entry in previous {
                cursor = Math.Max(cursor, Extend(text, -1, carry, entry.Run))
            }
        }
        if let hits = literalHits {
            for hit in hits {
                Mask(int32(hit.Start - offset), int32(hit.End - offset))
            }
        }
        if let snapshot = index {
            let _ = snapshot.ScanRegistered(text, this)
        }
        if let snapshot = additional {
            let _ = snapshot.ScanRegistered(text, this)
        }
        if scanTokens { PrefixIndex.ScanTokens(text, this) }
        if let source = proxyText { let _ = ProxyLogRedaction.Scan(source, this, proxyOffset) }
        if !finalWindow {
            cut = Math.Min(cut, heldArgument)
            for pair in adjacent {
                // Farther from the end, enough lookahead was scanned to
                // know that an unconfirmed chain has no terminal match.
                if inputLength - pair.Key < TokenLookahead || awaitingArguments.Contains(pair.Key) {
                    cut = Math.Min(cut, pair.Value.Root)
                }
            }
            sealedChains.Sort((a, b) -> b.Start.CompareTo(a.Start))
            for block in sealedChains {
                if block.Start < cut && cut < block.End {
                    cut = block.Start
                }
            }
            if cut < boundary {
                let _ = continuing.RemoveAll(entry -> entry.Start >= cut)
            }
        }
        if omit != nil && omit.Count != 0 {
            return WithoutSpans(text, omit)
        }
        if cursor == 0 && matches.Count == 0 {
            if cut > 0 { segment?.Invoke(text, 0, cut, false) }
            return text.Substring(0, cut)
        }

        // Embedded signatures can report a start before a previous match.
        // Take the union so neither suffixes nor overlapping literals leak.
        matches.Sort((a, b) -> a.Start.CompareTo(b.Start))
        let output = StringBuilder()
        for hit in matches {
            if hit.Start >= cut {
                break
            }
            if hit.Start >= cursor {
                if hit.Start > cursor { segment?.Invoke(text, cursor, hit.Start - cursor, false) }
                let _ = output.Append(text, cursor, hit.Start - cursor)
                if proxySchemes?.Contains(hit.Start) == true { let _ = output.Append("http://") }
                segment?.Invoke(text, hit.Start, 0, true)
                let _ = output.Append(RedactionFilter.Marker)
            }
            cursor = Math.Max(cursor, hit.End)
        }
        if cursor < cut {
            segment?.Invoke(text, cursor, cut - cursor, false)
            let _ = output.Append(text, cursor, cut - cursor)
        }
        carry = Math.Max(0, cursor - cut)
        return output.ToString()
    }

    private func WithoutSpans(text string, omit IReadOnlyList[RegisteredMatch]) string {
        // Omission is used only for a complete string. A mask that touches a
        // removed URL component still covers its original span outside it.
        matches.Sort((a, b) -> a.Start.CompareTo(b.Start))
        let output = StringBuilder()
        var start = 0
        var hit = 0
        for i in 0 ... omit.Count + 1 {
            let end = if i == omit.Count { text.Length } else { int32(omit[i].Start) }
            var cursor = start
            while hit < matches.Count && matches[hit].Start < end {
                let span = matches[hit]
                let from = Math.Max(start, span.Start)
                if span.End > cursor {
                    if from >= cursor {
                        let _ = output.Append(text, cursor, from - cursor)
                        let _ = output.Append(RedactionFilter.Marker)
                    }
                    cursor = Math.Min(end, span.End)
                }
                if span.End > end { break }
                hit++
            }
            if cursor < end { let _ = output.Append(text, cursor, end - cursor) }
            if i < omit.Count { start = int32(omit[i].End) }
        }
        return output.ToString()
    }
}
