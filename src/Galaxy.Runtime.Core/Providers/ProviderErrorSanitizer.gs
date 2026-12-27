package Galaxy.Runtime.Core.Providers

import Galaxy.Base.Redaction
import System
import System.Collections.Generic
import System.Text.RegularExpressions

internal sealed class ProviderErrorSanitizer {
    shared {
        private let urls Regex = Regex("(?:(?:[a-z][a-z0-9+.-]*(?::|%(?:25)*3a))?(?<slashes>(?:/|%(?:25)*2f){2})|(?:\\.{1,2})?/)[^\\s<>\"]+",
            RegexOptions.IgnoreCase | RegexOptions.CultureInvariant | RegexOptions.NonBacktracking)
        private let nextUrl Regex = Regex("[a-z][a-z0-9+.-]*(?::|%(?:25)*3a)(?:/|%(?:25)*2f){2}",
            RegexOptions.IgnoreCase | RegexOptions.CultureInvariant | RegexOptions.NonBacktracking)
        private let urlSyntax Regex = Regex("(?<query>[?#]|%(?:25)*(?:3f|23))|(?<at>@|%(?:25)*40)|(?<path>/|%(?:25)*2f)",
            RegexOptions.IgnoreCase | RegexOptions.CultureInvariant | RegexOptions.NonBacktracking)
    }

    private let values HashSet[string] = HashSet[string](StringComparer.Ordinal)
    private var local RedactionFilter? = nil

    internal func Observe(target Uri) {
        let userInfo = target.UserInfo
        let colon = userInfo.IndexOf(':')
        Remember(if colon < 0 { userInfo } else { userInfo.Substring(0, colon) })
        if colon >= 0 { Remember(userInfo.Substring(colon + 1)) }
        if target.Query.Length != 0 {
            for field in target.Query.Substring(1).Split('&') {
                Remember(field.Substring(field.IndexOf('=') + 1), formEncoded: true)
            }
        }
    }

    internal func Redact(text string, sharedFilter RedactionFilter) string {
        if values.Count != 0 && local == nil {
            let filter = RedactionFilter(TimeProvider.System)
            for value in values { let _ = filter.Register(value) }
            local = filter
        }
        let omit = List[RegisteredMatch]()
        for url Match in urls.Matches(text) {
            let tokenText = url.Value
            let slashes = url.Groups["slashes"]
            let authority = if slashes.Success { slashes.Index + slashes.Length - url.Index } else { 0 }
            var userInfoEnd = authority
            let syntax = urlSyntax.Matches(tokenText, authority)
            if slashes.Success {
                for token Match in syntax {
                    let outer = token.Length <= slashes.Length / 2
                    if outer && (token.Groups["query"].Success || token.Groups["path"].Success) { break }
                    if token.Groups["at"].Success { userInfoEnd = token.Index + token.Length }
                }
            }
            // With no separating whitespace, a second scheme is ambiguous;
            // drop the rest of the token instead of treating it as a path.
            let next = nextUrl.Match(tokenText, userInfoEnd)
            var query = if next.Success { next.Index } else { url.Length }
            for token Match in syntax {
                if token.Index < userInfoEnd { continue }
                if token.Index >= query { break }
                if token.Groups["query"].Success {
                    query = token.Index
                    break
                }
            }
            if userInfoEnd > authority { omit.Add(RegisteredMatch(url.Index + authority, url.Index + userInfoEnd)) }
            if query < url.Length { omit.Add(RegisteredMatch(url.Index + query, url.Index + url.Length)) }
        }
        try {
            return RedactionPass().Run(sharedFilter.Snapshot(), text, text.Length, MatchBudget(), proxyText: text,
                additional: local?.Snapshot(), omit: omit)
        } catch (RedactionLimitException) { return RedactionFilter.Marker }
    }

    private func Remember(value string, formEncoded bool = false) {
        Add(value)
        let decoded = Uri.UnescapeDataString(if formEncoded { value.Replace('+', ' ') } else { value })
        Add(Uri.UnescapeDataString(value))
        Add(decoded)
        if formEncoded && decoded.Contains(' ') {
            let escaped = Uri.EscapeDataString(decoded)
            Add(escaped)
            Add(escaped.Replace("%20", "+", StringComparison.Ordinal))
        }
    }

    private func Add(value string) {
        if !string.IsNullOrWhiteSpace(value) { let _ = values.Add(value) }
    }
}
