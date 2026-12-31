package Galaxy.SchemaGen.Tests

import Galaxy.Tools.SchemaGen
import Galaxy.Testing.Common
import System
import System.IO
import System.Text
import System.Text.Json
import System.Text.Json.Nodes
import Xunit

public class ReferenceProfileTests {
    @Theory
    @InlineData("{\"$$ref\":\"#/$$defs/Missing\"}", "$$ref", "SG023")
    @InlineData("{\"$$ref\":\"https://example.test/api.schema.json#/definitions/Target\"}", "$$ref", "SG026")
    @InlineData("{\"$$ref\":\"//example.test/api.schema.json#/definitions/Target\"}", "$$ref", "SG026")
    @InlineData("{\"$$ref\":\"./api.schema.json#/definitions/Target\"}", "$$ref", "SG026")
    @InlineData("{\"$$ref\":\"api.schema.json?x=1#/definitions/Target\"}", "$$ref", "SG026")
    @InlineData("{\"$$ref\":\"#/properties/Target\"}", "$$ref", "SG026")
    @InlineData("{\"$$ref\":\"#/definitions/Target/properties/name\"}", "$$ref", "SG026")
    @InlineData("{\"$$ref\":\"#Target\"}", "$$ref", "SG026")
    @InlineData("{\"$$ref\":\"\"}", "$$ref", "SG026")
    @InlineData("{\"$$ref\":false}", "$$ref", "SG003")
    @InlineData("{\"$$ref\":\"#/definitions/Missing\"}", "$$ref", "SG023")
    @InlineData("{\"$$ref\":\"api.schema.json#/definitions/Missing\"}", "$$ref", "SG023")
    @InlineData("{\"$$ref\":\"remote.schema.json#/definitions/Target\"}", "$$ref", "SG026")
    @InlineData("{\"$$ref\":\"lifecycle-diagnostics.schema.json#/definitions/Target\"}", "$$ref", "SG026")
    @InlineData("{\"$$id\":\"local\"}", "$$id", "SG026")
    @InlineData("{\"$$anchor\":\"local\"}", "$$anchor", "SG026")
    @InlineData("{\"$$recursiveRef\":\"#\"}", "$$recursiveRef", "SG026")
    @InlineData("{\"$$recursiveAnchor\":false}", "$$recursiveAnchor", "SG026")
    public func ChecksReferencesAtTheirAuthoredLocationInsideOpaqueSchemas(schema string, keyword string, code string) {
        using let fixture = SchemaFixture()
        let document = Read(fixture, "lifecycle-diagnostics.schema.json")
        document["definitions"]!!["Target"] = JsonNode.Parse("{\"type\":\"object\"}")
        document["definitions"]!!["Opaque"] = JsonNode.Parse(
            "{\"x-raw-json\":true,\"allOf\":[{\"properties\":{\"a/b~c\":$schema}}]}")
        Write(fixture, "lifecycle-diagnostics.schema.json", document)
        Assert.StartsWith("$code lifecycle-diagnostics.schema.json#/definitions/Opaque/allOf/0/properties/a~1b~0c/$keyword:",
            Assert.Single(SchemaLint.Check(fixture.Dir)), StringComparison.Ordinal)
    }

    @Theory
    @InlineData("A%FF", "A%FF", false)
    @InlineData("A%25FF", "A%FF", true)
    @InlineData("A%E2%82", "A%E2%82", false)
    @InlineData("A%ED%A0%80", "A%ED%A0%80", false)
    @InlineData("A%C0%AF", "A%C0%AF", false)
    @InlineData("caf%C3%A9%7E1", "café/", true)
    @InlineData("%F0%9F%9A%80", "🚀", true)
    public func ReferenceFragmentsRequireValidUtf8(token string, definition string, allowed bool) {
        using let fixture = SchemaFixture()
        let definitions = fixture.Api["definitions"]!!
        definitions[definition] = JsonNode.Parse("{\"type\":\"string\"}")
        definitions["Opaque"] = JsonNode.Parse("{\"x-raw-json\":true,\"$$ref\":\"#/definitions/$token\"}")
        fixture.Save()

        let errors = SchemaLint.Check(fixture.Dir)
        if allowed {
            Assert.Empty(errors)
        } else {
            Assert.StartsWith("SG026 api.schema.json#/definitions/Opaque/$$ref:", Assert.Single(errors), StringComparison.Ordinal)
        }
    }

