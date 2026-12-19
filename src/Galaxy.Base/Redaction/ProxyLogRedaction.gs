package Galaxy.Base.Redaction

import Galaxy.Base.Configuration
import System
import System.Collections.Generic
import System.Text.RegularExpressions

internal shared class ProxyLogRedaction {
    private let assignmentNames HashSet[string] = BuildAssignmentNames()
    private let keys string = BuildKeyPattern()
    private let assignmentPattern string = "\\b" + keys + "\\s*[=:]\\s*" +
        "(?:\"(?<value>[^\"]*)\"?|'(?<value>[^']*)'?|(?<value>[^\\s\"]*))"
    private let assignments Regex = Regex(assignmentPattern,
        RegexOptions.IgnoreCase | RegexOptions.CultureInvariant | RegexOptions.NonBacktracking)
    private const schemePattern string = "[A-Za-z][A-Za-z0-9+.-]*://"
    private const authorityPattern string = "(?<scheme>" + schemePattern + ")(?<authority>[^/\\s?#\"<>\\\\]*)"
    // Keep already-processed assignments intact in the authority pass.
    private let urls Regex = Regex(assignmentPattern + "|" + authorityPattern,
        RegexOptions.IgnoreCase | RegexOptions.CultureInvariant | RegexOptions.NonBacktracking)
    private let authorities Regex = Regex(authorityPattern, RegexOptions.CultureInvariant | RegexOptions.NonBacktracking)
    private let urlTail Regex = Regex("\\A[/#?][^\\s\"<>\\\\]*", RegexOptions.CultureInvariant | RegexOptions.NonBacktracking)
    // Neither '=' nor apostrophes end userinfo. Treat an ambiguous bare
    // token as a whole; preserving an assignment prefix could leak a username.
    private let bare Regex = Regex("[^/\\s?#\"<>\\\\]*@[^/\\s?#\"<>\\\\]*",
        RegexOptions.CultureInvariant | RegexOptions.NonBacktracking)
    private let port Regex = Regex(":[0-9]+[),;.!'\\]}]*\\z", RegexOptions.CultureInvariant | RegexOptions.NonBacktracking)
    private let tokens Regex = Regex("[^\\s\"']+", RegexOptions.CultureInvariant | RegexOptions.NonBacktracking)
    private let credentialPrefix Regex = Regex("\\A(?:" + keys + "=)?(?:;?" + schemePattern + ")?",
        RegexOptions.IgnoreCase | RegexOptions.CultureInvariant | RegexOptions.NonBacktracking)
    // Keep an outer URL and its query key only if no userinfo precedes the nested assignment.
    private let queryProxyPrefix Regex = Regex("\\A" + schemePattern + "[^@/?#]+/[^@?#]*\\?(?:[^@#]*&)?"
        + keys + "=(?:" + schemePattern + ")?",
        RegexOptions.IgnoreCase | RegexOptions.CultureInvariant | RegexOptions.NonBacktracking)
    private let hostPort Regex = Regex("\\A@(?:\\[[^\\]\\s]+\\]|[^\\s:/?&#,;@]+):[0-9]+",
        RegexOptions.CultureInvariant | RegexOptions.NonBacktracking)

    internal func Scan(text string, pass RedactionPass, offset int32) int32 {
        if !text.Contains('@') { return 0 }
        let handled = HashSet[int32]()
        ScanAssignments(text, pass, offset, handled)
        let fallbackChars = ScanAuthorities(text, pass, offset, handled)
        SweepTokens(text, pass, offset)
        return fallbackChars
    }

    internal func IsProxyField(name string) bool ->
        name.Equals("proxyUrl", StringComparison.OrdinalIgnoreCase) || assignmentNames.Contains(name)

    private func BuildAssignmentNames() HashSet[string] {
        let names = HashSet[string](StringComparer.OrdinalIgnoreCase)
        for name in []string{"http_proxy", "https_proxy", "all_proxy", "ftp_proxy"} {
            let _ = names.Add(name)
        }
        for knob in EnvironmentKnobRegistry.Entries {
            if !knob.IsProxyUrl { continue }
            let _ = names.Add(knob.Name)
            if let fallback = knob.FallbackName { let _ = names.Add(fallback) }
        }
        let _ = names.Remove("no_proxy")
        return names
    }

    private func BuildKeyPattern() string {
        let names = List[string]()
        for name in assignmentNames { names.Add(Regex.Escape(name)) }
        return "(?:" + string.Join("|", names) + ")"
    }

    private func SweepTokens(text string, pass RedactionPass, offset int32) {
        for match in tokens.Matches(text) {
            let token = match.Value
            let at = token.LastIndexOf('@')
            if at <= 0 { continue }
            if !token.Contains("://", StringComparison.Ordinal) &&
                !ContainsProxyKey(token) && !hostPort.IsMatch(MemoryExtensions.AsSpan(token, at)) { continue }
            let start = Math.Max(credentialPrefix.Match(token).Length, queryProxyPrefix.Match(token).Length)
            if start < at { pass.Mask(offset + match.Index + start, offset + match.Index + at) }
        }
    }

    private func ContainsProxyKey(token string) bool {
        for name in assignmentNames {
            if token.Contains(name, StringComparison.OrdinalIgnoreCase) { return true }
        }
        return false
    }

    private func ScanAssignments(text string, pass RedactionPass, offset int32, handled HashSet[int32]) {
        for match in assignments.Matches(text) {
            let value = match.Groups["value"]
            let lastAt = value.Value.LastIndexOf('@')
            if lastAt < 0 { continue }
            let separator = value.Value.IndexOf("://", StringComparison.Ordinal)
            let schemeLength = if separator > 0 && separator < lastAt &&
                Uri.CheckSchemeName(value.Value.Substring(0, separator)) { separator + 3 } else { 0 }
            pass.Mask(offset + value.Index + schemeLength, offset + value.Index + lastAt)
            let _ = handled.Add(match.Index)
        }
    }

    private func ScanAuthorities(text string, pass RedactionPass, offset int32, handled HashSet[int32]) int32 {
        var start = 0
        var search = 0
        var followsAuthority = false
        var fallbackChars = 0
        while search < text.Length {
            let match = urls.Match(text, search)
            if !match.Success { break }
            search = match.Index + match.Length
            let value = match.Groups["value"]
            if value.Success && !handled.Contains(match.Index) {
                let length = search - value.Index
                fallbackChars += length
                var url = authorities.Match(text, value.Index, length)
                while url.Success {
                    ScanGap(text.Substring(start, url.Index - start), pass, offset + start, followsAuthority)
                    let authority = url.Groups["authority"].Index
                    let end = url.Index + url.Length
                    var completed = end
                    // Only an authority already open at the closing apostrophe can continue beyond it.
                    if end == search && search > value.Index + value.Length && text[search - 1] == '\'' {
                        while completed < text.Length && !char.IsWhiteSpace(text[completed]) &&
                            !"/?#\"<>\\".Contains(text[completed]) {
                            completed++
                        }
                        fallbackChars += completed - end
                    }
                    let masked = MaskAuthority(text, authority, completed, pass, offset)
                    followsAuthority = true
                    start = if masked { completed } else { end }
                    search = Math.Max(search, start)
                    url = url.NextMatch()
                }
                continue
            }
            ScanGap(text.Substring(start, match.Index - start), pass, offset + start, followsAuthority)
            followsAuthority = match.Groups["scheme"].Success
            if followsAuthority { let _ = MaskAuthority(text, match.Groups["authority"].Index, search, pass, offset) }
            start = search
        }
        ScanGap(text.Substring(start), pass, offset + start, followsAuthority)
        return fallbackChars
    }

    private func MaskAuthority(text string, start int32, end int32, pass RedactionPass, offset int32) bool {
        if start == end { return false }
        let at = text.LastIndexOf('@', end - 1, end - start)
        if at < 0 { return false }
        pass.Mask(offset + start, offset + at)
        return true
    }

    private func ScanGap(text string, pass RedactionPass, offset int32, followsAuthority bool) {
        let skip = if followsAuthority { urlTail.Match(text).Length } else { 0 }
        ScanBare(text.Substring(skip), pass, offset + skip)
    }

    private func ScanBare(text string, pass RedactionPass, offset int32) {
        for match in bare.Matches(text) {
            let authority = match.Value
            let at = authority.LastIndexOf('@')
            let host = authority.Substring(at)
            // In prose, an unqualified user@host can be an email address.
            let colon = authority.IndexOf(':')
            if (colon < 0 || colon >= at) && !port.IsMatch(host) { continue }
            pass.Mask(offset + match.Index, offset + match.Index + at, addProxyScheme: true)
        }
    }
}
