package Galaxy.Runtime.Core

import System
import System.Runtime.InteropServices
import System.Security.Cryptography

internal sealed class ConnectionToken {
    private let digest []uint8

    internal init(value string) {
        digest = Hash(value)
    }

    internal func Matches(candidate string) bool ->
        CryptographicOperations.FixedTimeEquals(digest, Hash(candidate))

    shared {
        internal func From(value string?) ConnectionToken? ->
            if value != nil && value.Length > 0 { ConnectionToken(value) } else { nil }

        internal func Hash(value string) []uint8 ->
            SHA256.HashData(MemoryMarshal.AsBytes(value.AsSpan()))
    }
}
