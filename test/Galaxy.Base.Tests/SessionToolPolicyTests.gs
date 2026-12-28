package Galaxy.Base.Tests

import Galaxy.Runtime.Core
import System.Collections.Immutable
import System.Text.Json
import Xunit

public class SessionToolPolicyTests {
    @Fact
    public func WarmResumeNarrowsWildcardAndReportsDisjointEntry() {
        let live = SessionToolPolicy(ImmutableArray.Create("builtin:view"), ImmutableArray.Create("custom:other"))
        let resumed = live.WarmResume(ImmutableArray.Create("builtin:*", "mcp:*"), ImmutableArray.Create("custom:*"))
        Assert.Equal[string]([]string{"builtin:view"}, resumed.Policy.Available)
        Assert.Equal[string]([]string{"mcp:*"}, resumed.DroppedAvailableTools)
        Assert.Equal[string]([]string{"custom:other", "custom:*"}, resumed.Policy.Excluded)
    }

    @Fact
    public func LaterWildcardIsDroppedWhenEarlierClausesRequireDifferentNames() {
        let live = SessionToolPolicy(ImmutableArray.Create("builtin:view"), ImmutableArray[string].Empty)
        let disjoint = live.Narrow(ImmutableArray.Create("builtin:glob"), ImmutableArray[string].Empty)
        let resumed = disjoint.WarmResume(ImmutableArray.Create("builtin:*"), ImmutableArray[string].Empty)
        Assert.Equal("builtin:*", Assert.Single(resumed.DroppedAvailableTools))
    }

    @Fact
    public func WildcardMcpClauseDoesNotHideDisjointToolNames() {
        let live = SessionToolPolicy(ImmutableArray.Create("mcp:some/*"), ImmutableArray[string].Empty)
        let noOverlap = live.Narrow(ImmutableArray.Create("mcp:some/foo"), ImmutableArray[string].Empty)
            .WarmResume(ImmutableArray.Create("mcp:some/bar"), ImmutableArray[string].Empty)
        Assert.Equal("mcp:some/bar", Assert.Single(noOverlap.DroppedAvailableTools))
        let wider = noOverlap.Policy.WarmResume(ImmutableArray.Create("mcp:*"), ImmutableArray[string].Empty)
        Assert.Equal("mcp:*", Assert.Single(wider.DroppedAvailableTools))
    }

    @Fact
    public func EquivalentResumesReuseExactClausesButReportRequestedOrder() {
        let first = ImmutableArray.Create("builtin:*", "mcp:*", "custom:*")
        let equivalent = ImmutableArray.Create("custom:*", "mcp:*", "builtin:*", "mcp:*")
        let live = SessionToolPolicy(first, ImmutableArray[string].Empty)
        var policy = live
        for i in 0 ... 1000 {
            policy = policy.Narrow(equivalent, ImmutableArray[string].Empty)
        }
        Assert.Equal(live.AllowLists, policy.AllowLists)
        Assert.Equal[string]([]string{"custom:*", "mcp:*", "builtin:*"}, policy.Available)

        let empty = policy.Narrow(ImmutableArray[string].Empty, ImmutableArray[string].Empty)
        let resumed = empty.Narrow(first, ImmutableArray[string].Empty)
        Assert.Empty(Assert.Single(resumed.AllowLists))
        Assert.Empty(resumed.Available)
    }

    @Fact
    public func ReportUsesWholeEntriesInRequestThenRetainedOrder() {
        let live = SessionToolPolicy(ImmutableArray.Create("builtin:view", "builtin:glob", "grep"), ImmutableArray[string].Empty)
        let resumed = live.WarmResume(ImmutableArray.Create("builtin:*", "rg", "rg"), ImmutableArray[string].Empty)
        Assert.Equal[string]([]string{"rg", "builtin:view", "builtin:glob", "grep"}, resumed.Policy.Available)
        Assert.Empty(resumed.DroppedAvailableTools)
    }

    @Fact
    public func EmptyMcpProjectionDoesNotProveContainmentInAnUnrelatedPolicy() {
        let live = SessionToolPolicy(ImmutableArray.Create("mcp:Tools"), ImmutableArray[string].Empty)
        let requested = SessionToolPolicy(ImmutableArray.Create("mcp:tools"), ImmutableArray[string].Empty)
        let resumed = live.WarmResume(requested.Available, requested.Excluded)
        Assert.Empty(resumed.Policy.Available)
        Assert.Empty(resumed.DroppedAvailableTools)
        Assert.True(resumed.Policy.IsWithin(live))
        Assert.True(resumed.Policy.IsWithin(requested))
        Assert.False(resumed.Policy.IsWithin(SessionToolPolicy(ImmutableArray.Create("builtin:*"), ImmutableArray[string].Empty)))
        Assert.True(resumed.Policy.Allows(SessionTool("lookup", SessionToolSource.Mcp, JsonElement.Parse("{}"), Server: "tools")))
    }

