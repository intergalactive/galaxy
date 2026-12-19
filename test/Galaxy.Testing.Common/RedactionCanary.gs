package Galaxy.Testing.Common

import Galaxy.Base.Redaction
import System
import System.IO
import System.Text
import System.Text.Encodings.Web
import System.Text.Json
import Xunit.Sdk

public shared class RedactionCanary {
    private const JsonDepthLimit int32 = 64

    public func AssertSink(filter RedactionFilter, sink Func[string, string]) {
        ArgumentNullException.ThrowIfNull(filter)
        ArgumentNullException.ThrowIfNull(sink)
        let value = "canary-\"\\\n${Guid.NewGuid():N}"
        using let lease = filter.Register(value)
        let output = sink(value)
        let encoded = Convert.ToBase64String(Encoding.UTF8.GetBytes(value))
        let escaped = JsonEncodedText.Encode(value).ToString()
        let relaxed = JsonEncodedText.Encode(value, JavaScriptEncoder.UnsafeRelaxedJsonEscaping).ToString()
        let forms = []string{value, encoded, escaped, relaxed}
        if string.IsNullOrEmpty(output) || Contains(output, forms) || JsonLeaks(output, forms, 0) {
            throw XunitException("Sink failed the redaction canary (missing output or an unmasked value).")
        }
        using let lines = StringReader(output)
        while let line = lines.ReadLine() {
            if JsonLeaks(line, forms, 0) {
                throw XunitException("Sink failed the redaction canary in a JSON line.")
            }
        }
    }

    private func Contains(text string, forms []string) bool {
        for form in forms {
            if text.Contains(form, StringComparison.Ordinal) {
                return true
            }
        }
        return false
    }

    private func JsonLeaks(text string, forms []string, depth int32) bool {
        let trimmed = text.TrimStart()
        if trimmed.Length == 0 || !"{[\"".Contains(trimmed[0]) {
            return false
        }
        try {
            var options = JsonDocumentOptions()
            options.MaxDepth = JsonDepthLimit
            using let document = JsonDocument.Parse(text, options)
            return depth > 8 || DecodedLeaks(document.RootElement, forms, depth)
        } catch (JsonException) {
            return BeyondJsonDepth(trimmed)
        } catch (InvalidOperationException) {
            return true
        }
    }

    private func BeyondJsonDepth(text string) bool {
        var depth = 0
        var quoted = false
        var escaped = false
        for c in text {
            if quoted {
                if c == '"' && !escaped {
                    quoted = false
                }
                escaped = c == '\\' && !escaped
            } else if c == '"' {
                quoted = true
            } else if c == '[' || c == '{' {
                depth++
                if depth > JsonDepthLimit {
                    return true
                }
            } else if c == ']' || c == '}' {
                depth--
            }
        }
        return false
    }

    private func StringLeaks(value string, forms []string, depth int32) bool {
        return Contains(value, forms) || JsonLeaks(value, forms, depth + 1)
    }

    private func DecodedLeaks(element JsonElement, forms []string, depth int32) bool {
        switch element.ValueKind {
            case JsonValueKind.String {
                return StringLeaks(element.GetString()!!, forms, depth)
            }
            case JsonValueKind.Object {
                for field in element.EnumerateObject() {
                    if StringLeaks(field.Name, forms, depth) || DecodedLeaks(field.Value, forms, depth) {
                        return true
                    }
                }
            }
            case JsonValueKind.Array {
                for item in element.EnumerateArray() {
                    if DecodedLeaks(item, forms, depth) {
                        return true
                    }
                }
            }
            default { return false }
        }
        return false
    }
}