    @Theory
    @InlineData("#/definitions/Target", true)
    @InlineData("api.schema.json#/definitions/Target", false)
    public func RemoteReferencesMustStayInTheRemoteDocument(reference string, allowed bool) {
        using let fixture = SchemaFixture()
        fixture.Api["definitions"]!!["Target"] = JsonNode.Parse("{\"type\":\"string\"}")
        fixture.Save()
        let document = JsonNode.Parse(
            "{\"$$schema\":\"https://json-schema.org/draft/2019-09/schema\",\"definitions\":{" +
            "\"Target\":{\"type\":\"string\"},\"Probe\":{\"$$ref\":\"$reference\"}}}")!!
        Write(fixture, "remote.schema.json", document)
        let errors = SchemaLint.Check(fixture.Dir)
        if allowed {
            Assert.Empty(errors)
        } else {
            Assert.StartsWith("SG026 remote.schema.json#/definitions/Probe/$$ref:", Assert.Single(errors), StringComparison.Ordinal)
        }
    }

    @Fact
    public func BundleDefinitionNamesMustBeUnique() {
        using let fixture = SchemaFixture()
        fixture.Api["definitions"]!!["SessionEvent"] = JsonNode.Parse("{\"type\":\"string\"}")
        fixture.Save()
        Assert.StartsWith("SG026 session-events.schema.json#/definitions/SessionEvent:",
            Assert.Single(SchemaLint.Check(fixture.Dir)), StringComparison.Ordinal)
    }

    @Theory
    @InlineData("$$defs", "definitions")
    @InlineData("definitions", "$$defs")
    public func BundleDefinitionNamesMustBeUniqueAcrossBothMaps(apiMap string, diagnosticsMap string) {
        using let fixture = SchemaFixture()
        if fixture.Api[apiMap] == nil { fixture.Api[apiMap] = JsonObject() }
        fixture.Api[apiMap]!!["Shared"] = JsonNode.Parse("{\"type\":\"string\"}")
        fixture.Save()
        let diagnostics = Read(fixture, "lifecycle-diagnostics.schema.json")
        if diagnostics[diagnosticsMap] == nil { diagnostics[diagnosticsMap] = JsonObject() }
        diagnostics[diagnosticsMap]!!["Shared"] = JsonNode.Parse("{\"type\":\"string\"}")
        Write(fixture, "lifecycle-diagnostics.schema.json", diagnostics)

        let error = Assert.Single(SchemaLint.Check(fixture.Dir))
        Assert.StartsWith("SG026 lifecycle-diagnostics.schema.json#/$diagnosticsMap/Shared:", error, StringComparison.Ordinal)
        Assert.Contains("api.schema.json#/$apiMap/Shared", error, StringComparison.Ordinal)
    }

    @Fact
    public func SharedEventEphemeralMustBeAuthoredInline() {
        using let fixture = SchemaFixture()
        fixture.Api["definitions"]!!["Flag"] = JsonNode.Parse("{\"type\":\"boolean\"}")
        fixture.Save()
        let file = "session-events.schema.json"
        let events = Read(fixture, file)
        events["definitions"]!!["SessionEventEnvelope"]!!["properties"]!!["ephemeral"] =
            JsonNode.Parse("{\"$$ref\":\"api.schema.json#/definitions/Flag\"}")
        Write(fixture, file, events)

        Assert.StartsWith("SG028 $file#/definitions/SessionEventEnvelope/properties/ephemeral/$$ref:",
            Assert.Single(SchemaLint.Check(fixture.Dir)), StringComparison.Ordinal)
    }

