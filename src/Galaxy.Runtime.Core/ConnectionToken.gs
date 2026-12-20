package Galaxy.Runtime.Core

import System
import System.Runtime.InteropServices
import System.Security.Cryptography

internal sealed class ConnectionToken {
    private let value string

    internal init(value string) {
        this.value = value
    }

    internal func Matches(candidate string) bool ->
        CryptographicOperations.FixedTimeEquals(MemoryMarshal.AsBytes(value.AsSpan()),
            MemoryMarshal.AsBytes(candidate.AsSpan()))
}
