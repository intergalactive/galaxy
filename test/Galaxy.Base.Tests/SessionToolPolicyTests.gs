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
}
