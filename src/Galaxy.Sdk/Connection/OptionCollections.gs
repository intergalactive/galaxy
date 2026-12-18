package Galaxy.Sdk

import System
import System.Collections.Generic
import System.Collections.ObjectModel
import System.IO
import System.Linq

internal shared class OptionCollections {
    internal prop WindowsEnvironment bool -> Path.DirectorySeparatorChar == '\\'

    internal func NormalizeEnvKey(key string, windows bool) string -> windows ? key.ToUpperInvariant() : key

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

    internal func FreezeValidatedEnv(entries EnvironmentEntries?) IReadOnlyDictionary[string, string]? {
        guard let source = entries else { return nil }
        let pairs IReadOnlyList[KeyValuePair[string, string]] = source
        let copy = Dictionary[string, string](source.Count, StringComparer.Ordinal)
        for entry in pairs {
            copy.Add(NormalizeEnvKey(entry.Key, WindowsEnvironment), entry.Value)
        }
        return ReadOnlyDictionary[string, string](copy)
    }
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
