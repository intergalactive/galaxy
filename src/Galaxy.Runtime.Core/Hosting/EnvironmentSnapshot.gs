package Galaxy.Runtime.Core

import System
import System.Collections.Generic
import System.Text

internal class EnvironmentSnapshot {
    private let entries Dictionary[string, string]
    private let windows bool

    private init(entries Dictionary[string, string], windows bool) {
        this.entries = entries
        this.windows = windows
    }

    internal func TryGet(name string, out value string) bool -> entries.TryGetValue(CanonicalKey(name, windows), out value)

    shared {
        private let strictUnicode UTF8Encoding = UTF8Encoding(false, true)

        internal func Capture(names IEnumerable[string], read Func[string, string?],
                              overrides IReadOnlyDictionary[string, string], windows bool) EnvironmentSnapshot {
            let entries = Dictionary[string, string](StringComparer.Ordinal)
            let visited = HashSet[string](StringComparer.Ordinal)
            for name in names {
                let key = CanonicalKey(name, windows)
                if !visited.Add(key) { continue }
                if let value = ReadEffective(name, read, overrides, windows) {
                    entries.Add(key, value)
                }
            }
            return EnvironmentSnapshot(entries, windows)
        }

        internal func ReadEffective(name string, read Func[string, string?],
                                    overrides IReadOnlyDictionary[string, string], windows bool) string? {
            if overrides.TryGetValue(CanonicalKey(name, windows), out let value) {
                return if Valid(value) { value } else { nil }
            }
            return ReadInherited(name, read, windows)
        }

        internal func ReadInherited(name string, read Func[string, string?], windows bool,
                                    keepReplacementCharacter bool = false) string? {
            if let value = read(name) {
                // .NET can replace malformed native UTF-8 before exposing a Unix environment value.
                if (windows || keepReplacementCharacter || !value.Contains('\uFFFD')) && Valid(value) { return value }
            }
            return nil
        }

        internal func CanonicalKey(name string, windows bool) string {
            if !windows { return name }
            for var index = 0; index < name.Length; index++ {
                if name[index] >= 'a' && name[index] <= 'z' {
                    let chars = name.ToCharArray()
                    for var i = index; i < chars.Length; i++ {
                        let ch = chars[i]
                        if ch >= 'a' && ch <= 'z' { chars[i] = char(int32(ch) - int32('a') + int32('A')) }
                    }
                    return String(chars)
                }
            }
            return name
        }

        private func Valid(value string) bool {
            if value.Contains('\0') { return false }
            try {
                let _ = strictUnicode.GetByteCount(value)
                return true
            } catch (EncoderFallbackException) {
                return false
            }
        }
    }
}
