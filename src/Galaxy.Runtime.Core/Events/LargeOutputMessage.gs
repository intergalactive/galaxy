package Galaxy.Runtime.Core.Events

import Galaxy.Base.Strings
import Galaxy.Runtime.Core
import System
import System.Globalization

internal shared class LargeOutputMessage {
    internal func Build(output string, sizeBytes int64, path string, grepToolName string,
                        contextProfile string, kind string = "Output") string {
        let length = if contextProfile == "lean" { 200 } else { 500 }
        return InterfaceStrings.Format(StringKeys.S18_027, []StringSlot{
            StringSlot("Kind", kind), StringSlot("size", FormatSize(sizeBytes)), StringSlot("path", path),
            StringSlot("grep tool name", grepToolName), StringSlot("kind", kind.ToLowerInvariant()),
            StringSlot("n", length.ToString(CultureInfo.InvariantCulture)),
            StringSlot("preview", SessionLogDisplay.Head(output, length))
        })
    }

    // The shared size format of 08 §7.7.1: 1024-based, one decimal, rounded half away from zero.
    internal func FormatSize(bytes int64) string {
        if bytes < 1024L { return bytes.ToString(CultureInfo.InvariantCulture) + " bytes" }
        if bytes < 1048576L { return OneDecimal(float64(bytes) / 1024.0) + " KB" }
        return OneDecimal(float64(bytes) / 1048576.0) + " MB"
    }

    private func OneDecimal(value float64) string ->
        Math.Round(value, 1, MidpointRounding.AwayFromZero).ToString("F1", CultureInfo.InvariantCulture)
}
