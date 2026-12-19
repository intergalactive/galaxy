package Galaxy.Base.Redaction

import System.Text
import System.Text.RegularExpressions

internal shared class ProxyLogRedaction {
    private let urls Regex = Regex(
        "(?<scheme>[A-Za-z][A-Za-z0-9+.-]*://)(?<authority>[^/\\s?#\"<>\\\\]*)",
        RegexOptions.CultureInvariant | RegexOptions.NonBacktracking)
    private let urlTail Regex = Regex("\\A[/#?][^\\s\"<>\\\\]*", RegexOptions.CultureInvariant | RegexOptions.NonBacktracking)
    // Neither '=' nor apostrophes end userinfo. Treat an ambiguous bare
    // token as a whole; preserving an assignment prefix could leak a username.
    private let bare Regex = Regex("[^/\\s?#\"<>\\\\]*@[^/\\s?#\"<>\\\\]*",
        RegexOptions.CultureInvariant | RegexOptions.NonBacktracking)
    private let port Regex = Regex(":[0-9]+[),;.!'\\]}]*\\z", RegexOptions.CultureInvariant | RegexOptions.NonBacktracking)

    internal func Mask(text string, budget MatchBudget? = nil) string {
        if !text.Contains('@') { return text }
        if !text.Contains("://") { return MaskBare(text, budget) }
        let output = StringBuilder(text.Length)
        var start = 0
        for match in urls.Matches(text) {
            let _ = output.Append(MaskGap(text.Substring(start, match.Index - start), budget, start != 0))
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
        let _ = output.Append(MaskGap(text.Substring(start), budget, start != 0))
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
