package Galaxy.Runtime.Core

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

    private func Covers(other ToolSelector) bool {
        if Source != nil && Source != other.EffectiveSource() { return false }
        if Pattern == "*" { return Source != nil }
        if other.Pattern == "*" { return false }
        if other.IsPath { return other.Splits().All(candidate -> CoversPath(candidate)) }
        if IsSearchAlias && other.IsSearchAlias { return true }
        return if other.EffectiveSource() == SessionToolSource.Builtin {
            Name(Pattern) == Name(other.Pattern)
        } else { Pattern == other.Pattern }
    }

    private func EffectiveSource() SessionToolSource? ->
        if IsPath && Source == nil { SessionToolSource.Mcp } else { Source }

    internal func CanMatchSource(source SessionToolSource) bool ->
        (EffectiveSource() == nil || EffectiveSource() == source) &&
        (!IsPath || source == SessionToolSource.Mcp) && (Pattern != "*" || Source != nil)

    internal func NarrowsToolName(source SessionToolSource) bool ->
        if source == SessionToolSource.Mcp { IsPath && !Pattern.EndsWith("/*", StringComparison.Ordinal) }
        else { Pattern != "*" }

    internal func ToolNames(source SessionToolSource) IEnumerable[string] ->
        if source == SessionToolSource.Mcp { Splits().Select(pair -> pair.Name) } else { []string{Pattern} }

    internal func CanMatchToolName(name string, source SessionToolSource) bool ->
        if source == SessionToolSource.Mcp {
            !IsPath || Splits().Any(pair -> pair.Name == "*" || SameServer(pair.Name, name))
        } else { ToolSelector(source, Pattern).Covers(ToolSelector(source, name)) }

    internal func CoveredByUnion(selectors []ToolSelector) bool ->
        Sources.All(source -> !CanMatchSource(source) || CoveredAtSource(selectors, source))

    internal func CoveredAtSource(selectors []ToolSelector, source SessionToolSource) bool {
        let scoped = ToolSelector(source, Pattern)
        if !IsPath { return selectors.Any(selector -> selector.Covers(scoped)) }
        return Splits().All(candidate -> selectors.Any(selector -> selector.CoversPath(candidate)))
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
        internal let Sources []SessionToolSource =
            []SessionToolSource{SessionToolSource.Builtin, SessionToolSource.Mcp, SessionToolSource.Custom}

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

internal sealed class SessionToolPolicy {
    internal let Available ImmutableArray[string]
    internal let Excluded ImmutableArray[string]
    internal let AllowLists ImmutableArray[ImmutableArray[string]]

    internal init(available ImmutableArray[string], excluded ImmutableArray[string]) {
        Available = ImmutableArray.CreateRange(available.Distinct(StringComparer.Ordinal))
        Excluded = excluded
        AllowLists = ImmutableArray.Create[ImmutableArray[string]](Available)
    }

    private init(available ImmutableArray[string], excluded ImmutableArray[string], lists ImmutableArray[ImmutableArray[string]]) {
        Available = available
        Excluded = excluded
        AllowLists = lists
    }

    internal func WarmResume(available ImmutableArray[string], excluded ImmutableArray[string]) WarmToolPolicy {
        let exclusions = if excluded.IsDefaultOrEmpty { Excluded } else {
            ImmutableArray.CreateRange(Excluded.Concat(excluded).Distinct(StringComparer.Ordinal))
        }
        if available.IsDefault {
            return WarmToolPolicy(SessionToolPolicy(Available, exclusions, AllowLists), ImmutableArray[string].Empty)
        }
        let added = Parse(available)
        let current = AllowLists.Select(Parse).ToArray()
        let denied = Parse(exclusions)
        let unchanged = ImpliesClause(current, denied, added)
        let lists = if unchanged { AllowLists } else {
            AllowLists.Add(ImmutableArray.CreateRange(available.Distinct(StringComparer.Ordinal)))
        }
        // The report must still consider the supplied entries, even when the predicate need not retain the clause.
        let clauses = current.Append(added).ToArray()
        let kept = ImmutableArray.CreateRange(available.Concat(Available).Distinct(StringComparer.Ordinal).Where(entry -> {
            let candidate = ToolSelector.Parse(entry)
            return !candidate.CoveredByUnion(denied) && clauses.All(clause -> candidate.CoveredByUnion(clause))
        }))
        let dropped = ImmutableArray.CreateRange(available.Where(entry -> {
            let candidate = ToolSelector.Parse(entry)
            return !ToolSelector.Sources.Any(source -> MayOverlap(candidate, source, clauses, denied))
        }))
        let possible = ToolSelector.Sources.Any(source -> MayOverlap(ToolSelector(source, "*"), source, clauses, denied))
        return WarmToolPolicy(SessionToolPolicy(kept, exclusions, if possible { lists } else { Empty.AllowLists }), dropped)
    }

    private func Parse(entries ImmutableArray[string]) []ToolSelector -> entries.Select(ToolSelector.Parse).ToArray()

    private func ImpliesClause(clauses [][]ToolSelector, denied []ToolSelector, limits []ToolSelector) bool {
        let outside = denied.Concat(limits).ToArray()
        return ToolSelector.Sources.All(source -> !MayOverlap(ToolSelector(source, "*"), source, clauses, outside))
    }

    private func MayOverlap(candidate ToolSelector, source SessionToolSource, clauses [][]ToolSelector, denied []ToolSelector) bool {
        if !candidate.CanMatchSource(source) || candidate.CoveredAtSource(denied, source) { return false }
        let possible = clauses.Select(clause -> clause.Where(limit ->
            limit.CanMatchSource(source) && !limit.CoveredAtSource(denied, source)).ToArray()).ToArray()
        if possible.Any(clause -> clause.Length == 0) { return false }
        // Any finite clause bounds the names to try. Keep the same actual name across all clauses;
        // names alone cannot disprove an overlap between different MCP server aliases.
        let testName Func[string, bool] = name -> candidate.CanMatchToolName(name, source) &&
            possible.All(clause -> clause.Any(limit -> limit.CanMatchToolName(name, source)))
        if candidate.NarrowsToolName(source) { return candidate.ToolNames(source).Any(testName) }
        for clause in possible {
            if clause.All(limit -> limit.NarrowsToolName(source)) {
                return clause.SelectMany(limit -> limit.ToolNames(source)).Any(testName)
            }
        }
        return true
    }

    internal func Narrow(available ImmutableArray[string], excluded ImmutableArray[string]) SessionToolPolicy ->
        WarmResume(available, excluded).Policy

    internal func IsWithin(ceiling SessionToolPolicy) bool {
        let clauses = AllowLists.Select(Parse).ToArray()
        let denied = Parse(Excluded)
        // A candidate outside a ceiling clause is a counterexample unless the full intersection rules it out.
        return ceiling.AllowLists.All(list -> ImpliesClause(clauses, denied, Parse(list))) &&
            Parse(ceiling.Excluded).All(entry -> ToolSelector.Sources.All(source -> !MayOverlap(entry, source, clauses, denied)))
    }

    internal func Allows(tool SessionTool) bool ->
        AllowLists.All(list -> Matches(list, tool)) && !Matches(Excluded, tool)

    internal func AllowsOfflineBuiltin(name string) bool ->
        Allows(SessionTool(name, SessionToolSource.Builtin, default(System.Text.Json.JsonElement)))

    shared {
        internal let Empty SessionToolPolicy = SessionToolPolicy(ImmutableArray[string].Empty, ImmutableArray[string].Empty)

        internal func Matches(entries ImmutableArray[string], tool SessionTool) bool ->
            entries.Any(entry -> ToolSelector.Parse(entry).Matches(tool))
    }
}
