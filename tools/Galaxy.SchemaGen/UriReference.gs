package Galaxy.Tools.SchemaGen

import System
import System.Net
import System.Net.Sockets
import System.Text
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
    private let StrictUtf8 UTF8Encoding = UTF8Encoding(false, true)

    internal func IsValid(text string) bool -> Check(text, false)

    internal func IsUri(text string) bool -> Check(text, true)

    internal func DecodeFragment(fragment string) string? {
        var index = fragment.IndexOf('%')
        if index < 0 { return fragment }
        let decoded = StringBuilder(fragment.Length).Append(fragment, 0, index)
        let bytes = [(fragment.Length - index) / 3]uint8
        try {
            while index < fragment.Length {
                var count = 0
                while index < fragment.Length && fragment[index] == '%' {
                    if index > fragment.Length - 3 ||
                       !Uri.IsHexDigit(fragment[index + 1]) || !Uri.IsHexDigit(fragment[index + 2]) {
                        return nil
                    }
                    bytes[count] = uint8(Uri.FromHex(fragment[index + 1]) * 16 + Uri.FromHex(fragment[index + 2]))
                    count++
                    index += 3
                }
                let _ = decoded.Append(StrictUtf8.GetString(bytes, 0, count))
                let start = index
                while index < fragment.Length && fragment[index] != '%' { index++ }
                let _ = decoded.Append(fragment, start, index - start)
            }
        } catch (DecoderFallbackException) {
            return nil
        }
        return decoded.ToString()
    }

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