    @Theory
    @InlineData("costUsd", "{\"$$ref\":\"lifecycle-diagnostics.schema.json#/definitions/Amount\"}", "$$ref")
    @InlineData("maxSessionCostUsd", "{\"anyOf\":[{\"type\":\"null\"},{\"$$ref\":\"lifecycle-diagnostics.schema.json#/definitions/Amount\"}]}", "anyOf/1/$$ref")
    @InlineData("costUsd", "{\"$$ref\":\"#/definitions/LocalAmount\"}", "$$ref")
    @InlineData("state", "{\"$$ref\":\"#/definitions/LocalState\"}", "$$ref")
    public func SpecialScalarMembersMustNotUseWrappers(wire string, member string, pointer string) {
        using let fixture = SchemaFixture()
        let file = "lifecycle-diagnostics.schema.json"
        let diagnostics = Read(fixture, file)
        diagnostics["definitions"]!!["Amount"] = JsonNode.Parse("{\"type\":\"number\"}")
        diagnostics["definitions"]!!["State"] = JsonNode.Parse("{\"const\":\"ready\"}")
        Write(fixture, file, diagnostics)
        let definitions = fixture.Api["definitions"]!!
        definitions["LocalAmount"] = JsonNode.Parse("{\"type\":\"number\"}")
        definitions["LocalState"] = JsonNode.Parse("{\"$$ref\":\"lifecycle-diagnostics.schema.json#/definitions/State\"}")
        definitions["Special"] = JsonNode.Parse("{\"type\":\"object\",\"properties\":{\"$wire\":$member}}")
        fixture.Save()

        let error = Assert.Single(SchemaLint.Check(fixture.Dir))
        Assert.StartsWith("SG028 api.schema.json#/definitions/Special/properties/$wire/$pointer:", error, StringComparison.Ordinal)
        Assert.Contains("author '$wire' inline", error, StringComparison.Ordinal)
    }

