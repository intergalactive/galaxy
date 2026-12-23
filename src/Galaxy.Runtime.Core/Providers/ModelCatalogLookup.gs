package Galaxy.Runtime.Core.Providers

import System
import System.Collections.Generic
import System.Collections.Immutable
import System.Globalization
import System.IO

internal sealed class ModelCatalogLookup {
    private let versions ImmutableArray[VersionRow]
    private let claudes ImmutableArray[ClaudeRow]

    internal init(rows ImmutableDictionary[string, CatalogRow], excluded ImmutableArray[string]) {
        ValidateVersions(rows.Keys)
        let versionRows = ImmutableArray.CreateBuilder[VersionRow]()
        let claudeRows = ImmutableArray.CreateBuilder[ClaudeRow]()
        for row in rows.Values {
            if let version = ParseVersion(row.Id) {
                if row.Id != "gpt-4" && !excluded.Contains(row.Id) && !IsDashedOrDatedClaude(version) {
                    versionRows.Add(VersionRow(row, version))
                }
                if let claude = ParseClaude(version) {
                    claudeRows.Add(ClaudeRow(row, claude))
                }
            }
        }
        versions = versionRows.ToImmutable()
        claudes = claudeRows.ToImmutable()
    }

    internal func FindNearest(id string) CatalogRow? {
        guard let requested = ParseVersion(id) else { return nil }
        if IsDashedOrDatedClaude(requested) { return nil }
        let requestedMinor = requested.Minor ?? 0
        var best CatalogRow? = nil
        var bestMinor = -1
        for entry in versions {
            let candidate = entry.Version
            let minor = candidate.Minor ?? 0
            if candidate.Family == requested.Family && candidate.Variant == requested.Variant &&
                candidate.Major == requested.Major && minor <= requestedMinor &&
                minor > bestMinor {
                best = entry.Row
                bestMinor = minor
            }
        }
        return best
    }

    internal func FindClaudeAlias(id string) CatalogRow? {
        if let version = ParseVersion(id), let requested = ParseClaude(version) {
            var best CatalogRow? = nil
            var bestRank = int32.MaxValue
            for entry in claudes {
                let rank = entry.Spelling.Rank
                if entry.Spelling.Identity == requested.Identity &&
                    (rank < bestRank || (rank == bestRank && string.CompareOrdinal(entry.Row.Id, best?.Id) < 0)) {
                    best = entry.Row
                    bestRank = rank
                }
            }
            return best
        }
        return nil
    }

    internal func AgreeingClaudeFallback(id string, legacy CatalogRow?, fallbackForRow Func[CatalogRow, string?]) string? {
        var fallback = if let row = legacy { fallbackForRow(row) } else { nil }
        if let version = ParseVersion(id), let requested = ParseClaude(version) {
            var found = legacy != nil
            for entry in claudes {
                if entry.Spelling.Identity != requested.Identity || entry.Row.Id == legacy?.Id { continue }
                let candidate = fallbackForRow(entry.Row)
                if found && candidate != fallback { return nil }
                found = true
                fallback = candidate
            }
        }
        return fallback
    }

    private data class Version(Family string, Major int32, Minor int32?, Variant string)
    private data class VersionRow(Row CatalogRow, Version Version)
    internal data class ClaudeIdentity(Family string, Major int32, Minor int32, Fast bool)
    private data class ClaudeSpelling(Identity ClaudeIdentity, Rank int32)
    private data class ClaudeRow(Row CatalogRow, Spelling ClaudeSpelling)

    shared {
        internal func ValidateVersions(ids IEnumerable[string]) {
            let versionIds = Dictionary[Version, string]()
            for id in SortedSet[string](ids, StringComparer.Ordinal) {
                if let version = ParseVersion(id) {
                    let key = version with { Minor = version.Minor ?? 0 }
                    if versionIds.TryGetValue(key, out let duplicate) {
                        throw InvalidDataException("Duplicate model catalog version: $duplicate and $id.")
                    }
                    versionIds.Add(key, id)
                }
            }
        }

        internal func ClaudeVersion(id string) ClaudeIdentity? ->
            if let version = ParseVersion(id) { ParseClaude(version)?.Identity } else { nil }

        internal func PreservesClaudeFast(id string, target string) bool ->
            IsClaudeFast(id) == IsClaudeFast(target)

        private func IsClaudeFast(id string) bool {
            let model = id.Substring(id.LastIndexOf('/') + 1)
            return model.StartsWith("claude-", StringComparison.Ordinal) &&
                model.EndsWith("-fast", StringComparison.Ordinal)
        }

        private func ParseVersion(id string) Version? {
            var start = 0
            while start < id.Length {
                let dash = id.IndexOf('-', start)
                let end = if dash < 0 { id.Length } else { dash }
                if end > start && IsDigit(id[start]) {
                    if start < 2 || start == 7 && id.StartsWith("claude-", StringComparison.Ordinal) { return nil }
                    let segment = id.AsSpan(start, end - start)
                    let dot = segment.IndexOf('.')
                    let major = Component(if dot < 0 { segment } else { segment.Slice(0, dot) })
                    guard let parsedMajor = major else { return nil }
                    let minor int32? = if dot < 0 { nil } else { Component(segment.Slice(dot + 1)) }
                    if dot >= 0 && minor == nil { return nil }
                    return Version(id.Substring(0, start - 1), parsedMajor, minor, id.Substring(end))
                }
                if dash < 0 { break }
                start = dash + 1
            }
            return nil
        }

        private func IsDashedOrDatedClaude(version Version) bool {
            let variant = version.Variant
            if !version.Family.StartsWith("claude-", StringComparison.Ordinal) || variant.Length < 2 { return false }
            var end = 1
            while end < variant.Length && IsDigit(variant[end]) { end++ }
            return end > 1 && (end == variant.Length || variant[end] == '-')
        }

        private func ParseClaude(version Version) ClaudeSpelling? {
            if !version.Family.StartsWith("claude-", StringComparison.Ordinal) ||
                version.Family.Length == 7 || version.Family.IndexOf('-', 7) >= 0 { return nil }
            let fast = version.Variant.EndsWith("-fast", StringComparison.Ordinal)
            let tail = if fast { version.Variant.Substring(0, version.Variant.Length - 5) } else { version.Variant }
            var minor = version.Minor ?? 0
            // An undated spelling wins first; within each group prefer no dashed minor.
            var rank = 0
            var date = tail
            if version.Minor == nil && tail.Length > 1 {
                let separator = tail.IndexOf('-', 1)
                let end = if separator < 0 { tail.Length } else { separator }
                if let parsed = Component(tail.AsSpan(1, end - 1)) {
                    minor = parsed
                    rank = 1
                    date = tail.Substring(end)
                }
            }
            if date.Length != 0 {
                if fast || date.Length != 9 ||
                    !DateOnly.TryParseExact(date.Substring(1), "yyyyMMdd", CultureInfo.InvariantCulture, DateTimeStyles.None, out _) {
                    return nil
                }
                rank += 2
            }
            return ClaudeSpelling(ClaudeIdentity(version.Family, version.Major, minor, fast), rank)
        }

        private func Component(text ReadOnlySpan[char]) int32? {
            if text.Length == 0 || text.Length > 2 || !IsDigit(text[0]) { return nil }
            if text.Length == 1 { return int32(text[0]) - int32('0') }
            if text[0] == '0' || !IsDigit(text[1]) { return nil }
            return (int32(text[0]) - int32('0')) * 10 + (int32(text[1]) - int32('0'))
        }

        private func IsDigit(c char) bool -> c >= '0' && c <= '9'
    }
}
