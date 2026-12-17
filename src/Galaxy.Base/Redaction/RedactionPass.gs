package Galaxy.Base.Redaction

import System
import System.Collections.Generic
import System.Text

internal enum RunKind { Bearer, Password, Signature, Jwt }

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
    private var committed bool = false
    internal var ScannedTo int32 = 0

    internal init(kind RunKind) {
        Kind = kind
        waiting = kind != RunKind.Jwt
    }

    internal prop Open bool -> !closed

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
        ScannedTo = first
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
                if dots == 0 {
                    ScannedTo = i
                }
                if c == '.' && segment && dots < 2 {
                    dots++
                    segment = false
                } else if char.IsAsciiLetterOrDigit(c) || c == '-' || c == '_' || c == '=' {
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
        if Kind == RunKind.Jwt && !committed && (dots != 2 || !segment) && (finalWindow || i < text.Length) {
            return start
        }
        committed = true
        return i
    }
}

internal class RedactionPass {
    private data struct SpanMatch(Start int32, End int32)

    private let matches List[SpanMatch] = List[SpanMatch]()
    private let continuing List[TokenRun] = List[TokenRun]()
    private let scanned Dictionary[RunKind, int32] = Dictionary[RunKind, int32]()
    private let adjacent Dictionary[int32, int32] = Dictionary[int32, int32]()
    private var carry int32 = 0
    private var cut int32 = 0
    private var budget MatchBudget? = nil
    internal prop Cut int32 -> cut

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
            // A registered token can also be recognized by its signature.
            if matches.Count != 0 {
                let last = matches[matches.Count - 1]
                if last.Start == start && last.End == end {
                    return
                }
            }
            budget?.Count()
            matches.Add(SpanMatch(start, end))
        }
    }

    internal func Variable(text string, start int32, value int32, kind RunKind) {
        if start >= cut {
            if adjacent.ContainsKey(start) && TokenRun(kind).Consume(text, value, false) > value {
                ResolveBoundary(start)
            }
            return
        }
        if scanned.TryGetValue(kind, out let until) && until > value {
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
        // Repeated malformed JWT prefixes in a single segment share the
        // same delimiter. Never re-scan that segment for each prefix.
        scanned[run.Kind] = Math.Max(end, run.ScannedTo)
        if end == text.Length && cut < text.Length && run.Open {
            continuing.Add(run)
        }
        return end
    }

    internal func Run(index PrefixIndex, text string, boundary int32, limit MatchBudget?,
            previousWindows List[AcceptedWindow]? = nil) string {
        cut = boundary
        budget = limit
        matches.Clear()
        scanned.Clear()
        adjacent.Clear()
        var cursor = carry
        if continuing.Count > 0 {
            let previous = continuing.ToArray()
            continuing.Clear()
            for run in previous {
                cursor = Math.Max(cursor, Extend(text, carry, run))
            }
        }
        var start = 0
        if let windows = previousWindows {
            for window in windows {
                let stop = Math.Min(cut, window.End)
                window.Index.Scan(text, this, start, stop)
                start = stop
                if start == cut {
                    break
                }
            }
        }
        if start < cut {
            index.Scan(text, this, start, cut)
        }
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