    @Fact
    public func CrossDocumentReferencesReuseTheDefiningTypeAndPreserveAuthoredStrings() {
        using let fixture = SchemaFixture()
        let reference = "session-events.schema.json#/definitions/SessionEvent"
        let nullable = "session-events.schema.json#/definitions/MaybePayload"
        fixture.Api["definitions"]!!["EventBatch"] = JsonNode.Parse(
            "{\"type\":\"object\",\"required\":[\"maybe\"],\"properties\":{\"event\":{\"$$ref\":\"$reference\"}," +
            "\"events\":{\"type\":\"array\",\"items\":{\"$$ref\":\"$reference\"}}," +
            "\"maybe\":{\"$$ref\":\"$nullable\"}," +
            "\"opaque\":{\"x-raw-json\":true,\"$$ref\":\"lifecycle-diagnostics.schema.json#/definitions/A~1B~0%20C\"}}}")
        let diagnostics = Read(fixture, "lifecycle-diagnostics.schema.json")
        diagnostics["definitions"]!!["A/B~ C"] = JsonNode.Parse("{\"type\":\"string\"}")
        diagnostics["definitions"]!!["Alias"] = JsonNode.Parse("{\"x-raw-json\":true,\"$$ref\":\"api.schema.json#/definitions/EventBatch\"}")
        Write(fixture, "lifecycle-diagnostics.schema.json", diagnostics)
        let eventSchema = Read(fixture, "session-events.schema.json")
        eventSchema["definitions"]!!["MaybePayload"] = JsonNode.Parse(
            "{\"anyOf\":[{\"$$ref\":\"#/definitions/Payload\"},{\"type\":\"null\"}]}")
        eventSchema["definitions"]!!["Payload"] = JsonNode.Parse(
            "{\"type\":\"object\",\"properties\":{\"note\":{\"type\":\"string\"}}}")
        Write(fixture, "session-events.schema.json", eventSchema)
        let leaf = fixture.Leaf("server", "preview", "preview", "experimental", "server")
        leaf["result"] = JsonNode.Parse("{\"$$ref\":\"$reference\"}")
        let maybeLeaf = fixture.Leaf("server", "maybePreview", "maybePreview", "experimental", "server")
        maybeLeaf["result"] = JsonNode.Parse("{\"$$ref\":\"$nullable\"}")
        fixture.Api["definitions"]!!["MaybeEvent"] = JsonNode.Parse(
            "{\"anyOf\":[{\"$$ref\":\"$reference\"},{\"type\":\"null\"}]}")
        let aliasLeaf = fixture.Leaf("server", "aliasPreview", "aliasPreview", "experimental", "server")
        aliasLeaf["result"] = JsonNode.Parse("{\"$$ref\":\"#/definitions/MaybeEvent\"}")
        fixture.Save()

        Assert.Empty(SchemaLint.Check(fixture.Dir))
        let baseline = Path.Combine(RepoPaths.FindRepoRoot(), "schema")
        Assert.Empty(SchemaCompat.CheckDirectories(baseline, fixture.Dir, Array.Empty[string]()).Errors)
        let (files, errors) = ContractGenerator.GenerateFiles(fixture.Dir)
        Assert.Empty(errors)
        let generated = files!!
        let rpc = Encoding.UTF8.GetString(generated["RpcTypes.g.gs"])
        let events = Encoding.UTF8.GetString(generated["SessionEvents.g.gs"])
        Assert.Contains("public prop Event SessionEvent?", rpc, StringComparison.Ordinal)
        Assert.Contains("public prop Events List[SessionEvent]?", rpc, StringComparison.Ordinal)
        Assert.Contains("public prop Maybe MaybePayload?", rpc, StringComparison.Ordinal)
        Assert.Contains("public prop Opaque JsonElement", rpc, StringComparison.Ordinal)
        Assert.Contains("@JsonSerializable(typeof(SessionEvent))", rpc, StringComparison.Ordinal)
        let proxies = Encoding.UTF8.GetString(generated["RpcProxies.g.gs"])
        Assert.Contains("Task[SessionEvent]", proxies, StringComparison.Ordinal)
        Assert.Contains("Task[SessionEvent?]", proxies, StringComparison.Ordinal)
        Assert.Contains("Task[MaybePayload?]", proxies, StringComparison.Ordinal)
        Assert.DoesNotContain("class SessionEvent ", rpc, StringComparison.Ordinal)
        Assert.DoesNotContain("class MaybePreviewResult ", rpc, StringComparison.Ordinal)
        Assert.DoesNotContain("class AliasPreviewResult ", rpc, StringComparison.Ordinal)
        Assert.Contains("class SessionEvent ", events, StringComparison.Ordinal)
        Assert.Contains("class MaybePayload ", events, StringComparison.Ordinal)

        let output = Path.Combine(fixture.Dir, "bundle")
        Assert.Empty(SchemaBundle.Generate(fixture.Dir, "0.1.0", output))
        using let bundle = JsonDocument.Parse(File.ReadAllText(Path.Combine(output, "bundle.json")))
        Assert.Equal(reference, bundle.RootElement.GetProperty("api").GetProperty("definitions")
            .GetProperty("EventBatch").GetProperty("properties").GetProperty("event").GetProperty("$$ref").GetString())
    }

    private func Read(fixture SchemaFixture, file string) JsonNode ->
        JsonNode.Parse(File.ReadAllText(Path.Combine(fixture.Dir, file)))!!

    private func Write(fixture SchemaFixture, file string, document JsonNode) {
        File.WriteAllText(Path.Combine(fixture.Dir, file), document.ToJsonString())
    }
}
