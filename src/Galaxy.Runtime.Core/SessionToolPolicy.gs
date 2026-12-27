package Galaxy.Runtime.Core

import Galaxy.Base.Strings
import System
import System.Collections.Generic
import System.Collections.Immutable
import System.Linq

internal enum SessionToolSource { Builtin, Mcp, Custom }

internal data class McpSelectorSplit(Server string, Name string)

internal data class ToolSelector(Source SessionToolSource?, Pattern string) {
    private prop IsPath bool -> Pattern.Length > 1 && Pattern.IndexOf('/', 1) >= 0
    private prop IsSearchAlias bool -> Pattern is "grep" or "rg"

    internal func Matches(tool SessionTool) bool {
        if Source != nil && Source != tool.Source { return false }
        if Pattern == "*" { return Source != nil }
        if IsPath {
            return tool.Source == SessionToolSource.Mcp && Splits().Any(pair ->
                ServerMatches(tool, pair.Server) && (pair.Name == "*" ||
                    String.Equals(pair.Name, tool.ServerTool, StringComparison.OrdinalIgnoreCase)))
        }
        return Pattern == tool.Name || (IsSearchAlias && (tool.Name is "grep" or "rg")) ||
            (tool.Source == SessionToolSource.Builtin && Name(Pattern) == Name(tool.Name)) ||
            (tool.Source == SessionToolSource.Mcp &&
                (MatchesServerName(tool.Server) || MatchesServerName(tool.ServerDisplayName)))
    }

    internal func Covers(other ToolSelector) bool {
        if Source != nil && Source != other.EffectiveSource() { return false }
        if Pattern == "*" { return Source != nil }
        if other.Pattern == "*" { return false }
        if other.IsPath { return other.Splits().All(candidate -> CoversPath(candidate)) }
        if IsSearchAlias && other.IsSearchAlias { return true }
        return if other.EffectiveSource() == SessionToolSource.Builtin {
            Name(Pattern) == Name(other.Pattern)
        } else { Pattern == other.Pattern }
    }

    internal func EffectiveSource() SessionToolSource? ->
        if IsPath && Source == nil { SessionToolSource.Mcp } else { Source }

    internal func WithSource(source SessionToolSource) string ->
        (switch source {
            case SessionToolSource.Builtin: "builtin:"
            case SessionToolSource.Mcp: "mcp:"
            case SessionToolSource.Custom: "custom:"
        }) + Pattern

    internal func FlatOverlap(other ToolSelector) string? {
        if (Source == nil || Source == SessionToolSource.Builtin) &&
            (other.Source == nil || other.Source == SessionToolSource.Builtin) &&
            Pattern != other.Pattern && Name(Pattern) == Name(other.Pattern) {
            return "builtin:" + Name(Pattern)
        }
        if (Source == nil || Source == SessionToolSource.Mcp) &&
            (other.Source == nil || other.Source == SessionToolSource.Mcp) &&
            !IsPath && !other.IsPath && Pattern != other.Pattern && SameServer(Pattern, other.Pattern) {
            return "mcp:" + Pattern + "/*"
        }
        return nil
    }

    internal func CoveredByUnion(exclusions []ToolSelector) bool {
        if let source = EffectiveSource() { return CoveredAtSource(exclusions, source) }
        return CoveredAtSource(exclusions, SessionToolSource.Builtin) &&
            CoveredAtSource(exclusions, SessionToolSource.Mcp) &&
            CoveredAtSource(exclusions, SessionToolSource.Custom)
    }

    private func CoveredAtSource(exclusions []ToolSelector, source SessionToolSource) bool {
        let scoped = ToolSelector(source, Pattern)
        if !IsPath { return exclusions.Any(denied -> denied.Covers(scoped)) }
        return Splits().All(candidate -> exclusions.Any(denied -> denied.CoversPath(candidate)))
    }

    private func CoversPath(candidate McpSelectorSplit) bool {
        if Source != nil && Source != SessionToolSource.Mcp { return false }
        if Pattern == "*" { return Source == SessionToolSource.Mcp }
        if !IsPath { return MatchesServerName(candidate.Server) }
        return Splits().Any(pair -> SameServer(pair.Server, candidate.Server) &&
            (pair.Name == "*" || SameServer(pair.Name, candidate.Name)))
    }

    private func MatchesServerName(server string?) bool ->
        SameServer(Pattern, server) || (IsSearchAlias && (SameServer("grep", server) || SameServer("rg", server)))

