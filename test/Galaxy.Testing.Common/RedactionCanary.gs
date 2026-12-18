package Galaxy.Testing.Common

import Galaxy.Base.Redaction
import System
import System.IO
import System.Text
import System.Text.Encodings.Web
import System.Text.Json
import Xunit.Sdk

public shared class RedactionCanary {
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
        if output == nil || Contains(output, forms) || JsonLeaks(output, forms, 0) {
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
            using let document = JsonDocument.Parse(text)
            return depth > 8 || DecodedLeaks(document.RootElement, forms, depth)
        } catch (JsonException) {
            return false
        } catch (InvalidOperationException) {
            return true
        }
    }

    private func DecodedLeaks(element JsonElement, forms []string, depth int32) bool {
        switch element.ValueKind {
            case JsonValueKind.String {
                let value = element.GetString()!!
                return Contains(value, forms) || JsonLeaks(value, forms, depth + 1)
            }
            case JsonValueKind.Object {
                for field in element.EnumerateObject() {
                    if Contains(field.Name, forms) || DecodedLeaks(field.Value, forms, depth) {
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
