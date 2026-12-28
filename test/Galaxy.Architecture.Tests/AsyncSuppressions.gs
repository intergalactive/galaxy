package Galaxy.Architecture.Tests

import System
import System.Collections.Generic
import System.Linq

internal class AsyncSuppressions {
    shared {
        internal func Apply(violations []AsyncDiagnostic, lines []string) []string {
            let remaining = List[string]()
            let entries = ReadEntries(lines, remaining)
            let keys = List[string](entries.Keys)
            keys.Sort(StringComparer.Ordinal)
            if !entries.Keys.SequenceEqual(keys) {
                remaining.Add("Async suppressions must be sorted by key (ordinal).")
            }
            let counts = CountKeys(violations.Select(v -> v.Key))
            for violation in violations {
                if violation.Key == nil || !entries.ContainsKey(violation.Key) || counts[violation.Key] != 1 {
                    remaining.Add(violation.Report())
                }
            }
            for key in keys {
                if !counts.TryGetValue(key, out let count) {
                    remaining.Add("StaleAsyncSuppression: $key")
                } else if count > 1 {
                    remaining.Add("AmbiguousAsyncSuppression: $key matches $count findings")
                }
            }
            return remaining.ToArray()
        }

        internal func Candidate(violations []AsyncDiagnostic, lines []string) []string {
            let errors = List[string]()
            let entries = ReadEntries(lines, errors)
            if errors.Count != 0 {
                throw InvalidOperationException(string.Join("\n", errors))
            }
            let current = CountKeys(violations.Select(v -> v.Key))
            let legacy = CountKeys(violations.Select(v -> v.LegacyKey))
            let candidates = SortedDictionary[string, string](StringComparer.Ordinal)
            for violation in violations {
                if let key = violation.Key {
                    if current[key] != 1 {
                        continue
                    }
                    var reason = if entries.TryGetValue(key, out let prior) { prior } else { "" }
                    if let oldKey = violation.LegacyKey {
                        if legacy[oldKey] == 1 && entries.TryGetValue(oldKey, out let oldReason) {
                            if reason.Length != 0 && reason != oldReason {
                                throw InvalidOperationException("Conflicting stable and legacy reasons for '$key'.")
                            }
                            reason = oldReason
                        }
                    }
                    candidates.Add(key, reason)
                }
            }
            let result = List[string]([]string{
                "# Conservative async-discipline false positives only, reviewed like code.",
                "# Set GALAXY_REGENERATE_ASYNC_SUPPRESSIONS=1 and run the product architecture check",
                "# to write artifacts/async-discipline-suppressions.candidate.txt. Review blank reasons",
                "# and removals before replacing this file. See docs/adr/0177-stable-async-discipline-suppression-keys.md."
            })
            for entry in candidates {
                result.Add("${entry.Key} | ${entry.Value}")
            }
            return result.ToArray()
        }

        private func EntryKey(line string) string -> line.Substring(0, line.IndexOf(" | ", StringComparison.Ordinal)).Trim()

        private func ReadEntries(lines []string, errors List[string]) Dictionary[string, string] {
            let entries = Dictionary[string, string](StringComparer.Ordinal)
            for i in 0 ... lines.Length {
                let line = lines[i].TrimStart()
                if string.IsNullOrWhiteSpace(line) || line.StartsWith("#", StringComparison.Ordinal) {
                    continue
                }
                let separator = line.IndexOf(" | ", StringComparison.Ordinal)
                if separator < 0 {
                    errors.Add("Async suppression line ${i + 1}: expected '<suppression key> | <reason>'")
                    continue
                }
                let key = EntryKey(line)
                let reason = line.Substring(separator + 3).Trim()
                if key.Length == 0 || reason.Length == 0 {
                    errors.Add("Async suppression line ${i + 1}: key and reason are required")
                } else if !entries.TryAdd(key, reason) {
                    errors.Add("Async suppression line ${i + 1}: duplicate key '$key'")
                }
            }
            return entries
        }

        private func CountKeys(keys IEnumerable[string?]) Dictionary[string, int32] {
            let counts = Dictionary[string, int32](StringComparer.Ordinal)
            for candidate in keys {
                if let key = candidate {
                    let _ = counts.TryGetValue(key, out let count)
                    counts[key] = count + 1
                }
            }
            return counts
        }

    }
}
