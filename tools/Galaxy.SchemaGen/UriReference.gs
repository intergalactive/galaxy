package Galaxy.Tools.SchemaGen

import System
import System.Net
import System.Net.Sockets
import System.Text.RegularExpressions

// RFC 3986 §§2–4. Check the authored components before any URI normalization.
internal shared class UriReference {
    private const Atom string = "(?:[A-Za-z0-9._~!$$&'()*+,;=-]|%[A-Fa-f0-9]{2})"
    private const QueryOrFragment string = "(?:" + Atom + "|[:@/?])*"
    private let Reference Regex = Regex(
        "\\A(?:(?<scheme>[A-Za-z][A-Za-z0-9+.-]*):)?(?://(?<authority>[^/?#]*))?" +
        "(?<path>(?:" + Atom + "|[:@/])*)(?:\\?" + QueryOrFragment + ")?(?:#" + QueryOrFragment + ")?\\z",
        RegexOptions.NonBacktracking
    )
    private let Authority Regex = Regex(
        "\\A(?:(?:" + Atom + "|:)*@)?(?<host>" + Atom + "*|" +
        "\\[(?:(?<ipv6>[0-9A-Fa-f:.]+)|[vV][0-9A-Fa-f]+\\.[A-Za-z0-9._~!$$&'()*+,;=:-]+)\\])(?::[0-9]*)?\\z",
        RegexOptions.NonBacktracking
    )

    internal func IsValid(text string) bool -> Check(text, false)

    internal func IsUri(text string) bool -> Check(text, true)

    private func Check(text string, requireScheme bool) bool {
        let parts = Reference.Match(text)
        if !parts.Success {
            return false
        }
        let scheme = parts.Groups["scheme"].Value
        if requireScheme && scheme.Length == 0 {
            return false
        }
        let authority = parts.Groups["authority"]
        if !authority.Success {
            // A relative path's first segment cannot contain a colon.
            let path = parts.Groups["path"].Value
            let colon = path.IndexOf(':')
            let slash = path.IndexOf('/')
            return scheme.Length > 0 || colon < 0 || (slash >= 0 && slash < colon)
        }
        let fields = Authority.Match(authority.Value)
        if !fields.Success {
            return false
        }
        if fields.Groups["host"].Length == 0 && (scheme.Equals("http", StringComparison.OrdinalIgnoreCase) ||
            scheme.Equals("https", StringComparison.OrdinalIgnoreCase)) {
            return false
        }
        let ipv6 = fields.Groups["ipv6"]
        return !ipv6.Success || (IPAddress.TryParse(ipv6.Value, out let address) &&
            address.AddressFamily == AddressFamily.InterNetworkV6)
    }
}
