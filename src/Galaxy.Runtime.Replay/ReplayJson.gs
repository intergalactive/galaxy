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
    private let jsonLineStart Regex = Regex("(?m)^[ \\t]*[\\[{]", RegexOptions.CultureInvariant)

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
        WriteNode(writer, node)
        writer.Flush()
        return Encoding.UTF8.GetString(buffer.ToArray())
    }

    internal func WriteSortedCompact(node JsonNode?) string -> WriteCompact(CanonicalizeSorted(node))

    private func WriteNode(writer Utf8JsonWriter, node JsonNode?) {
        if node is JsonObject obj {
            writer.WriteStartObject()
            for pair in obj {
                writer.WritePropertyName(pair.Key)
                WriteNode(writer, pair.Value)
            }
            writer.WriteEndObject()
        } else if node is JsonArray arr {
            writer.WriteStartArray()
            for item in arr {
                WriteNode(writer, item)
            }
            writer.WriteEndArray()
        } else if node is JsonValue value && value.TryGetValue[JsonElement](out let element) &&
                  element.ValueKind == JsonValueKind.String && !TryGetString(value, out _) {
            // JsonElement.WriteTo would try to decode this already-validated token.
            writer.WriteRawValue(element.GetRawText(), skipInputValidation: true)
        } else if node == nil {
            writer.WriteNullValue()
        } else {
            node.WriteTo(writer)
        }
    }

    internal func IsJsonContainer(text string) bool {
        let trimmed = text.TrimStart()
        if trimmed.Length == 0 || (trimmed[0] != '{' && trimmed[0] != '[') {
            return false
        }
        try {
            using let _ = JsonDocument.Parse(text)
            return true
        } catch (JsonException) {
            return false
        }
    }

    // User parts are joined with newlines. Recover whole JSON blocks from that flattened form on replay.
    internal func SplitStandaloneJsonBlocks(text string) List[string]? {
        if !text.Contains('\n') || !jsonLineStart.IsMatch(text) {
            return nil
        }
        let bytes = Encoding.UTF8.GetBytes(text)
        var charCursor = 0
        var byteCursor = 0
        var next = 0
        var parts List[string]? = nil
        for opening in jsonLineStart.Matches(text) {
            if opening.Index < next {
                continue
            }
            byteCursor += Encoding.UTF8.GetByteCount(text.AsSpan(charCursor, opening.Index - charCursor))
            charCursor = opening.Index
            var reader = Utf8JsonReader(bytes.AsSpan(byteCursor))
            var length = 0
            try {
                if reader.Read() {
                    reader.Skip()
                    length = Convert.ToInt32(reader.BytesConsumed)
                }
            } catch (JsonException) {
                continue
            }
            if length == 0 {
                continue
            }
            var end = opening.Index + Encoding.UTF8.GetCharCount(bytes, byteCursor, length)
            while end < text.Length && (text[end] == ' ' || text[end] == '\t' || text[end] == '\r') {
                end += 1
            }
            if end < text.Length && text[end] != '\n' {
                continue
            }
            if parts == nil {
                parts = List[string]()
            }
            if opening.Index > next {
                parts.Add(text.Substring(next, opening.Index - next - 1))
            }
            parts.Add(text.Substring(opening.Index, end - opening.Index))
            next = end + 1
        }
        if parts != nil && next <= text.Length {
            parts.Add(text.Substring(next))
        }
        return parts
    }

    internal func TransformStringValues(text string, transform Func[string, string],
                                        plainTextTransform Func[string, string]? = nil,
                                        discoverJson Action[JsonNode?]? = nil) string {
        // Validate before invoking transforms, which may register aliases as a side effect.
        if !IsJsonContainer(text) {
            return if plainTextTransform == nil { transform(text) } else { plainTextTransform(text) }
        }
        if discoverJson != nil && TryParseJsonContainer(text, out let parsed) {
            discoverJson(parsed)
        }
        let bytes = Encoding.UTF8.GetBytes(text)
        var reader = Utf8JsonReader(bytes.AsSpan())
        using let output = MemoryStream()
        var cursor = 0
        while reader.Read() {
            if reader.TokenType != JsonTokenType.String {
                continue
            }
            var value string
            try {
                value = reader.GetString() ?? ""
            } catch (InvalidOperationException) {
                // Keep the original token in the untouched byte span.
                continue
            }
            let updated = transform(value)
            if updated != value {
                let start = Convert.ToInt32(reader.TokenStartIndex)
                output.Write(bytes, cursor, start - cursor)
                let encoded = Encoding.UTF8.GetBytes(WriteCompact(JsonValue.Create(updated)))
                output.Write(encoded, 0, encoded.Length)
                cursor = Convert.ToInt32(reader.BytesConsumed)
            }
        }
        if cursor == 0 {
            return text
        }
        output.Write(bytes, cursor, bytes.Length - cursor)
        return Encoding.UTF8.GetString(output.ToArray())
    }

    internal func TransformNodeStringValues(node JsonNode?, transform Func[string, string]) JsonNode? {
        if node is JsonObject obj {
            for key in obj.Select(pair -> pair.Key).ToArray() {
                let prior = obj[key]
                let updated = TransformNodeStringValues(prior, transform)
                if !object.ReferenceEquals(updated, prior) {
                    obj[key] = updated
                }
            }
        } else if node is JsonArray arr {
            for idx in 0 ... arr.Count {
                let prior = arr[idx]
                let updated = TransformNodeStringValues(prior, transform)
                if !object.ReferenceEquals(updated, prior) {
                    arr[idx] = updated
                }
            }
        } else if TryGetString(node, out let text) {
            let updated = transform(text)
            if updated != text {
                return JsonValue.Create(updated)
            }
        }
        return node
    }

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
            // JsonDocument tolerates duplicate keys without deferred ArgumentException on lookup.
            using let doc = JsonDocument.Parse(text)
            node = ElementToNode(doc.RootElement)
            return true
        } catch (JsonException) {
            node = nil
            return false
        }
    }

    internal func ElementToNode(element JsonElement) JsonNode? {
        return switch element.ValueKind {
            case JsonValueKind.Object: ConvertObject(element)
            case JsonValueKind.Array: ConvertArray(element)
            case JsonValueKind.String: ConvertString(element)
            case JsonValueKind.True: JsonValue.Create(true)
            case JsonValueKind.False: JsonValue.Create(false)
            case JsonValueKind.Null: nil
            case JsonValueKind.Number: JsonNode.Parse(element.GetRawText())
            default: nil
        }
    }

    private func ConvertString(element JsonElement) JsonNode? {
        try {
            return JsonValue.Create(element.GetString())
        } catch (InvalidOperationException) {
            return JsonNode.Parse(element.GetRawText())
        }
    }

    private func ConvertObject(element JsonElement) JsonObject {
        let obj = JsonObject()
        for prop in element.EnumerateObject() {
            obj[prop.Name] = ElementToNode(prop.Value)
        }
        return obj
    }

    private func ConvertArray(element JsonElement) JsonArray {
        let arr = JsonArray()
        for item in element.EnumerateArray() {
            arr.Add(ElementToNode(item))
        }
        return arr
    }

    internal func TryGetString(node JsonNode?, out value string) bool {
        if node is JsonValue val {
            try {
                if val.TryGetValue[string](out let str) && str != nil {
                    value = str
                    return true
                }
            } catch (InvalidOperationException) {
                // A syntactically valid string token may not decode to Unicode.
            }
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

    internal func NormalizeWorkingDirectoryPrefix(workingDirectory string, windowsPathFlavor bool) string {
        if string.IsNullOrWhiteSpace(workingDirectory) {
            return ""
        }
        var normalized = workingDirectory.Trim()
        if IsWindowsDirectory(normalized, windowsPathFlavor) {
            normalized = normalized.Replace('\\', '/')
        }
        if normalized.Length == 2 && char.IsAsciiLetter(normalized[0]) && normalized[1] == ':' {
            return normalized + "/"
        }
        while normalized.Length > 1 && normalized.EndsWith('/') && !(normalized.Length == 3 && char.IsAsciiLetter(normalized[0]) && normalized[1] == ':') {
            normalized = normalized.Substring(0, normalized.Length - 1)
        }
        return normalized
    }

    internal func IsRootDirectory(canonicalWorkdir string) bool {
        if canonicalWorkdir == "/" {
            return true
        }
        return canonicalWorkdir.Length == 3 && IsWindowsDrivePath(canonicalWorkdir)
    }

    private func IsWindowsDrivePath(path string) bool ->
        path.Length >= 3 && char.IsAsciiLetter(path[0]) && path[1] == ':' && path[2] == '/'

    internal func IsWindowsDirectory(path string, windowsPathFlavor bool) bool {
        let spelling = path.TrimStart()
        let canonical = spelling.Replace('\\', '/')
        return IsWindowsDrivePath(canonical) || IsUncPath(spelling, canonical, windowsPathFlavor)
    }

    private func IsUncPath(rawPath string, canonical string, windowsPathFlavor bool) bool {
        let spelling = rawPath.TrimStart()
        if canonical.Length < 5 || (!spelling.StartsWith("\\\\", StringComparison.Ordinal) &&
           !(windowsPathFlavor && spelling.StartsWith("//", StringComparison.Ordinal))) {
            return false
        }
        let hostEnd = canonical.IndexOf('/', 2)
        return hostEnd > 2 && hostEnd + 1 < canonical.Length && canonical[hostEnd + 1] != '/'
    }

    internal func NormalizePathValue(path string, workingDirectory string, windowsPathFlavor bool) string {
        if string.IsNullOrEmpty(path) {
            return path
        }
        let workdir = NormalizeWorkingDirectoryPrefix(workingDirectory, windowsPathFlavor)
        let windows = IsWindowsDirectory(workingDirectory, windowsPathFlavor) || IsWindowsDrivePath(workdir)
        let unixAbsolute = !windows && path.StartsWith('/')
        let unixCanonical = !windows && path.StartsWith(ReplayPlaceholders.Workdir + "/", StringComparison.Ordinal)
        let normalized = if unixAbsolute || unixCanonical { path } else { path.Replace('\\', '/') }
        if workdir.Length == 0 {
            return normalized
        }
        if workdir == "/" {
            if normalized == "/" {
                return ReplayPlaceholders.Workdir
            }
            if normalized.StartsWith('/') {
                return ReplayPlaceholders.Workdir + normalized
            }
            return normalized
        }
        if IsRootDirectory(workdir) {
            let driveOnly = workdir.Substring(0, 2)
            if normalized.Equals(workdir, StringComparison.OrdinalIgnoreCase) ||
               normalized.Equals(driveOnly, StringComparison.OrdinalIgnoreCase) {
                return ReplayPlaceholders.Workdir
            }
            if normalized.StartsWith(workdir, StringComparison.OrdinalIgnoreCase) {
                return ReplayPlaceholders.Workdir + "/" + normalized.Substring(workdir.Length)
            }
            return normalized
        }
        let comparison = if windows { StringComparison.OrdinalIgnoreCase } else { StringComparison.Ordinal }
        if normalized.StartsWith(workdir, comparison) {
            if normalized.Length == workdir.Length {
                return ReplayPlaceholders.Workdir
            }
            if normalized[workdir.Length] == '/' {
                return ReplayPlaceholders.Workdir + normalized.Substring(workdir.Length)
            }
        }
        return normalized
    }

    internal func BuildDirectoryPattern(directory string, windowsPathFlavor bool) Regex? {
        let canonical = NormalizeWorkingDirectoryPrefix(directory, windowsPathFlavor)
        if canonical.Length == 0 {
            return nil
        }
        if canonical == "/" {
            // Root Unix workdir: skip canonical paths, closing tags, URLs, and math spaces.
            return Regex("(?<!" + Regex.Escape(ReplayPlaceholders.Workdir) +
                ")(?<![A-Za-z0-9_./\\\\:<-])(?!(?:" + Regex.Escape(ReplayPlaceholders.SpillFilePath) +
                "(?=$|\\.(?:$|\\s)|[^A-Za-z0-9_./\\\\-])|" + Regex.Escape(ReplayPlaceholders.ClearedResultsPath) +
                "))/(?=[A-Za-z0-9_.~@(\\[])", RegexOptions.CultureInvariant)
        }
        if IsRootDirectory(canonical) {
            let drive = Regex.Escape(canonical.Substring(0, 2))
            return Regex("(?<![A-Za-z0-9_\\\\/:])" + drive + "[\\\\/]", RegexOptions.IgnoreCase | RegexOptions.CultureInvariant)
        }
        let segments = canonical.Split('/')
        let windows = IsWindowsDirectory(directory, windowsPathFlavor)
        let builder = StringBuilder()
        if canonical.StartsWith("//", StringComparison.Ordinal) {
            let _ = builder.Append("(?<![A-Za-z0-9_./\\\\:-])")
        } else if canonical.StartsWith('/') {
            let _ = builder.Append("(?<![A-Za-z0-9_./\\\\-])")
        } else {
            let _ = builder.Append("(?<![A-Za-z0-9_\\\\/:])")
        }
        for i in 0 ... segments.Length {
            if i > 0 {
                let _ = builder.Append(if windows { "[\\\\/]" } else { "/" })
            }
            if segments[i].Length > 0 {
                let _ = builder.Append(Regex.Escape(segments[i]))
            }
        }
        let options = if windows { RegexOptions.CultureInvariant | RegexOptions.IgnoreCase } else { RegexOptions.CultureInvariant }
        return Regex(builder.ToString(), options)
    }

    internal func ReplaceDirectoryInText(text string, pattern Regex?, canonicalDirectory string, placeholder string, windows bool) string {
        if pattern == nil || string.IsNullOrEmpty(text) {
            return text
        }
        let isRoot = IsRootDirectory(canonicalDirectory)
        let output = StringBuilder(text.Length)
        var cursor = 0
        while cursor < text.Length {
            let match = pattern.Match(text, cursor)
            if !match.Success {
                let _ = output.Append(text, cursor, text.Length - cursor)
                break
            }
            let dirEnd = match.Index + match.Length
            if !isRoot && dirEnd < text.Length && !IsValidAfterWorkdir(text, dirEnd, windows) {
                let _ = output.Append(text, cursor, match.Index + 1 - cursor)
                cursor = match.Index + 1
                continue
            }
            let _ = output.Append(text, cursor, match.Index - cursor)
            let tailEnd = ScanPathTail(text, dirEnd, isRoot, windows)
            let rawTail = text.Substring(dirEnd, tailEnd - dirEnd)
            let normalizedTail = if windows { rawTail.Replace('\\', '/') } else { rawTail }
            if isRoot {
                if normalizedTail.Length == 0 {
                    let _ = output.Append(placeholder)
                } else if normalizedTail.StartsWith('/') {
                    let _ = output.Append(placeholder).Append(normalizedTail)
                } else {
                    let _ = output.Append(placeholder).Append('/').Append(normalizedTail)
                }
            } else {
                let _ = output.Append(placeholder).Append(normalizedTail)
            }
            cursor = tailEnd
        }
        return output.ToString()
    }

    private func IsValidAfterWorkdir(text string, index int32, windows bool) bool {
        let c = text[index]
        if c == '/' || (windows && c == '\\') || char.IsWhiteSpace(c) {
            return true
        }
        if c == '"' || c == '\'' || c == '`' || c == '<' || c == '>' ||
           c == ')' || c == ']' || c == '}' || c == ',' || c == ';' || c == '!' || c == '?' {
            return true
        }
        if c == '.' {
            return index + 1 >= text.Length || char.IsWhiteSpace(text[index + 1])
        }
        return false
    }

    private func ScanPathTail(text string, start int32, alreadyAfterSeparator bool, windows bool) int32 {
        if start >= text.Length {
            return start
        }
        if !alreadyAfterSeparator && text[start] != '/' && !(windows && text[start] == '\\') {
            return start
        }
        var i = start
        var parenDepth = 0
        var bracketDepth = 0
        while i < text.Length {
            let c = text[i]
            if char.IsWhiteSpace(c) || c == '"' || c == '\'' || c == '`' ||
               c == '<' || c == '>' || c == ';' || c == '|' || c == '?' || c == '*' ||
               c == '{' || c == '}' {
                break
            }
            if c == '(' {
                parenDepth += 1
                i += 1
                continue
            }
            if c == ')' {
                if parenDepth > 0 {
                    parenDepth -= 1
                    i += 1
                    continue
                }
                if i + 1 < text.Length && (text[i + 1] == '/' || text[i + 1] == '\\') {
                    i += 1
                    continue
                }
                break
            }
            if c == '[' {
                bracketDepth += 1
                i += 1
                continue
            }
            if c == ']' {
                if bracketDepth > 0 {
                    bracketDepth -= 1
                    i += 1
                    continue
                }
                if i + 1 < text.Length && (text[i + 1] == '/' || text[i + 1] == '\\') {
                    i += 1
                    continue
                }
                break
            }
            i += 1
        }
        // Trim trailing sentence punctuation when it closes the path token rather than a filename segment.
        while i > start {
            let last = text[i - 1]
            if (last == '.' || last == ',' || last == '!') && (i >= text.Length || char.IsWhiteSpace(text[i])) {
                i -= 1
            } else {
                break
            }
        }
        return i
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
