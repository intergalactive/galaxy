package Galaxy.Runtime.Core.Providers

import Galaxy.Base.Redaction
import System
import System.Collections.Generic

internal sealed class ProviderErrorSanitizer {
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

    internal func Redact(text string) string {
        if values.Count == 0 { return text }
        if local == nil {
            let filter = RedactionFilter(TimeProvider.System)
            for value in values { let _ = filter.Register(value) }
            local = filter
        }
        return local!!.RedactRegistered(text)
    }

    private func Remember(value string, formEncoded bool = false) {
        Add(value)
        Add(Uri.UnescapeDataString(value))
        if formEncoded && value.Contains('+') { Add(Uri.UnescapeDataString(value.Replace('+', ' '))) }
    }

    private func Add(value string) {
        if !string.IsNullOrWhiteSpace(value) { let _ = values.Add(value) }
    }
}