    @Fact
    public func BareSearchAliasOffersAndExcludesTheExternalToolAfterNarrowing() {
        let builtin = SessionTool("grep", SessionToolSource.Builtin, JsonElement.Parse("{}"))
        let external = SessionToolComposition.External(JsonElement.Parse("[{\"name\":\"grep\",\"description\":\"external\"}]"))
        let live = SessionToolPolicy(ImmutableArray.Create("grep"), ImmutableArray.Create("builtin:*"))
        let resumed = live.WarmResume(ImmutableArray.Create("rg"), ImmutableArray[string].Empty)
        Assert.Empty(resumed.DroppedAvailableTools)
        let offered = SessionToolComposition.Compose(ImmutableArray.Create(builtin), ImmutableArray[SessionTool].Empty,
            external, resumed.Policy, SessionToolSelection.Default)
        let tool = Assert.Single(offered.Tools)
        Assert.Equal("grep", tool.Name)
        Assert.Equal(SessionToolSource.Custom, tool.Source)
        Assert.False(live.Narrow(default(ImmutableArray[string]), ImmutableArray.Create("rg")).Allows(tool))
    }

    @Theory
    @InlineData(true)
    @InlineData(false)
    public func WarmResumeDropsAnEntryOnlyWhenItsSourcesAreAllExcluded(denyCustom bool) {
        let exclusions = if denyCustom { ImmutableArray.Create("builtin:*", "mcp:*", "custom:*") }
                         else { ImmutableArray.Create("builtin:*", "mcp:*") }
        let live = SessionToolPolicy(ImmutableArray.Create("view"), exclusions)
        let resumed = live.WarmResume(ImmutableArray.Create("view"), ImmutableArray[string].Empty)
        if denyCustom {
            Assert.Equal("view", Assert.Single(resumed.DroppedAvailableTools))
            Assert.Empty(resumed.Policy.Available)
        } else {
            Assert.Empty(resumed.DroppedAvailableTools)
            Assert.Equal("view", Assert.Single(resumed.Policy.Available))
        }
    }

    @Fact
    public func CompositionReplacesTheBuiltinAndKeepsTheFirstExternalDefinition() {
        let original = SessionTool("view", SessionToolSource.Builtin, JsonElement.Parse("{\"description\":\"original\"}"))
        let external = SessionToolComposition.External(JsonElement.Parse(
            "[{\"name\":\"view\",\"description\":\"first\",\"overridesBuiltInTool\":true}," +
            "{\"name\":\"view\",\"description\":\"duplicate\",\"overridesBuiltInTool\":true}]"))
        let policy = SessionToolPolicy(ImmutableArray.Create("builtin:view", "custom:*"), ImmutableArray[string].Empty)
        let surface = SessionToolComposition.Compose(ImmutableArray.Create(original), ImmutableArray[SessionTool].Empty,
            external, policy, SessionToolSelection.Default)
        let offered = Assert.Single(surface.Tools)
        Assert.Equal(SessionToolSource.Custom, offered.Source)
        Assert.Equal("first", offered.Definition.GetProperty("function").GetProperty("description").GetString())
    }

    @Theory
    @InlineData(false)
    @InlineData(true)
    public func OverrideOnlyDisplacesAnOccupiedNameWhenReplacingABuiltin(hasBuiltin bool) {
        let original = SessionTool("view", SessionToolSource.Builtin, JsonElement.Parse("{}"))
        let mcp = SessionTool("view", SessionToolSource.Mcp, JsonElement.Parse("{}"), Server: "fixture")
        let external = SessionToolComposition.External(JsonElement.Parse(
            "[{\"name\":\"view\",\"description\":\"external\",\"overridesBuiltInTool\":true}]"))
        let policy = SessionToolPolicy(ImmutableArray.Create("builtin:*", "mcp:*", "custom:*"), ImmutableArray[string].Empty)
        let surface = SessionToolComposition.Compose(if hasBuiltin { ImmutableArray.Create(original) } else { ImmutableArray[SessionTool].Empty },
            ImmutableArray.Create(mcp), external, policy, SessionToolSelection.Default)
        Assert.Equal(if hasBuiltin { SessionToolSource.Custom } else { SessionToolSource.Mcp }, Assert.Single(surface.Tools).Source)
    }

    @Fact
    public func AnOverrideExcludedByOneAllowlistDoesNotHideAnAllowedBuiltin() {
        let original = SessionTool("view", SessionToolSource.Builtin, JsonElement.Parse("{}"))
        let external = SessionToolComposition.External(JsonElement.Parse(
            "[{\"name\":\"view\",\"description\":\"external\",\"overridesBuiltInTool\":true}]"))
        let initial = SessionToolPolicy(ImmutableArray.Create("builtin:*", "custom:*"), ImmutableArray[string].Empty)
        let narrowed = initial.WarmResume(ImmutableArray.Create("builtin:view"), ImmutableArray[string].Empty).Policy
        let surface = SessionToolComposition.Compose(ImmutableArray.Create(original), ImmutableArray[SessionTool].Empty,
            external, narrowed, SessionToolSelection.Default)
        Assert.Equal(SessionToolSource.Builtin, Assert.Single(surface.Tools).Source)
    }
}
