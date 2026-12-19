package Galaxy.Base.Redaction

import System.Text.RegularExpressions

internal shared class ProxyLogRedaction {
    // Stop at the end of the authority, not at apostrophes (valid userinfo).
    // A bare user:password authority is normalized like the proxy knobs.
    private let credentials Regex = Regex(
        "(?:(?<scheme>[A-Za-z][A-Za-z0-9+.-]*://)[^/\\s?#\"<>\\\\]*|" +
        "(?<boundary>\\A|[\\s=(:,\\[\\{\"'])[^=:/\\s?#\"<>\\\\]*:[^/\\s?#\"<>\\\\]*)@",
        RegexOptions.CultureInvariant | RegexOptions.NonBacktracking)

    internal func Mask(text string, budget MatchBudget? = nil) string {
        if !text.Contains('@') { return text }
        return credentials.Replace(text, match -> {
            budget?.Count()
            let scheme = match.Groups["scheme"]
            return (if scheme.Success { scheme.Value } else { match.Groups["boundary"].Value + "http://" }) +
                RedactionFilter.Marker + "@"
        })
    }
}
