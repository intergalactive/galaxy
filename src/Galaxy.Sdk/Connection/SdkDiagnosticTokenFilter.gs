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
        replacement = ChooseReplacement(token)
        fallback = [secret.Length]int32
        var prefix = 0
        for var i = 1; i < secret.Length; i++ {
            while prefix > 0 && secret[i] != secret[prefix] { prefix = fallback[prefix - 1] }
            if secret[i] == secret[prefix] { prefix += 1 }
            fallback[i] = prefix
        }
    }

    private func ChooseReplacement(token string) []uint8 {
        // A byte absent from the token at each end blocks matches spanning either boundary.
        if token.IndexOf('[') < 0 && token.IndexOf(']') < 0 && "[redacted]".IndexOf(token, StringComparison.Ordinal) < 0 {
            return Encoding.UTF8.GetBytes("[redacted]")
        }
        if Array.IndexOf(secret, uint8('*')) < 0 { return []uint8{uint8('*')} }
        for var value = 33; value <= 126; value++ {
            if Array.IndexOf(secret, uint8(value)) < 0 { return []uint8{uint8(value)} }
        }
        // Tokens cannot contain NUL.
        return []uint8{0}
    }

    internal func Finish() []uint8 {
        let pending = [matched]uint8
        Array.Copy(secret, pending, matched)
        matched = 0
        return pending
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
