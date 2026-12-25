package Galaxy.Contracts

import System
import System.Text

internal shared class Utf8 {
    private let strictUtf8 Encoding = UTF8Encoding(false, true)

    internal func IsValid(value ReadOnlySpan[uint8]) bool {
        try {
            let _ = strictUtf8.GetCharCount(value.ToArray())
            return true
        } catch (DecoderFallbackException) {
            return false
        }
    }
}
