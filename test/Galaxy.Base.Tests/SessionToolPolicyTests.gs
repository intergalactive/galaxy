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

    @Theory
    @InlineData("mcp:Tools", "mcp:tools", "mcp:tools/*")
    @InlineData("grep", "rg", "builtin:grep")
    public func WarmResumePreservesFlatOverlaps(liveEntry string, requested string, retained string) {
        let live = SessionToolPolicy(ImmutableArray.Create(liveEntry), ImmutableArray[string].Empty)
        let resumed = live.WarmResume(ImmutableArray.Create(requested), ImmutableArray[string].Empty)
        Assert.Equal(retained, Assert.Single(resumed.Policy.Available))
        Assert.Empty(resumed.DroppedAvailableTools)
        Assert.True(resumed.Policy.IsWithin(live))
        Assert.True(resumed.Policy.IsWithin(SessionToolPolicy(ImmutableArray.Create(requested), ImmutableArray[string].Empty)))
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
}
