package Galaxy.Runtime.Core.Prompts

import System
import System.Text
import System.Xml

internal shared class PromptXml {
    internal func Text(value string) string -> value.Replace("&", "&amp;").Replace("<", "&lt;").Replace(">", "&gt;")

    internal func Attribute(value string) string -> Text(value).Replace("\"", "&quot;").Replace("'", "&apos;")

    internal func IsValidText(value string) bool {
        var i = 0
        while i < value.Length {
            let c = value[i]
            if XmlConvert.IsXmlChar(c) { i += 1 }
            else if HasSurrogatePair(value, i) { i += 2 }
            else { return false }
        }
        return true
    }

    internal func AttachmentField(value string, squareBrackets bool = false) string {
        let result = StringBuilder(value.Length)
        var i = 0
        while i < value.Length {
            let c = value[i]
            if HasSurrogatePair(value, i) {
                let _ = result.Append(c).Append(value[i + 1])
                i += 2
                continue
            }
            let escaped = switch c {
                case '&': "&amp;"
                case '<': "&lt;"
                case '>': "&gt;"
                case '\r': "&#13;"
                case '\n': "&#10;"
                case '\t': "&#9;"
                case '\u0085': "&#133;"
                case '\u2028': "&#8232;"
                case '\u2029': "&#8233;"
                case '(' when !squareBrackets: "&#40;"
                case ')' when !squareBrackets: "&#41;"
                case '[' when squareBrackets: "&#91;"
                case ']' when squareBrackets: "&#93;"
                case _ when !XmlConvert.IsXmlChar(c): "\uFFFD"
                default: nil
            }
            if escaped == nil { let _ = result.Append(c) }
            else { let _ = result.Append(escaped) }
            i += 1
        }
        return result.ToString()
    }

    private func HasSurrogatePair(value string, i int32) bool ->
        char.IsHighSurrogate(value[i]) && i + 1 < value.Length && char.IsLowSurrogate(value[i + 1])
}
