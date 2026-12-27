package Galaxy.Runtime.Core.Prompts

import Galaxy.Base.Strings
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
            StringSlot("preview", output.Substring(0, Math.Min(length, output.Length)))
        })
    }

    private func FormatSize(bytes int64) string {
        if bytes < 1024L { return bytes.ToString(CultureInfo.InvariantCulture) + " bytes" }
        if bytes < 1048576L { return (float64(bytes) / 1024.0).ToString("F1", CultureInfo.InvariantCulture) + " KB" }
        return (float64(bytes) / 1048576.0).ToString("F1", CultureInfo.InvariantCulture) + " MB"
    }
}