    private func Splits() List[McpSelectorSplit] {
        let result = List[McpSelectorSplit]()
        var slash = if Pattern.Length < 2 { -1 } else { Pattern.IndexOf('/', 1) }
        while slash >= 0 {
            result.Add(McpSelectorSplit(Pattern.Substring(0, slash), Pattern.Substring(slash + 1)))
            slash = Pattern.IndexOf('/', slash + 1)
        }
        return result
    }

    shared {
        internal func Parse(entry string) ToolSelector {
            if entry.StartsWith("builtin:", StringComparison.Ordinal) {
                return ToolSelector(SessionToolSource.Builtin, entry.Substring(8))
            }
            if entry.StartsWith("mcp:", StringComparison.Ordinal) {
                return ToolSelector(SessionToolSource.Mcp, entry.Substring(4))
            }
            if entry.StartsWith("custom:", StringComparison.Ordinal) {
                return ToolSelector(SessionToolSource.Custom, entry.Substring(7))
            }
            return ToolSelector(nil, entry)
        }

        private func Name(name string) string -> switch name {
            case "todo": "update_todo"
            case "rg": "grep"
            default: name
        }

        private func SameServer(left string?, right string?) bool ->
            String.Equals(left, right, StringComparison.OrdinalIgnoreCase)

        private func ServerMatches(tool SessionTool, server string) bool ->
            SameServer(server, tool.Server) || SameServer(server, tool.ServerDisplayName)
    }
}

internal data class WarmToolPolicy(Policy SessionToolPolicy, DroppedAvailableTools ImmutableArray[string])

internal data class SessionToolPolicy(Available ImmutableArray[string], Excluded ImmutableArray[string]) {
    internal func WarmResume(available ImmutableArray[string], excluded ImmutableArray[string]) WarmToolPolicy {
        let exclusions = if excluded.IsDefaultOrEmpty { Excluded } else {
            ImmutableArray.CreateRange(Excluded.Concat(excluded).Distinct(StringComparer.Ordinal))
        }
        if available.IsDefault {
            return WarmToolPolicy(SessionToolPolicy(Available, exclusions), ImmutableArray[string].Empty)
        }
        let kept = ImmutableArray.CreateBuilder[string]()
        let dropped = ImmutableArray.CreateBuilder[string]()
        let seen = HashSet[string](StringComparer.Ordinal)
        let denied = Excluded.Select(entry -> ToolSelector.Parse(entry)).ToArray()
        for supplied in available {
            let entry = ToolSelector.Parse(supplied)
            var overlapped = false
            for live in Available {
                let prior = ToolSelector.Parse(live)
                var narrowed = if prior.Covers(entry) { supplied } else if entry.Covers(prior) { live }
                               else { entry.FlatOverlap(prior) }
                if narrowed == nil {
                    // An unqualified name can meet a source-qualified policy at that source only.
                    let source = entry.EffectiveSource() ?? prior.EffectiveSource()
                    if source != nil {
                        for candidate in []string{entry.WithSource(source.Value), prior.WithSource(source.Value)} {
                            let qualified = ToolSelector.Parse(candidate)
                            if prior.Covers(qualified) && entry.Covers(qualified) {
                                narrowed = candidate
                                break
                            }
                        }
                    }
                }
                if let retained = narrowed {
                    if !ToolSelector.Parse(retained).CoveredByUnion(denied) {
                        overlapped = true
                        if seen.Add(retained) { kept.Add(retained) }
                        if retained == supplied { break }
                    }
                }
            }
            if !overlapped { dropped.Add(supplied) }
        }
        return WarmToolPolicy(SessionToolPolicy(kept.ToImmutable(), exclusions), dropped.ToImmutable())
    }

    internal func Narrow(available ImmutableArray[string], excluded ImmutableArray[string]) SessionToolPolicy ->
        WarmResume(available, excluded).Policy

    internal func IsWithin(ceiling SessionToolPolicy) bool ->
        Available.All(entry -> ceiling.Available.Any(limit -> ToolSelector.Parse(limit).Covers(ToolSelector.Parse(entry)))) &&
        HashSet[string](Excluded, StringComparer.Ordinal).IsSupersetOf(ceiling.Excluded)

    internal func Allows(tool SessionTool) bool ->
        Matches(Available, tool) && !Matches(Excluded, tool)

    internal func AllowsOfflineBuiltin(name string) bool ->
        Allows(SessionTool(name, SessionToolSource.Builtin, default(System.Text.Json.JsonElement)))

    shared {
        internal let Empty SessionToolPolicy = SessionToolPolicy(ImmutableArray[string].Empty, ImmutableArray[string].Empty)

        internal func Matches(entries ImmutableArray[string], tool SessionTool) bool ->
            entries.Any(entry -> ToolSelector.Parse(entry).Matches(tool))
    }
}
