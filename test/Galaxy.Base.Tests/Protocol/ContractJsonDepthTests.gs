package Galaxy.Base.Tests.Protocol

import Galaxy.Base.Protocol
import Galaxy.Contracts
import System
import System.Text.Json
import System.Text.Json.Nodes
import Xunit

// Generated contract helpers must accept JSON up to the wire nesting limit,
// not the System.Text.Json default depth of 64.
public class ContractJsonDepthTests {
    private const Depth int32 = 80

    private func Nested(depth int32) string -> String('[', depth) + "0" + String(']', depth)

    private func Deep() string -> Nested(Depth)

    private func Parse(text string) JsonElement ->
        JsonElement.Parse(text, JsonDocumentOptions{MaxDepth: Limits.MaxJsonNestingDepth + 1})

    @Fact
    public func ContractNestingLimitMatchesTheWireLimit() {
        Assert.Equal(Limits.MaxJsonNestingDepth, ContractWire.WireNestingLimit)
        Assert.Equal(Limits.MaxJsonNestingDepth, ContractWire.EventNestingLimit)
    }

    @Fact
    public func BindSessionKeepsDeepParams() {
        let bound = ContractWire.BindSession(Parse("{\"sessionId\":\"old\",\"deep\":${Deep()}}"), "s1")
        Assert.Equal("{\"sessionId\":\"s1\",\"deep\":${Deep()}}", bound.GetRawText())
    }

    @Fact
    public func BindSessionStillRejectsParamsBeyondTheWireLimit() {
        let tooDeep = Parse("{\"deep\":${Nested(Limits.MaxJsonNestingDepth)}}")
        let _ = Assert.ThrowsAny[JsonException](() -> { let _ = ContractWire.BindSession(tooDeep, "s1") })
    }

    @Fact
    public func PublicEventRecordStripsPrivateMembersBesideDeepData() {
        let record = Parse("{\"type\":\"x\",\"data\":${Deep()},\"__galaxyArchive\":true}")
        Assert.Equal("{\"type\":\"x\",\"data\":${Deep()}}", ContractWire.PublicEventRecord(record))
    }

    @Fact
    public func DataTransformReturnsUnchangedDeepData() {
        let raw = Parse("{\"deep\":${Deep()}}")
        Assert.Equal(raw.GetRawText(), EventDataTransform.Apply(raw, node -> node).GetRawText())
    }

    @Fact
    public func DataTransformEditsMembersBesideDeepData() {
        let raw = Parse("{\"deep\":${Deep()},\"n\":1}")
        let edited = EventDataTransform.Apply(raw, node -> {
            node!!.AsObject()["n"] = 2
            return node
        })
        Assert.Equal("{\"deep\":${Deep()},\"n\":2}", edited.GetRawText())
    }

    @Fact
    public func DeepDataNodesConvertToElements() {
        let node = JsonNode.Parse(Deep(), documentOptions: JsonDocumentOptions{MaxDepth: Limits.MaxJsonNestingDepth})
        Assert.Equal(Deep(), ContractWire.ToJsonElement(node).GetRawText())
    }

    @Fact
    public func RawMemberHelpersDefaultToTheWireLimit() {
        let raw = Parse("{\"data\":{},\"deep\":${Deep()}}")
        Assert.False(ContractValidation.HasDuplicateMembers(raw))
        Assert.Equal("{\"data\":${Deep()},\"deep\":${Deep()}}",
            ContractWire.ReplacePropertyRaw(raw, "data", Parse(Deep())).GetRawText())
    }
}
