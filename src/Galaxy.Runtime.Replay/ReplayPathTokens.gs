package Galaxy.Runtime.Replay

import System
import System.Text
import System.Text.RegularExpressions

internal shared class ReplayPathTokens {
    internal const nameCharacters string = "\\p{L}\\p{N}\\p{M}\\p{Cs}_"
    internal const componentStart string = "[" + nameCharacters + ".~@(\\[]"
    internal const leftBoundary string = "(?<![" + nameCharacters + "./\\\\:<-])"

    private const quotedComponentChars string = nameCharacters + ".()@~+\\[\\]\\-"
    private const quotedComponentChar string = "[" + quotedComponentChars + "]"
    private const quotedComponent string = quotedComponentChar + "(?:[" + quotedComponentChars + " ]*" + quotedComponentChar + ")?"
    private const quotedSeparator string = "[\\\\/]"

    private let absoluteStart Regex = Regex(
        leftBoundary + "(?:" + Regex.Escape(ReplayPlaceholders.Workdir) +
        "/|[A-Za-z]:[\\\\/]|\\\\\\\\(?=" + componentStart + ")|//?(?=" + componentStart + "))",
        RegexOptions.CultureInvariant
    )
    private let quotedToken Regex = Regex(
        "(?<![" + nameCharacters + "])(?<quote>[\"'`])(?<content>(?:(?!\\k<quote>)[^\\r\\n])*)\\k<quote>",
        RegexOptions.CultureInvariant
    )
    private let quotedPathRoot Regex = Regex(
        "(?:\\A|(?<=[\\s\"'`=:,;!?<>|{}]))(?:[/~]|[A-Za-z]:[\\\\/]|\\\\\\\\|" +
        Regex.Escape(ReplayPlaceholders.Workdir) + "/)",
        RegexOptions.CultureInvariant
    )
    private let quotedRelativePath Regex = Regex(
        "\\A(?:\\.{1,2}(?:" + quotedSeparator + quotedComponent + ")+|" +
        quotedComponent + "(?:" + quotedSeparator + quotedComponent + "){2,}|" +
        quotedComponent + "(?:" + quotedSeparator + quotedComponent + ")*" + quotedSeparator +
        quotedComponent + "\\.[" + nameCharacters + "]+)\\z",
        RegexOptions.CultureInvariant
    )

    internal func IsSeparator(c char, windows bool) bool -> c == '/' || (windows && c == '\\')

    internal func QuoteBefore(text string, index int32) char ->
        if index > 0 && IsQuote(text[index - 1]) { text[index - 1] } else { '\0' }

    internal func NormalizeQuotedRelativePath(text string) string ->
        if !quotedPathRoot.IsMatch(text) && quotedRelativePath.IsMatch(text) { text.Replace('\\', '/') } else { text }

    internal func TransformQuotedTokens(text string, quoted Func[string, string], unquoted Func[string, string]) string {
        let output = StringBuilder(text.Length)
        var cursor = 0
        for token in quotedToken.Matches(text) {
            let content = token.Groups["content"]
            let quote = text[token.Index]
            let _ = output.Append(unquoted(text.Substring(cursor, token.Index - cursor)))
                .Append(quote).Append(quoted(content.Value)).Append(quote)
            cursor = token.Index + token.Length
        }
        return output.Append(unquoted(text.Substring(cursor))).ToString()
    }

    internal func OutsideAbsolutePaths(text string, transform Func[string, string]) string {
        var cursor = 0
        let output = StringBuilder(text.Length)
        while cursor < text.Length {
            let match = absoluteStart.Match(text, cursor)
            if !match.Success {
                let _ = output.Append(transform(text.Substring(cursor)))
                break
            }
            let end = ScanEnd(text, match.Index, match.Index + match.Length)
            if match.Index > cursor {
                let _ = output.Append(transform(text.Substring(cursor, match.Index - cursor)))
            }
            let _ = output.Append(text, match.Index, end - match.Index)
            cursor = end
        }
        return output.ToString()
    }

    internal func ScanEnd(text string, pathStart int32, tailStart int32) int32 {
        let quote = QuoteBefore(text, pathStart)
        let close = FindClosingQuote(text, tailStart, quote)
        if close >= 0 {
            return close
        }

        var end = tailStart
        var parens = 0
        var brackets = 0
        while end < text.Length {
            let c = text[end]
            if char.IsWhiteSpace(c) || IsQuote(c) || c == '<' || c == '>' ||
               c == ';' || c == '|' || c == '?' || c == '*' || c == '{' || c == '}' ||
               (c == ',' && StartsAbsolutePath(text, end + 1)) {
                break
            }
            if c == '(' {
                parens += 1
            } else if c == ')' {
                if parens > 0 {
                    parens -= 1
                } else if end + 1 == text.Length || !IsSeparator(text[end + 1], true) {
                    break
                }
            } else if c == '[' {
                brackets += 1
            } else if c == ']' {
                if brackets > 0 {
                    brackets -= 1
                } else if end + 1 == text.Length || !IsSeparator(text[end + 1], true) {
                    break
                }
            }
            end += 1
        }
        if end == text.Length || char.IsWhiteSpace(text[end]) {
            while end > tailStart && (text[end - 1] == '.' || text[end - 1] == ',' || text[end - 1] == '!') {
                end -= 1
            }
        }
        return end
    }

    private func StartsAbsolutePath(text string, index int32) bool {
        if index >= text.Length {
            return false
        }
        let c = text[index]
        if c == '/' || (c == '\\' && index + 1 < text.Length && text[index + 1] == '\\') ||
           (index + 2 < text.Length && char.IsAsciiLetter(c) && text[index + 1] == ':' && IsSeparator(text[index + 2], true)) {
            return true
        }
        let placeholder = ReplayPlaceholders.Workdir
        return c == '$' && index + placeholder.Length < text.Length &&
            string.CompareOrdinal(text, index, placeholder, 0, placeholder.Length) == 0 &&
            text[index + placeholder.Length] == '/'
    }

    private func IsQuote(c char) bool -> c == '"' || c == '\'' || c == '`'

    private func FindClosingQuote(text string, tailStart int32, quote char) int32 {
        if quote != '\0' {
            for i in tailStart ... text.Length {
                if text[i] == '\r' || text[i] == '\n' {
                    break
                }
                if text[i] == quote {
                    return i
                }
            }
        }
        return -1
    }

    // Linear backward scan from a known session-state anchor when no catalog path slot is available.
    internal func FindPathStart(text string, anchorIndex int32, tailStart int32, lowerBound int32, exactEnd bool = false) int32 {
        var i = anchorIndex
        let terminalQuote = if exactEnd && tailStart < text.Length && IsQuote(text[tailStart]) { text[tailStart] } else { '\0' }
        var seenQuotes = 0
        while i > lowerBound && (!exactEnd || terminalQuote != '\0') {
            let c = text[i - 1]
            if c == '\r' || c == '\n' || c == '<' || c == '>' {
                break
            }
            if IsQuote(c) && (!exactEnd || c == terminalQuote) {
                let bit = if c == '"' { 1 } else if c == '\'' { 2 } else { 4 }
                if (seenQuotes & bit) == 0 && StartsAbsolutePath(text, i) &&
                   (exactEnd || FindClosingQuote(text, tailStart, c) >= 0) {
                    return i
                }
                if exactEnd {
                    break
                }
                seenQuotes = seenQuotes | bit
            }
            i -= 1
        }
        i = anchorIndex
        while i > lowerBound {
            let c = text[i - 1]
            if IsHardDelimiter(c) {
                break
            }
            if c == ':' {
                if i >= 2 && char.IsAsciiLetter(text[i - 2]) && i < text.Length &&
                   IsSeparator(text[i], true) && (i == 2 || IsHardDelimiter(text[i - 3]) || text[i - 3] == ':') {
                    i -= 2
                }
                break
            }
            if c == '}' {
                let placeholder = ReplayPlaceholders.Workdir
                if i >= placeholder.Length &&
                   string.CompareOrdinal(text, i - placeholder.Length, placeholder, 0, placeholder.Length) == 0 {
                    i -= placeholder.Length
                    continue
                }
                break
            }
            if c == '{' {
                break
            }
            i -= 1
        }
        return i
    }

    internal func IsHardDelimiter(c char) bool ->
        char.IsWhiteSpace(c) || IsQuote(c) || c == '<' || c == '>' || c == '(' || c == ')' ||
        c == '[' || c == ']' || c == ',' || c == ';' || c == '=' || c == '!' || c == '?'
}
