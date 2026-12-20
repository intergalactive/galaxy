package Galaxy.Runtime.Core

import System
import System.Collections
import System.Collections.Generic
import System.Linq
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

        internal func ReadProcess() List[KeyValuePair[string, string]] {
            let result = List[KeyValuePair[string, string]]()
            let windows = OperatingSystem.IsWindows()
            for entry in Environment.GetEnvironmentVariables() {
                let pair = DictionaryEntry(entry)
                if let key = pair.Key as string {
                    if let value = pair.Value as string {
                        // On Unix .NET replaces malformed native UTF-8 before exposing it.
                        if windows || (!key.Contains('\uFFFD') && !value.Contains('\uFFFD')) {
                            result.Add(KeyValuePair[string, string](key, value))
                        }
                    }
                }
            }
            return result
        }

        internal func Create(process IEnumerable[KeyValuePair[string, string]], overrides IReadOnlyDictionary[string, string],
                             windows bool, warn Action[string]) EnvironmentSnapshot {
            let entries = Dictionary[string, string](StringComparer.Ordinal)
            let warned = HashSet[string](StringComparer.Ordinal)
            let ordered = if windows { process.OrderBy(pair -> pair.Key, StringComparer.Ordinal) } else { process }
            for entry in ordered {
                if !Valid(entry.Key, entry.Value) { continue }
                let key = CanonicalKey(entry.Key, windows)
                if !entries.TryAdd(key, entry.Value) && windows && warned.Add(key) { warn(key) }
            }
            for entry in overrides {
                let key = CanonicalKey(entry.Key, windows)
                if Valid(entry.Key, entry.Value) {
                    entries[key] = entry.Value
                } else {
                    let _ = entries.Remove(key)
                }
            }
            return EnvironmentSnapshot(entries, windows)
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

        private func Valid(name string, value string) bool {
            if name.Length == 0 || name.Contains('=') || name.Contains('\0') || value.Contains('\0') { return false }
            try {
                let _ = strictUnicode.GetByteCount(name)
                let _ = strictUnicode.GetByteCount(value)
                return true
            } catch (EncoderFallbackException) {
                return false
            }
        }
    }
}
