package Galaxy.Sdk

import System
import System.Collections.Generic
import System.Collections.ObjectModel
import System.Linq

internal shared class OptionCollections {
    internal func CopyList(values IReadOnlyList[string]?) IReadOnlyList[string]? {
        if let source = values {
            return Array.AsReadOnly(source.ToArray())
        }
        return nil
    }

    internal func CopyEnv(env IReadOnlyDictionary[string, string]?) IReadOnlyDictionary[string, string]? {
        if let source = env {
            let copy = Dictionary[string, string](source.Count, StringComparer.Ordinal)
            for entry in source {
                copy.Add(entry.Key, entry.Value)
            }
            return ReadOnlyDictionary[string, string](copy)
        }
        return nil
    }
}
