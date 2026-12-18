package Galaxy.Sdk

import System
import System.Collections.Generic
import System.Collections.ObjectModel
import System.IO
import System.Linq

internal shared class OptionCollections {
    internal prop WindowsEnvironment bool -> Path.DirectorySeparatorChar == '\\'

    internal func EnvKeyComparer(windows bool) IEqualityComparer[string] ->
        windows ? AsciiEnvKeyComparer.Instance : StringComparer.Ordinal

    internal func IsAsciiEnvKey(key string) bool {
        for character in key {
            if int32(character) > 0x7f {
                return false
            }
        }
        return true
    }

    internal func CopyList(values IReadOnlyList[string]?) IReadOnlyList[string]? {
        if let source = values {
            return Array.AsReadOnly(source.ToArray())
        }
        return nil
    }

    internal func SnapshotEnv(env IReadOnlyDictionary[string, string]?) EnvironmentEntries? {
        if let source = env {
            return EnvironmentEntries(source)
        }
        return nil
    }

    internal func FreezeValidatedEnv(entries EnvironmentEntries?, windows bool) IReadOnlyDictionary[string, string]? {
        guard let source = entries else { return nil }
        let pairs IReadOnlyList[KeyValuePair[string, string]] = source
        let copy = Dictionary[string, string](source.Count, EnvKeyComparer(windows))
        for entry in pairs {
            copy.Add(windows ? UppercaseAscii(entry.Key) : entry.Key, entry.Value)
        }
        return ReadOnlyDictionary[string, string](copy)
    }

    internal func UppercaseAscii(key string) string {
        for var index = 0; index < key.Length; index++ {
            if key[index] >= 'a' && key[index] <= 'z' {
                let chars = key.ToCharArray()
                for var tail = index; tail < chars.Length; tail++ {
                    let character = chars[tail]
                    if character >= 'a' && character <= 'z' {
                        chars[tail] = char(int32(character) - int32('a') + int32('A'))
                    }
                }
                return String(chars)
            }
        }
        return key
    }
}

internal class AsciiEnvKeyComparer : IEqualityComparer[string] {
    shared {
        internal let Instance IEqualityComparer[string] = AsciiEnvKeyComparer()
    }

    public func Equals(left string?, right string?) bool {
        if left == nil || right == nil {
            return left == right
        }
        return string.Equals(OptionCollections.UppercaseAscii(left), OptionCollections.UppercaseAscii(right), StringComparison.Ordinal)
    }

    public func GetHashCode(key string) int32 -> StringComparer.Ordinal.GetHashCode(OptionCollections.UppercaseAscii(key))
}

// Before client validation, expose the copied entries without indexing or normalizing their keys.
internal class EnvironmentEntries : ReadOnlyCollection[KeyValuePair[string, string]], IReadOnlyDictionary[string, string] {
    internal init(entries IEnumerable[KeyValuePair[string, string]]) : base(entries.ToArray()) { }

    public prop Keys IEnumerable[string] -> this.Select(entry -> entry.Key)
    public prop Values IEnumerable[string] -> this.Select(entry -> entry.Value)

    public prop this[key string] string {
        get {
            if TryGetValue(key, out let value) {
                return value!!
            }
            throw KeyNotFoundException()
        }
    }

    public func ContainsKey(key string) bool -> TryGetValue(key, out _)

    public func TryGetValue(key string, out value string?) bool {
        for entry in Items {
            if string.Equals(entry.Key, key, StringComparison.Ordinal) {
                value = entry.Value
                return true
            }
        }
        value = nil
        return false
    }
}
