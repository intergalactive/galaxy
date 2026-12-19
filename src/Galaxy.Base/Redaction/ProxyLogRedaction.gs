package Galaxy.Base.Redaction

import System.Text.RegularExpressions

internal shared class ProxyLogRedaction {
    // User info ends at the last @ in the authority; redact it without
    // unescaping or reparsing the URL (either could change the logged text).
    private let credentials Regex = Regex(
        "://[^/\\s?#\"'<>\\\\]*@", RegexOptions.CultureInvariant | RegexOptions.NonBacktracking)

    internal func Mask(text string, budget MatchBudget? = nil) string {
        if !text.Contains("://") || !text.Contains('@') { return text }
        return credentials.Replace(text, match -> {
            budget?.Count()
            return "://" + RedactionFilter.Marker + "@"
        })
    }
}
