package Galaxy.Testing.Common

import Galaxy.Base.Redaction
import System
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
        if output == nil || output.Contains(value, StringComparison.Ordinal) ||
                output.Contains(encoded, StringComparison.Ordinal) || output.Contains(escaped, StringComparison.Ordinal) ||
                output.Contains(relaxed, StringComparison.Ordinal) {
            throw XunitException("Sink failed the redaction canary (missing output or an unmasked value).")
        }
    }
}
