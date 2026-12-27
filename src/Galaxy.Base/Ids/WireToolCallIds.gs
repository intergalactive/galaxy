package Galaxy.Base.Ids

import System.Globalization
import System.Text

internal enum ToolCallIdStyle { Standard, FunctionIndexed, NameIndexed }

internal shared class WireToolCallIds {
    internal func Indexed(name string, style ToolCallIdStyle, ordinal int32) string {
        let prefix = if style == ToolCallIdStyle.FunctionIndexed { "functions." } else { "" }
        let suffix = ":" + ordinal.ToString(CultureInfo.InvariantCulture)
        let safe = StringBuilder()
        for c in name {
            if safe.Length == 40 - prefix.Length - suffix.Length { break }
            let _ = safe.Append(if IsSafeChar(c) { c } else { '_' })
        }
        return prefix + (if safe.Length == 0 { "tool" } else { safe.ToString() }) + suffix
    }

    internal func IsSafeChar(c char) bool ->
        (c >= 'a' && c <= 'z') || (c >= 'A' && c <= 'Z') || (c >= '0' && c <= '9') || c == '_' || c == '-'
}
