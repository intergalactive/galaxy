package Galaxy.Architecture.Tests

import System
import System.Collections.Generic

internal class AsyncSuppressions {
    shared {
        internal func Apply(violations []AsyncDiagnostic, lines []string) []string {
            let entries = Dictionary[string, int32](StringComparer.Ordinal)
            let remaining = List[string]()
            for i in 0 ... lines.Length {
                let line = lines[i].TrimStart()
                if string.IsNullOrWhiteSpace(line) || line.StartsWith("#", StringComparison.Ordinal) {
                    continue
                }
                let separator = line.IndexOf(" | ", StringComparison.Ordinal)
                if separator < 0 {
                    remaining.Add("Async suppression line ${i + 1}: expected '<suppression key> | <reason>'")
                    continue
                }
                let key = line.Substring(0, separator).Trim()
                let reason = line.Substring(separator + 3).Trim()
                if key.Length == 0 || reason.Length == 0 {
                    remaining.Add("Async suppression line ${i + 1}: key and reason are required")
                } else if !entries.TryAdd(key, 0) {
                    remaining.Add("Async suppression line ${i + 1}: duplicate key '$key'")
                }
            }
            for violation in violations {
                // Configuration and stale-entry errors cannot be suppressed.
                if let key = violation.Key {
                    if entries.TryGetValue(key, out let count) {
                        entries[key] = count + 1
                    }
                }
            }
            for violation in violations {
                if violation.Key == nil || !entries.TryGetValue(violation.Key, out let count) || count != 1 {
                    remaining.Add(violation.Report())
                }
            }
            let keys = List[string](entries.Keys)
            keys.Sort(StringComparer.Ordinal)
            for key in keys {
                let count = entries[key]
                if count == 0 {
                    remaining.Add("StaleAsyncSuppression: $key")
                } else if count > 1 {
                    remaining.Add("AmbiguousAsyncSuppression: $key matches $count findings")
                }
            }
            return remaining.ToArray()
        }

    }
}
