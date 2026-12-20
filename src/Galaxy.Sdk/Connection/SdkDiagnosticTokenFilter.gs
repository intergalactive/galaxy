package Galaxy.Sdk

import System
import System.IO
import System.Text

internal class SdkDiagnosticTokenFilter {
    private let secret []uint8
    private let fallback []int32
    private let replacement []uint8
    private var matched int32

    internal init(token string) {
        secret = Encoding.UTF8.GetBytes(token)
        replacement = Encoding.UTF8.GetBytes("[redacted]".IndexOf(token, StringComparison.Ordinal) < 0 ?
            "[redacted]" : "*")
        fallback = [secret.Length]int32
        var prefix = 0
        for var i = 1; i < secret.Length; i++ {
            while prefix > 0 && secret[i] != secret[prefix] { prefix = fallback[prefix - 1] }
            if secret[i] == secret[prefix] { prefix += 1 }
            fallback[i] = prefix
        }
    }

    internal func Filter(chunk ReadOnlyMemory[uint8]) []uint8 {
        using let output = MemoryStream(chunk.Length)
        let bytes = chunk.Span
        for var i = 0; i < bytes.Length; i++ {
            let value = bytes[i]
            // Hold a possible token prefix across reads; only emit bytes proved safe.
            while matched > 0 && value != secret[matched] {
                let keep = fallback[matched - 1]
                output.Write(secret, 0, matched - keep)
                matched = keep
            }
            if value != secret[matched] { output.WriteByte(value) }
            else {
                matched += 1
                if matched == secret.Length {
                    output.Write(replacement, 0, replacement.Length)
                    matched = 0
                }
            }
        }
        return output.ToArray()
    }
}
