package Galaxy.Runtime.Replay

import System
import System.Collections.Generic
import System.IO
import System.Linq
import System.Security.Cryptography
import System.Text
import System.Text.Encodings.Web
import System.Text.Json
import System.Text.Json.Nodes
import System.Text.RegularExpressions

internal shared class ReplayJson {
    internal func Clone(node JsonNode?) JsonNode? -> node?.DeepClone()

    internal func CanonicalizeSorted(node JsonNode?) JsonNode? {
        if node == nil {
            return nil
        }
        if node is JsonObject obj {
            let sorted = JsonObject()
            let keys = List[string]()
            for pair in obj {
                keys.Add(pair.Key)
            }
            keys.Sort(StringComparer.Ordinal)
            for key in keys {
                sorted[key] = CanonicalizeSorted(obj[key])
            }
            return sorted
        }
        if node is JsonArray arr {
            let copy = JsonArray()
            for item in arr {
                copy.Add(CanonicalizeSorted(item))
            }
            return copy
        }
        return node.DeepClone()
    }

    internal func WriteCompact(node JsonNode?) string {
        if node == nil {
            return "null"
        }
        using let buffer = MemoryStream()
        var options = JsonWriterOptions()
        options.Indented = false
        options.Encoder = JavaScriptEncoder.UnsafeRelaxedJsonEscaping
        using let writer = Utf8JsonWriter(buffer, options)
        node.WriteTo(writer)
        writer.Flush()
        return Encoding.UTF8.GetString(buffer.ToArray())
    }

    internal func WriteSortedCompact(node JsonNode?) string -> WriteCompact(CanonicalizeSorted(node))

    internal func TryParseJsonContainer(text string, out node JsonNode?) bool {
        let trimmed = text.Trim()
        if trimmed.Length < 2 || (trimmed[0] != '{' && trimmed[0] != '[') {
            node = nil
            return false
        }
        return TryParseJson(trimmed, out node)
    }

    internal func TryParseJson(text string, out node JsonNode?) bool {
        try {
            node = JsonNode.Parse(text)
            return node != nil
        } catch (JsonException) {
            node = nil
            return false
        }
    }

    internal func TryGetString(node JsonNode?, out value string) bool {
        if node is JsonValue val && val.TryGetValue[string](out let str) && str != nil {
            value = str
            return true
        }
        value = ""
        return false
    }

    internal func GetStringOrEmpty(obj JsonObject, key string) string {
        if obj.TryGetPropertyValue(key, out let prop) && TryGetString(prop, out let value) {
            return value
        }
        return ""
    }

    internal func FlattenResponseFormat(node JsonNode) JsonNode {
        if node is JsonObject obj {
            let flattened = JsonObject()
            var inner JsonObject? = nil
            for pair in obj {
                if (pair.Key == "json_schema" || pair.Key == "jsonSchema") && pair.Value is JsonObject schemaObj {
                    inner = schemaObj
                } else {
                    flattened[pair.Key] = Clone(pair.Value)
                }
            }
            if let wrapped = inner {
                for pair in wrapped {
                    if !flattened.ContainsKey(pair.Key) {
                        flattened[pair.Key] = Clone(pair.Value)
                    }
                }
            }
            return CanonicalizeSorted(flattened)!!
        }
        return CanonicalizeSorted(node)!!
    }

    internal func Sha256Digest(node JsonNode?) string {
        let canonical = WriteSortedCompact(node)
        let hash = SHA256.HashData(Encoding.UTF8.GetBytes(canonical))
        return "sha256:" + Convert.ToHexStringLower(hash)
    }

    internal func NormalizeWorkingDirectoryPrefix(workingDirectory string) string {
        if string.IsNullOrWhiteSpace(workingDirectory) {
            return ""
        }
        var normalized = workingDirectory.Trim().Replace('\\', '/')
        while normalized.Length > 1 && normalized.EndsWith('/') && !(normalized.Length == 3 && normalized[1] == ':') {
            normalized = normalized.Substring(0, normalized.Length - 1)
        }
        return normalized
    }

    internal func NormalizePathValue(path string, workingDirectory string) string {
        if string.IsNullOrEmpty(path) {
            return path
        }
        var normalized = path.Replace('\\', '/')
        let workdir = NormalizeWorkingDirectoryPrefix(workingDirectory)
        if workdir.Length > 0 && normalized.StartsWith(workdir, StringComparison.OrdinalIgnoreCase) {
            if normalized.Length == workdir.Length {
                return ReplayPlaceholders.Workdir
            }
            if normalized[workdir.Length] == '/' {
                return ReplayPlaceholders.Workdir + normalized.Substring(workdir.Length)
            }
        }
        return normalized
    }

    internal func BuildDirectoryPattern(directory string) Regex? {
        let canonical = NormalizeWorkingDirectoryPrefix(directory)
        if canonical.Length == 0 || canonical == "/" {
            return nil
        }
        let segments = canonical.Split('/')
        let builder = StringBuilder()
        if canonical.StartsWith('/') {
            let _ = builder.Append("(?<![A-Za-z0-9_./\\\\-])")
        } else {
            let _ = builder.Append("(?<![A-Za-z0-9_\\\\/:])")
        }
        let _ = builder.Append("(?<dir>")
        for i in 0 ... segments.Length {
            if i > 0 {
                let _ = builder.Append("(?:\\\\\\\\|[\\\\/])")
            }
            if segments[i].Length > 0 {
                let _ = builder.Append(Regex.Escape(segments[i]))
            }
        }
        let _ = builder.Append(")(?<tail>(?:(?:\\\\\\\\|[\\\\/])[^\\s\"'`<>()\\[\\]{},;!?]*)*)(?=$|[\\s\"'`<>()\\[\\]{},;!?]|\\.(?:$|\\s))")
        return Regex(builder.ToString(), RegexOptions.IgnoreCase | RegexOptions.CultureInvariant)
    }

    internal func ReplaceDirectoryInText(text string, pattern Regex?, placeholder string) string {
        if pattern == nil || string.IsNullOrEmpty(text) {
            return text
        }
        return pattern.Replace(text, m -> {
            let tail = m.Groups["tail"].Value
            if tail.Length == 0 {
                return placeholder
            }
            let normalizedTail = tail.Replace("\\\\", "/").Replace('\\', '/')
            return placeholder + normalizedTail
        })
    }

    internal func TransformStringsInJson(node JsonNode?, transform Func[string, string]) bool {
        if node == nil {
            return false
        }
        var changed = false
        if node is JsonObject obj {
            let keys = List[string]()
            for pair in obj {
                keys.Add(pair.Key)
            }
            for key in keys {
                let current = obj[key]
                if TryGetString(current, out let str) {
                    let updated = transform(str)
                    if updated != str {
                        obj[key] = JsonValue.Create(updated)
                        changed = true
                    }
                } else if TransformStringsInJson(current, transform) {
                    changed = true
                }
            }
            return changed
        }
        if node is JsonArray arr {
            for i in 0 ... arr.Count {
                let current = arr[i]
                if TryGetString(current, out let str) {
                    let updated = transform(str)
                    if updated != str {
                        arr[i] = JsonValue.Create(updated)
                        changed = true
                    }
                } else if TransformStringsInJson(current, transform) {
                    changed = true
                }
            }
            return changed
        }
        return false
    }
}
