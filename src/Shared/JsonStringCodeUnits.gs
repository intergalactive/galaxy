package Galaxy.Shared

import System
import System.Text
import System.Text.Json

internal shared class JsonStringCodeUnits {
    internal func Read(value JsonElement) string? {
        try { return value.GetString() }
        catch (InvalidOperationException) {
            // Decode escaped UTF-16 code units without replacing lone surrogates.
            return Decode(value.GetRawText())
        }
    }

    private func Decode(raw string) string {
        let decoded = StringBuilder(raw.Length - 2)
        var index = 1
        while index < raw.Length - 1 {
            let current = raw[index]
            index += 1
            if current != '\\' {
                let _ = decoded.Append(current)
                continue
            }
            let escaped = raw[index]
            index += 1
            if escaped == 'u' {
                let _ = decoded.Append(char(Convert.ToInt32(raw.Substring(index, 4), 16)))
                index += 4
            } else {
                let unit = switch escaped {
                    case 'b': char(8)
                    case 'f': char(12)
                    case 'n': char(10)
                    case 'r': char(13)
                    case 't': char(9)
                    default: escaped
                }
                let _ = decoded.Append(unit)
            }
        }
        return decoded.ToString()
    }
}
