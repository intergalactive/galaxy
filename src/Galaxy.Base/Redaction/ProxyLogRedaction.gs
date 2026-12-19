package Galaxy.Base.Redaction

import Galaxy.Base.Configuration
import System
import System.Collections.Generic
import System.Text
import System.Text.RegularExpressions

internal shared class ProxyLogRedaction {
    private let assignmentPattern string = BuildAssignmentPattern()
    private let assignments Regex = Regex(assignmentPattern,
        RegexOptions.IgnoreCase | RegexOptions.CultureInvariant | RegexOptions.NonBacktracking)
    // Keep already-processed assignments intact in the authority pass.
    private let urls Regex = Regex(
        assignmentPattern + "|(?<scheme>[A-Za-z][A-Za-z0-9+.-]*://)(?<authority>[^/\\s?#\"<>\\\\]*)",
        RegexOptions.IgnoreCase | RegexOptions.CultureInvariant | RegexOptions.NonBacktracking)
    private let urlTail Regex = Regex("\\A[/#?][^\\s\"<>\\\\]*", RegexOptions.CultureInvariant | RegexOptions.NonBacktracking)
    // Neither '=' nor apostrophes end userinfo. Treat an ambiguous bare
    // token as a whole; preserving an assignment prefix could leak a username.
    private let bare Regex = Regex("[^/\\s?#\"<>\\\\]*@[^/\\s?#\"<>\\\\]*",
        RegexOptions.CultureInvariant | RegexOptions.NonBacktracking)
    private let port Regex = Regex(":[0-9]+[),;.!'\\]}]*\\z", RegexOptions.CultureInvariant | RegexOptions.NonBacktracking)

    internal func Mask(text string, budget MatchBudget? = nil) string {
        if !text.Contains('@') { return text }
        return MaskAuthorities(MaskAssignments(text, budget), budget)
    }

    private func BuildAssignmentPattern() string {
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
        let keys = List[string]()
        for name in names { keys.Add(Regex.Escape(name)) }
        return "\\b(?:" + string.Join("|", keys) + ")\\s*[=:]\\s*[\"']?(?<value>[^\\s\"'&;,]*)"
    }

    private func MaskAssignments(text string, budget MatchBudget?) string {
        return assignments.Replace(text, match -> {
            let value = match.Groups["value"]
            let lastAt = value.Value.LastIndexOf('@')
            if lastAt < 0 { return match.Value }
            let separator = value.Value.IndexOf("://", StringComparison.Ordinal)
            let schemeLength = if separator > 0 && separator < lastAt &&
                Uri.CheckSchemeName(value.Value.Substring(0, separator)) { separator + 3 } else { 0 }
            budget?.Count()
            return match.Value.Substring(0, value.Index - match.Index + schemeLength) +
                RedactionFilter.Marker + value.Value.Substring(lastAt)
        })
    }

    private func MaskAuthorities(text string, budget MatchBudget?) string {
        let output = StringBuilder(text.Length)
        var start = 0
        var followsAuthority = false
        for match in urls.Matches(text) {
            let _ = output.Append(MaskGap(text.Substring(start, match.Index - start), budget, followsAuthority))
            followsAuthority = match.Groups["scheme"].Success
            let authority = match.Groups["authority"].Value
            let at = authority.LastIndexOf('@')
            if at < 0 {
                let _ = output.Append(match.Value)
            } else {
                budget?.Count()
                let _ = output.Append(match.Groups["scheme"].Value).Append(RedactionFilter.Marker)
                    .Append(authority.Substring(at))
            }
            start = match.Index + match.Length
        }
        let _ = output.Append(MaskGap(text.Substring(start), budget, followsAuthority))
        return output.ToString()
    }

    private func MaskGap(text string, budget MatchBudget?, followsAuthority bool) string {
        if !followsAuthority { return MaskBare(text, budget) }
        let tail = urlTail.Match(text)
        if !tail.Success { return MaskBare(text, budget) }
        return tail.Value + MaskBare(text.Substring(tail.Length), budget)
    }

    private func MaskBare(text string, budget MatchBudget?) string {
        return bare.Replace(text, match -> {
            let authority = match.Value
            let at = authority.LastIndexOf('@')
            let host = authority.Substring(at)
            // In prose, an unqualified user@host can be an email address.
            let colon = authority.IndexOf(':')
            if (colon < 0 || colon >= at) && !port.IsMatch(host) { return authority }
            budget?.Count()
            return "http://" + RedactionFilter.Marker + host
        })
    }
}
