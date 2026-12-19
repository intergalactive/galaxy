package Galaxy.SchemaGen.Tests

import Galaxy.Tools.SchemaGen
import System
import System.IO
import System.Linq
import System.Text.Json.Nodes
import Xunit

public class AuthoringProfileTests {
    private const EventBase string = "{\"$$ref\":\"#/definitions/SessionEventEnvelope\"}"
    private const AdmissionBranchDiagnostic string = "annotate the property, or give each enclosing union branch a non-null type"
    private const UnenforcedAdmissionDiagnostic string = "parameter admission does not enforce this annotation on every reachable path"

    @Theory
    @InlineData("\"description\":\"Untyped\"")
    @InlineData("\"type\":[\"string\",\"null\"],\"const\":\"preview\"")
    @InlineData("\"type\":[\"string\",\"null\"],\"if\":{\"type\":\"null\"},\"then\":false")
    public func AnnotatedReferencedBranchesMustDeclareANonNullType(assertion string) {
        using let fixture = SchemaFixture()
        fixture.Api["$$defs"] = JsonNode.Parse(
            "{\"OpaquePreview\":{\"x-raw-json\":true,\"x-stability\":\"experimental\"," + assertion + "}}")
        let leaf = fixture.Leaf("server", "session.choose", "session.choose", "experimental", "session")
        leaf["params"] = JsonNode.Parse("{\"type\":\"object\",\"properties\":{\"preview\":{\"anyOf\":[" +
            "{\"$$ref\":\"#/$$defs/OpaquePreview\"},{\"type\":\"null\"}]}}}")
        fixture.Save()
        Assert.Equal("SG028 api.schema.json#/server/session.choose/params/properties/preview/anyOf/0: $AdmissionBranchDiagnostic",
            Assert.Single(SchemaLint.Check(fixture.Dir)))
    }

    @Fact
    public func InlineFeatureAnnotationOnAnUntypedOpaqueBranchIsRejected() {
        using let fixture = SchemaFixture()
        let leaf = fixture.Leaf("server", "session.choose", "session.choose", "experimental", "session")
        leaf["params"] = JsonNode.Parse("{\"type\":\"object\",\"properties\":{\"preview\":{\"x-raw-json\":true,\"oneOf\":[" +
            "{\"not\":{\"type\":\"null\"},\"x-feature\":\"sessions\"},{\"type\":\"null\"}]}}}")
        fixture.Save()
        Assert.Equal("SG028 api.schema.json#/server/session.choose/params/properties/preview/oneOf/0: $AdmissionBranchDiagnostic",
            Assert.Single(SchemaLint.Check(fixture.Dir)))
    }

    @Theory
    @InlineData("null")
    @InlineData("object")
    public func NestedAnnotationsRequireNonNullTypesOnAllEnclosingArms(type string) {
        using let fixture = SchemaFixture()
        fixture.Api["$$defs"] = JsonNode.Parse(
            "{\"Wrapper\":{\"x-raw-json\":true,\"allOf\":[{\"oneOf\":[" +
            "{\"type\":\"$type\",\"x-feature\":\"sessions\"},{\"type\":\"string\"}]}]}}")
        let leaf = fixture.Leaf("server", "session.choose", "session.choose", "experimental", "session")
        leaf["params"] = JsonNode.Parse("{\"type\":\"object\",\"properties\":{\"preview\":{\"anyOf\":[" +
            "{\"$$ref\":\"#/$$defs/Wrapper\"},{\"type\":\"null\"}]}}}")
        fixture.Save()
        let errors = SchemaLint.Check(fixture.Dir)
        Assert.Contains("SG028 api.schema.json#/server/session.choose/params/properties/preview/anyOf/0: $AdmissionBranchDiagnostic",
            errors)
        if type == "null" {
            Assert.Equal(2, errors.Length)
            Assert.Contains("SG028 api.schema.json#/$$defs/Wrapper/allOf/0/oneOf/0: $AdmissionBranchDiagnostic", errors)
        } else {
            Assert.Single(errors)
        }
    }

    @Theory
    @InlineData("https://example.test/preview.json", false)
    @InlineData("preview.json", true)
    public func UnionArmsCannotReferenceInBundleResourceIds(id string, viaLocalTarget bool) {
        using let fixture = SchemaFixture()
        let defs = JsonNode.Parse(
            "{\"Preview\":{\"$$id\":\"$id\",\"x-raw-json\":true,\"type\":\"object\",\"x-stability\":\"experimental\"}}")!!
        fixture.Api["$$defs"] = defs
        let uriRef = "{\"$$ref\":\"$id\"}"
        if viaLocalTarget {
            defs["Wrapper"] = JsonNode.Parse("{\"x-raw-json\":true,\"allOf\":[$uriRef]}")
        }
        let arm = if viaLocalTarget { "{\"$$ref\":\"#/$$defs/Wrapper\"}" } else { uriRef }
        let leaf = fixture.Leaf("server", "session.choose", "session.choose", "experimental", "session")
        leaf["params"] = JsonNode.Parse("{\"type\":\"object\",\"properties\":{\"preview\":{\"x-raw-json\":true," +
            "\"anyOf\":[$arm,{\"type\":\"null\"}]}}}")
        fixture.Save()
        let path = if viaLocalTarget { "#/$$defs/Wrapper/allOf/0" }
            else { "#/server/session.choose/params/properties/preview/anyOf/0" }
        Assert.Equal("SG028 api.schema.json$path/$$ref: use a local fragment reference in union arms",
            Assert.Single(SchemaLint.Check(fixture.Dir)))
    }

    @Theory
    @InlineData("$$recursiveRef", "\"#/$$defs/Preview\"")
    @InlineData("$$dynamicRef", "\"#/$$defs/Preview\"")
    @InlineData("$$recursiveAnchor", "true")
    @InlineData("$$dynamicAnchor", "\"preview\"")
    public func UnionArmsRejectRecursiveAndDynamicKeywordsBehindLocalReferences(keyword string, value string) {
        using let fixture = SchemaFixture()
        fixture.Api["$$defs"] = JsonNode.Parse(
            "{\"Wrapper\":{\"x-raw-json\":true,\"allOf\":[{\"$keyword\":$value}]}," +
            "\"Preview\":{\"type\":\"object\"}}")
        let leaf = fixture.Leaf("server", "session.choose", "session.choose", "experimental", "session")
        leaf["params"] = JsonNode.Parse("{\"type\":\"object\",\"properties\":{\"preview\":{\"anyOf\":[" +
            "{\"$$ref\":\"#/$$defs/Wrapper\"},{\"type\":\"null\"}]}}}")
        fixture.Save()
        Assert.Equal("SG028 api.schema.json#/$$defs/Wrapper/allOf/0/$keyword: " +
            "recursive and dynamic references and anchors are not allowed in union arms",
            Assert.Single(SchemaLint.Check(fixture.Dir)))
    }

    @Fact
    public func RecursiveParamsCannotDropAnnotationsOnLaterIterations() {
        using let fixture = SchemaFixture()
        fixture.Api["definitions"]!!["PreviewNode"] = JsonNode.Parse(
            "{\"type\":\"object\",\"properties\":{\"next\":{\"$$ref\":\"#/definitions/PreviewNode\"}," +
            "\"preview\":{\"type\":\"boolean\",\"x-stability\":\"experimental\"}}}")
        let leaf = fixture.Leaf("server", "session.choose", "session.choose", "experimental", "session")
        leaf["params"] = JsonNode.Parse("{\"$$ref\":\"#/definitions/PreviewNode\"}")
        fixture.Save()
        Assert.Equal("SG028 api.schema.json#/definitions/PreviewNode/properties/preview/x-stability: $UnenforcedAdmissionDiagnostic",
            Assert.Single(SchemaLint.Check(fixture.Dir)))
    }

    @Fact
    public func ParameterDictionaryValuesCannotReferenceInBundleResourceIds() {
        using let fixture = SchemaFixture()
        fixture.Api["$$defs"] = JsonNode.Parse(
            "{\"Preview\":{\"$$id\":\"https://example.test/preview.json\",\"x-raw-json\":true,\"type\":\"string\",\"x-stability\":\"experimental\"}," +
            "\"Entries\":{\"type\":\"object\",\"x-raw-json\":true," +
            "\"additionalProperties\":{\"$$ref\":\"https://example.test/preview.json\"}}}")
        let leaf = fixture.Leaf("server", "session.choose", "session.choose", "experimental", "session")
        leaf["params"] = JsonNode.Parse(
            "{\"type\":\"object\",\"properties\":{\"entries\":{\"$$ref\":\"#/$$defs/Entries\"}}}")
        fixture.Save()
        Assert.Equal("SG028 api.schema.json#/$$defs/Entries/additionalProperties/$$ref: " +
            "use a local fragment reference in parameter admission", Assert.Single(SchemaLint.Check(fixture.Dir)))
    }

    @Fact
    public func AdditionalPropertyValuesCannotHideReferencedAdmissionAnnotations() {
        using let fixture = SchemaFixture()
        fixture.Api["definitions"]!!["PreviewValue"] = JsonNode.Parse("{\"type\":\"string\",\"x-feature\":\"sessions\"}")
        let leaf = fixture.Leaf("server", "session.choose", "session.choose", "experimental", "session")
        leaf["params"] = JsonNode.Parse("{\"type\":\"object\",\"properties\":{\"entries\":{\"type\":\"object\"," +
            "\"additionalProperties\":{\"$$ref\":\"#/definitions/PreviewValue\"}}}}")
        fixture.Save()
        Assert.Equal("SG028 api.schema.json#/definitions/PreviewValue/x-feature: $UnenforcedAdmissionDiagnostic",
            Assert.Single(SchemaLint.Check(fixture.Dir)))
    }

    @Fact
    public func PatternPropertiesCannotReuseAnAnnotationEmittedOnAnotherPath() {
        using let fixture = SchemaFixture()
        fixture.Api["$$defs"] = JsonNode.Parse(
            "{\"Preview\":{\"type\":\"string\",\"x-stability\":\"experimental\"}}")
        let leaf = fixture.Leaf("server", "session.choose", "session.choose", "experimental", "session")
        leaf["params"] = JsonNode.Parse("{\"type\":\"object\",\"x-raw-json\":true," +
            "\"properties\":{\"preview\":{\"$$ref\":\"#/$$defs/Preview\"}}," +
            "\"patternProperties\":{\"^preview-\":{\"$$ref\":\"#/$$defs/Preview\"}}}")
        fixture.Save()
        Assert.Equal("SG028 api.schema.json#/$$defs/Preview/x-stability: $UnenforcedAdmissionDiagnostic",
            Assert.Single(SchemaLint.Check(fixture.Dir)))
    }

    @Fact
    public func ConditionalParamsCannotHideAdmissionAnnotations() {
        using let fixture = SchemaFixture()
        let leaf = fixture.Leaf("server", "session.choose", "session.choose", "experimental", "session")
        leaf["params"] = JsonNode.Parse("{\"type\":\"object\",\"x-raw-json\":true," +
            "\"if\":{\"required\":[\"mode\"]},\"then\":{\"properties\":{\"preview\":{\"x-feature\":\"sessions\"}}}}")
        fixture.Save()
        Assert.Equal("SG028 api.schema.json#/server/session.choose/params/then/properties/preview/x-feature: " +
            UnenforcedAdmissionDiagnostic, Assert.Single(SchemaLint.Check(fixture.Dir)))
    }

    private func EnvelopeFixture(path string) JsonNode {
        let root = JsonNode.Parse(File.ReadAllText(path))!!
        let definitions = root["definitions"]!!.AsObject()
        for name in definitions.Select(entry -> entry.Key).ToArray() {
            if name is not "SessionEventEnvelope" and not "SessionEventWriterEnvelope" {
                let _ = definitions.Remove(name)
            }
        }
        return root
    }

    @Theory
    @InlineData("data", "{\"type\":\"object\",\"required\":[\"shared\"],\"properties\":{\"shared\":{\"type\":\"string\"}}}")
    @InlineData("traceId", "{\"type\":\"string\"}")
    public func RootMembersMustHaveAnEquivalentEventProjection(member string, schema string) {
        using let fixture = SchemaFixture()
        let path = Path.Combine(fixture.Dir, "session-events.schema.json")
        let root = EnvelopeFixture(path)
        let definitions = root["definitions"]!!
        definitions["SessionEvent"] = JsonNode.Parse("{\"oneOf\":[{\"$$ref\":\"#/definitions/Case\"}]}")
        definitions["Case"] = JsonNode.Parse("{\"type\":\"object\",\"stability\":\"experimental\",\"allOf\":[$EventBase]," +
            "\"properties\":{\"type\":{\"const\":\"fixture.notice\"},\"data\":{\"type\":\"object\",\"properties\":{\"notice\":{\"type\":\"string\"}}}}}")
        File.WriteAllText(path, root.ToJsonString())
        Assert.Empty(SchemaLint.Check(fixture.Dir))

        root["type"] = JsonValue.Create("object")
        root["required"] = JsonNode.Parse("[\"$member\"]")
        root["properties"] = JsonNode.Parse("{\"$member\":$schema}")
        File.WriteAllText(path, root.ToJsonString())
        Assert.StartsWith("SG028 session-events.schema.json#/properties/$member:",
            Assert.Single(SchemaLint.Check(fixture.Dir)), StringComparison.Ordinal)

        if member != "data" {
            let variant = definitions["Case"]!!
            variant["properties"]!![member] = JsonNode.Parse("{\"type\":\"integer\"}")
            variant["required"] = JsonNode.Parse("[\"$member\"]")
            File.WriteAllText(path, root.ToJsonString())
            Assert.StartsWith("SG028 session-events.schema.json#/properties/$member:",
                Assert.Single(SchemaLint.Check(fixture.Dir)), StringComparison.Ordinal)
            variant["properties"]!![member] = JsonNode.Parse(schema)
            File.WriteAllText(path, root.ToJsonString())
            Assert.Empty(SchemaLint.Check(fixture.Dir))

            root["additionalProperties"] = JsonValue.Create(true)
            File.WriteAllText(path, root.ToJsonString())
            Assert.StartsWith("SG028 session-events.schema.json#/additionalProperties:",
                Assert.Single(SchemaLint.Check(fixture.Dir)), StringComparison.Ordinal)
        }
    }

    @Fact
    public func RootDependenciesMustBeProjectedEvenWithoutUnconditionalRequirements() {
        using let fixture = SchemaFixture()
        let path = Path.Combine(fixture.Dir, "session-events.schema.json")
        let root = JsonNode.Parse(File.ReadAllText(path))!!
        root["type"] = JsonValue.Create("object")
        root["dependentRequired"] = JsonNode.Parse("{\"type\":[\"traceId\"]}")
        File.WriteAllText(path, root.ToJsonString())
        Assert.StartsWith("SG028 session-events.schema.json#/dependentRequired/type:",
            Assert.Single(SchemaLint.Check(fixture.Dir)), StringComparison.Ordinal)

        let envelope = root["definitions"]!!["SessionEventEnvelope"]!!
        envelope["additionalProperties"] = JsonValue.Create(true)
        File.WriteAllText(path, root.ToJsonString())
        Assert.Empty(SchemaLint.Check(fixture.Dir))

        root["dependentRequired"] = JsonNode.Parse("{\"type\":[\"galaxyArchive\"]}")
        File.WriteAllText(path, root.ToJsonString())
        Assert.StartsWith("SG028 session-events.schema.json#/dependentRequired/type:",
            Assert.Single(SchemaLint.Check(fixture.Dir)), StringComparison.Ordinal)

        let _ = envelope.AsObject().Remove("additionalProperties")
        root["dependentRequired"] = JsonNode.Parse("{\"type\":[\"agentId\"]}")
        File.WriteAllText(path, root.ToJsonString())
        Assert.Empty(SchemaLint.Check(fixture.Dir))
    }

    @Theory
    @InlineData("SessionResumeRecord")
    @InlineData("SessionEventEnvelope")
    public func VariantDependenciesRequirePublicExtensionKeys(extensionOwner string) {
        using let fixture = SchemaFixture()
        let path = Path.Combine(fixture.Dir, "session-events.schema.json")
        let root = JsonNode.Parse(File.ReadAllText(path))!!
        let definitions = root["definitions"]!!
        let variant = definitions["SessionResumeRecord"]!!
        definitions[extensionOwner]!!["additionalProperties"] = JsonValue.Create(true)
        variant["dependentRequired"] = JsonNode.Parse("{\"type\":[\"traceId\"]}")
        File.WriteAllText(path, root.ToJsonString())
        Assert.Empty(SchemaLint.Check(fixture.Dir))

        variant["dependentRequired"] = JsonNode.Parse("{\"type\":[\"galaxyArchive\"],\"__galaxyProbe\":[\"type\"]}")
        File.WriteAllText(path, root.ToJsonString())
        let errors = SchemaLint.Check(fixture.Dir)
        Assert.Equal(2, errors.Length)
        let pointer = "SG028 session-events.schema.json#/definitions/SessionResumeRecord/dependentRequired"
        Assert.Contains(errors, error -> error.StartsWith("$pointer/type:", StringComparison.Ordinal))
        Assert.Contains(errors, error -> error.StartsWith("$pointer/__galaxyProbe:", StringComparison.Ordinal))
    }

    @Theory
    @InlineData(false)
    @InlineData(true)
    public func LegacyEnvelopeDependenciesRequirePublicExtensions(composed bool) {
        using let fixture = SchemaFixture()
        let path = Path.Combine(fixture.Dir, "session-events.schema.json")
        let root = EnvelopeFixture(path)
        let definitions = root["definitions"]!!
        root["events"] = JsonNode.Parse(
            "{\"fixture.notice\":{\"type\":\"object\",\"stability\":\"experimental\",\"properties\":{\"id\":{\"type\":\"string\"}}," +
            "\"additionalProperties\":true,\"dependentRequired\":{\"id\":[\"galaxyArchive\"]}}}")
        let shared = if composed {
            definitions["Base"] = definitions["SessionEventEnvelope"]!!.DeepClone()
            definitions["SessionEventEnvelope"] = JsonNode.Parse(
                "{\"allOf\":[{\"$$ref\":\"#/definitions/Base\"},{\"type\":\"object\",\"properties\":{},\"additionalProperties\":true}]}")
            definitions["SessionEventEnvelope"]!!["allOf"]!![1]!!
        } else {
            let envelope = definitions["SessionEventEnvelope"]!!
            envelope["additionalProperties"] = JsonValue.Create(true)
            envelope
        }
        shared["dependentRequired"] = JsonNode.Parse("{\"type\":[\"traceId\"]}")
        File.WriteAllText(path, root.ToJsonString())
        Assert.Empty(ContractGenerator.Generate(fixture.Dir, Path.Combine(fixture.Dir, "generated")))

        shared["dependentRequired"] = JsonNode.Parse("{\"type\":[\"galaxyArchive\"]}")
        File.WriteAllText(path, root.ToJsonString())
        let suffix = if composed { "/allOf/1" } else { "" }
        Assert.StartsWith("SG028 session-events.schema.json#/definitions/SessionEventEnvelope$suffix/dependentRequired/type:",
            Assert.Single(SchemaLint.Check(fixture.Dir)), StringComparison.Ordinal)
    }

    @Fact
    public func EventRootChoiceDependenciesUseTheEnvelopeProjection() {
        using let fixture = SchemaFixture()
        let path = Path.Combine(fixture.Dir, "session-events.schema.json")
        let root = EnvelopeFixture(path)
        let definitions = root["definitions"]!!
        root["anyOf"] = JsonNode.Parse("[{\"$$ref\":\"#/definitions/OpaqueRecord\"},{\"type\":\"null\"}]")
        definitions["OpaqueRecord"] = JsonNode.Parse(
            "{\"x-raw-json\":true,\"type\":\"object\",\"allOf\":[{\"dependentRequired\":{\"type\":[\"galaxyArchive\"]}}]}")
        File.WriteAllText(path, root.ToJsonString())
        Assert.StartsWith("SG028 session-events.schema.json#/definitions/OpaqueRecord/allOf/0/dependentRequired/type:",
            Assert.Single(SchemaLint.Check(fixture.Dir)), StringComparison.Ordinal)
    }

    @Theory
    @InlineData("$$ref")
    @InlineData("$$recursiveRef")
    public func MissingLocalEventDependencyTargetsFailAllLintGates(keyword string) {
        using let fixture = SchemaFixture()
        let path = Path.Combine(fixture.Dir, "session-events.schema.json")
        let root = EnvelopeFixture(path)
        root["$$ref"] = JsonValue.Create("#/definitions/OpaqueRecord")
        root["definitions"]!!["OpaqueRecord"] = JsonNode.Parse(
            "{\"x-raw-json\":true,\"allOf\":[{\"$keyword\":\"#/definitions/Missing\"}]}")
        File.WriteAllText(path, root.ToJsonString())
        let expected = "SG023 session-events.schema.json#/definitions/OpaqueRecord/allOf/0/$keyword: " +
            "unresolved local schema reference '#/definitions/Missing'."
        let output = Path.Combine(fixture.Dir, "generated")
        Assert.Equal(expected, Assert.Single(SchemaLint.Check(fixture.Dir)))
        Assert.Equal(expected, Assert.Single(ContractGenerator.Generate(fixture.Dir, output)))
        Assert.Equal(expected, Assert.Single(SchemaBundle.Generate(fixture.Dir, "0.1.0", output)))
        Assert.False(Directory.Exists(output))
    }

    @Theory
    @InlineData(false)
    @InlineData(true)
    public func EventDependenciesFollowSiblingRecursiveRefsWithTheirDynamicAnchor(outerAnchor bool) {
        using let fixture = SchemaFixture()
        let path = Path.Combine(fixture.Dir, "session-events.schema.json")
        let root = EnvelopeFixture(path)
        root["$$ref"] = JsonValue.Create("#/definitions/OpaqueRecord")
        let opaque = JsonNode.Parse(
            "{\"x-raw-json\":true,\"$$id\":\"urn:outer\",\"$$ref\":\"#/$$defs/Inner/$$defs/Probe\"," +
            "\"$$defs\":{\"Inner\":{\"$$id\":\"urn:inner\",\"$$recursiveAnchor\":true," +
            "\"dependentRequired\":{\"type\":[\"galaxyArchive\"]},\"$$defs\":{\"Safe\":{\"type\":\"object\"}," +
            "\"Probe\":{\"$$ref\":\"#/$$defs/Safe\",\"$$recursiveRef\":\"#\"}}}}}")!!
        opaque["$$recursiveAnchor"] = JsonValue.Create(outerAnchor)
        root["definitions"]!!["OpaqueRecord"] = opaque
        File.WriteAllText(path, root.ToJsonString())

        let errors = SchemaLint.Check(fixture.Dir)
        if outerAnchor {
            Assert.Empty(errors)
        } else {
            Assert.StartsWith("SG028 session-events.schema.json#/definitions/OpaqueRecord/$$defs/Inner/dependentRequired/type:",
                Assert.Single(errors), StringComparison.Ordinal)
        }
    }

    @Theory
    @InlineData("server", "x-protocol-version")
    @InlineData("remoteGateway", "protocolVersion")
    public func RemoteRpcSchemasAreIndexedAndCheckedAtTheirPointers(group string, versionKey string) {
        using let fixture = SchemaFixture()
        let path = Path.Combine(fixture.Dir, "remote.schema.json")
        let leafPath = "$group/system/ping"
        let root = JsonNode.Parse("{\"$$schema\":\"https://json-schema.org/draft/2019-09/schema\"," +
            "\"$group\":{\"system\":{\"ping\":{\"rpcMethod\":\"system.ping\",\"params\":{\"$$ref\":\"#/$leafPath/result\"}," +
            "\"result\":{\"type\":\"object\",\"properties\":{\"count\":{\"type\":\"integer\"}}}}}}}")!!
        root[versionKey] = JsonValue.Create(2)
        File.WriteAllText(path, root.ToJsonString())
        Assert.Empty(SchemaLint.Check(fixture.Dir))

        let leaf = root[group]!!["system"]!!["ping"]!!
        let original = leaf["params"]!!.DeepClone()
        leaf["params"] = JsonNode.Parse("{\"type\":\"object\",\"not\":{\"required\":[\"count\"]}}")
        File.WriteAllText(path, root.ToJsonString())
        Assert.StartsWith("SG028 remote.schema.json#/$leafPath/params/not:",
            Assert.Single(SchemaLint.Check(fixture.Dir)), StringComparison.Ordinal)

        leaf["params"] = original
        leaf["result"]!!["properties"]!!["count"] = JsonNode.Parse("{\"type\":[\"integer\",\"number\"]}")
        File.WriteAllText(path, root.ToJsonString())
        Assert.StartsWith("SG028 remote.schema.json#/$leafPath/result/properties/count/type:",
            Assert.Single(SchemaLint.Check(fixture.Dir)), StringComparison.Ordinal)
    }

    @Fact
    public func EventDispatchRejectsBooleanTargetsAtTheUnionArm() {
        using let fixture = SchemaFixture()
        let path = Path.Combine(fixture.Dir, "session-events.schema.json")
        let root = EnvelopeFixture(path)
        let definitions = root["definitions"]!!
        definitions["SessionEvent"] = JsonNode.Parse("{\"oneOf\":[{\"$$ref\":\"#/definitions/Case\"}]}")
        definitions["Case"] = JsonValue.Create(true)
        File.WriteAllText(path, root.ToJsonString())
        Assert.Contains("SG028 session-events.schema.json#/definitions/SessionEvent/oneOf/0: union arms must reference object definitions.",
            SchemaLint.Check(fixture.Dir))
    }

    @Fact
    public func EventVariantMustInheritTheWireSchemaNotJustListRequiredNames() {
        using let fixture = SchemaFixture()
        let path = Path.Combine(fixture.Dir, "session-events.schema.json")
        let root = EnvelopeFixture(path)
        let definitions = root["definitions"]!!
        definitions["SessionEvent"] = JsonNode.Parse("{\"oneOf\":[{\"$$ref\":\"#/definitions/Case\"}]}")
        let variant = JsonNode.Parse("{\"type\":\"object\",\"stability\":\"experimental\"," +
            "\"required\":[\"id\",\"timestamp\",\"parentId\",\"type\",\"data\"]," +
            "\"properties\":{\"type\":{\"const\":\"fixture.notice\"},\"data\":{\"type\":\"object\"}}}")!!
        definitions["Case"] = variant
        File.WriteAllText(path, root.ToJsonString())
        let error = Assert.Single(SchemaLint.Check(fixture.Dir))
        Assert.StartsWith("SG028 session-events.schema.json#/definitions/Case:", error, StringComparison.Ordinal)
        Assert.Contains("compose SessionEventEnvelope", error, StringComparison.Ordinal)

        definitions["PretendEnvelope"] = JsonNode.Parse("{\"type\":\"object\"}")
        variant["allOf"] = JsonNode.Parse("[{\"$$ref\":\"#/definitions/PretendEnvelope\"}]")
        File.WriteAllText(path, root.ToJsonString())
        Assert.Equal(error, Assert.Single(SchemaLint.Check(fixture.Dir)))

        variant["allOf"] = JsonNode.Parse("[$EventBase]")
        let _ = variant.AsObject().Remove("required")
        File.WriteAllText(path, root.ToJsonString())
        Assert.Empty(SchemaLint.Check(fixture.Dir))

        variant["required"] = JsonNode.Parse("[\"undefined\"]")
        File.WriteAllText(path, root.ToJsonString())
        Assert.Contains("no inherited or own schema: undefined",
            Assert.Single(SchemaLint.Check(fixture.Dir)), StringComparison.Ordinal)

        definitions["SessionEventEnvelope"]!!["properties"]!!["agentId"] = JsonNode.Parse("{\"type\":\"string\"}")
        variant["required"] = JsonNode.Parse("[\"agentId\"]")
        File.WriteAllText(path, root.ToJsonString())
        Assert.StartsWith("SG028 session-events.schema.json#/definitions/Case/required/0: event variant cannot require optional shared envelope field 'agentId'",
            Assert.Single(SchemaLint.Check(fixture.Dir)), StringComparison.Ordinal)
    }

    @Fact
    public func DispatchEnvelopeMustRequireDataEvenWhenTheVariantDeclaresIt() {
        using let fixture = SchemaFixture()
        let path = Path.Combine(fixture.Dir, "session-events.schema.json")
        let root = EnvelopeFixture(path)
        let definitions = root["definitions"]!!
        let envelope = definitions["SessionEventEnvelope"]!!
        let required = envelope["required"]!!.DeepClone()
        envelope["required"] = JsonNode.Parse("[\"id\",\"timestamp\",\"parentId\",\"type\"]")
        definitions["SessionEvent"] = JsonNode.Parse("{\"oneOf\":[{\"$$ref\":\"#/definitions/Case\"}]}")
        definitions["Case"] = JsonNode.Parse("{\"type\":\"object\",\"stability\":\"experimental\",\"allOf\":[$EventBase]," +
            "\"properties\":{\"type\":{\"const\":\"fixture.notice\"},\"data\":{\"type\":\"object\"}}}")
        File.WriteAllText(path, root.ToJsonString())
        let error = Assert.Single(SchemaLint.Check(fixture.Dir))
        Assert.StartsWith("SG028 session-events.schema.json#/definitions/SessionEventEnvelope/required:", error, StringComparison.Ordinal)
        Assert.Contains("require 'data'", error, StringComparison.Ordinal)
        Assert.Contains(error, ContractGenerator.Generate(fixture.Dir, Path.Combine(fixture.Dir, "generated")))

        envelope["required"] = required
        File.WriteAllText(path, root.ToJsonString())
        Assert.Empty(SchemaLint.Check(fixture.Dir))
    }

    @Fact
    public func EventVariantMustMatchTheNestedResolvedWireType() {
        using let fixture = SchemaFixture()
        let path = Path.Combine(fixture.Dir, "session-events.schema.json")
        let root = EnvelopeFixture(path)
        let definitions = root["definitions"]!!
        definitions["Count"] = JsonNode.Parse("{\"type\":\"integer\"}")
        definitions["SessionEventEnvelope"]!!["properties"]!!["metrics"] =
            JsonNode.Parse("{\"type\":\"object\",\"properties\":{\"count\":{\"type\":\"integer\"},\"label\":{\"type\":\"string\"}}}")
        definitions["SessionEvent"] = JsonNode.Parse("{\"oneOf\":[{\"$$ref\":\"#/definitions/Case\"}]}")
        definitions["Case"] = JsonNode.Parse("{\"type\":\"object\",\"stability\":\"experimental\",\"allOf\":[$EventBase]," +
            "\"properties\":{\"type\":{\"const\":\"fixture.notice\"},\"data\":{\"type\":\"object\"}," +
            "\"metrics\":{\"type\":\"object\",\"properties\":{\"label\":{\"type\":\"string\"},\"count\":{\"type\":\"integer\",\"x-raw-json\":true}}}}}")
        File.WriteAllText(path, root.ToJsonString())
        Assert.StartsWith("SG028 session-events.schema.json#/definitions/Case/properties/metrics:",
            Assert.Single(SchemaLint.Check(fixture.Dir)), StringComparison.Ordinal)

        definitions["Case"]!!["properties"]!!["metrics"]!!["properties"]!!["count"] =
            JsonNode.Parse("{\"$$ref\":\"#/definitions/Count\"}")
        File.WriteAllText(path, root.ToJsonString())
        Assert.Contains("property also declared by the shared event envelope",
            Assert.Single(SchemaLint.Check(fixture.Dir)), StringComparison.Ordinal)
    }

    @Theory
    @InlineData("{\"properties\":{}}", "/properties")
    @InlineData("{\"required\":[]}", "/required")
    @InlineData("{\"additionalProperties\":false}", "/additionalProperties")
    @InlineData("{\"type\":\"object\",\"properties\":{\"id\":{\"type\":\"string\"}},\"additionalProperties\":{\"type\":\"integer\"}}", "/additionalProperties")
    @InlineData("{\"type\":\"integer\",\"const\":\"yes\"}", "/const")
    @InlineData("{\"const\":\"yes\",\"enum\":[\"yes\",\"no\"]}", "/const")
    @InlineData("{\"const\":false}", "/const")
    @InlineData("{\"enum\":[\"yes\",false]}", "/enum")
    @InlineData("{\"enum\":[\"yes\"],\"x-extensible-enum\":[\"yes\"]}", "/x-extensible-enum")
    @InlineData("{\"type\":[\"object\",\"null\"]}", "/type")
    @InlineData("{\"type\":[\"string\",\"integer\",\"null\"]}", "/type")
    @InlineData("{\"anyOf\":[{\"type\":\"integer\"},{\"type\":\"null\"}]}", "/anyOf")
    @InlineData("{\"anyOf\":[{\"$$ref\":\"#/definitions/Uuid\"},{\"type\":\"null\"}],\"type\":\"string\"}", "/type")
    @InlineData("{\"type\":\"string\",\"if\":{\"type\":\"string\"}}", "/if")
    @InlineData("{\"type\":\"string\",\"then\":{\"type\":\"string\"}}", "/then")
    @InlineData("{\"type\":\"string\",\"else\":{\"type\":\"string\"}}", "/else")
    @InlineData("{\"type\":\"string\",\"not\":{\"enum\":[\"yes\"]}}", "/not")
    @InlineData("{\"type\":\"object\",\"dependentSchemas\":{}}", "/dependentSchemas")
    @InlineData("{\"type\":\"object\",\"patternProperties\":{}}", "/patternProperties")
    @InlineData("{\"type\":\"object\",\"unevaluatedProperties\":false}", "/unevaluatedProperties")
    @InlineData("{\"type\":\"object\",\"x-raw-json\":false}", "/x-raw-json")
    @InlineData("{}", "")
    public func UnsupportedUnannotatedMembersReportTheEscapedLocation(json string, suffix string) {
        using let fixture = SchemaFixture()
        fixture.Api["definitions"]!!["wire/shape~"] = JsonNode.Parse(json)
        fixture.Save()
        let expected = "api.schema.json#/definitions/wire~1shape~0$suffix:"
        Assert.Contains(SchemaLint.Check(fixture.Dir), error -> error.Contains(expected, StringComparison.Ordinal))
    }

    @Theory
    @InlineData("api.schema.json", "kind", "const")
    @InlineData("session-events.schema.json", "type", "enum")
    public func DiscriminatedUnionRequiresOneUniqueDeclaredLiteral(file string, key string, literal string) {
        using let fixture = SchemaFixture()
        let path = Path.Combine(fixture.Dir, file)
        let root = if key == "kind" { JsonNode.Parse(File.ReadAllText(path))!! } else { EnvelopeFixture(path) }
        let definitions = root["definitions"]!!
        let owner = if key == "kind" { "Decision" } else { "SessionEvent" }
        let first = if literal == "const" { "\"const\":\"first\"" } else { "\"enum\":[\"first\"]" }
        let marker = if key == "kind" { "" } else { "\"stability\":\"experimental\"," }
        let required = if key == "type" { "" } else { "\"$key\"" }
        let baseArm = if key == "type" { EventBase } else { "{\"$$ref\":\"#/definitions/BaseCase\"}" }
        let firstData = if key == "type" { ",\"data\":{\"type\":\"object\"}" } else { "" }
        let secondBase = if key == "type" { "\"allOf\":[$EventBase]," } else { "" }
        if key == "kind" {
            definitions["BaseCase"] = JsonNode.Parse("{\"type\":\"object\",\"properties\":{\"data\":{\"type\":\"object\"}}}")
        }
        definitions["FirstCase"] = JsonNode.Parse("{$marker\"type\":\"object\",\"required\":[$required],\"allOf\":[" +
            "{\"type\":\"object\",\"properties\":{\"$key\":{$first,\"maxLength\":20}$firstData}}," +
            "$baseArm]}")
        definitions["SecondCase"] = JsonNode.Parse("{$marker\"type\":\"object\",\"required\":[$required],$secondBase" +
            "\"properties\":{\"$key\":{\"const\":\"second\"},\"data\":{\"type\":\"object\"}}}")
        definitions[owner] = JsonNode.Parse("{\"oneOf\":[{\"$$ref\":\"#/definitions/FirstCase\"},{\"$$ref\":\"#/definitions/SecondCase\"}]}")
        File.WriteAllText(path, root.ToJsonString())
        let errors = SchemaLint.Check(fixture.Dir)
        Assert.True(errors.Length == 0, string.Join("\n", errors))

        let output = Path.Combine(fixture.Dir, "generated")
        Assert.Empty(ContractGenerator.Generate(fixture.Dir, output))
        let generated = File.ReadAllText(Path.Combine(output, if key == "kind" { "RpcTypes.g.gs" } else { "SessionEvents.g.gs" }))
        Assert.Contains("case \"first\":", generated, StringComparison.Ordinal)
        if key == "type" { Assert.Contains("public let Data FirstData", generated, StringComparison.Ordinal) }

        let second = definitions["SecondCase"]!!["properties"]!!
        let pointer = "$file#/definitions/$owner/oneOf/1:"
        second[key] = JsonNode.Parse("{\"type\":\"string\"}")
        File.WriteAllText(path, root.ToJsonString())
        Assert.Contains(SchemaLint.Check(fixture.Dir), error -> error.Contains(pointer, StringComparison.Ordinal))
        second[key] = JsonNode.Parse("{\"const\":\"first\"}")
        File.WriteAllText(path, root.ToJsonString())
        let duplicate = Assert.Single(SchemaLint.Check(fixture.Dir))
        Assert.Contains(pointer, duplicate, StringComparison.Ordinal)
        Assert.Contains("duplicate", duplicate, StringComparison.Ordinal)
    }

    @Fact
    public func CompositionCannotRedeclareInheritedProperty() {
        using let fixture = SchemaFixture()
        fixture.Api["definitions"]!!["Base"] = JsonNode.Parse(
            "{\"type\":\"object\",\"properties\":{\"kind\":{\"const\":\"one\"}}}")
        fixture.Api["definitions"]!!["Variant"] = JsonNode.Parse(
            "{\"type\":\"object\",\"allOf\":[{\"$$ref\":\"#/definitions/Base\"}],\"properties\":{\"kind\":{\"const\":\"one\"}}}")
        fixture.Save()
        Assert.Contains("api.schema.json#/definitions/Variant/properties/kind:",
            Assert.Single(SchemaLint.Check(fixture.Dir)), StringComparison.Ordinal)
    }

    @Fact
    public func MapCompositionCannotSelectOneOfTwoTypedValueSchemas() {
        using let fixture = SchemaFixture()
        let definitions = fixture.Api["definitions"]!!
        definitions["BaseMap"] = JsonNode.Parse("{\"type\":\"object\",\"additionalProperties\":" +
            "{\"type\":\"object\",\"required\":[\"a\"],\"properties\":{\"a\":{\"type\":\"string\"}}}}")
        definitions["DerivedMap"] = JsonNode.Parse("{\"allOf\":[{\"$$ref\":\"#/definitions/BaseMap\"}," +
            "{\"type\":\"object\",\"properties\":{},\"additionalProperties\":" +
            "{\"type\":\"object\",\"required\":[\"b\"],\"properties\":{\"b\":{\"type\":\"string\"}}}}]}")
        fixture.Save()
        Assert.StartsWith("SG028 api.schema.json#/definitions/DerivedMap/allOf/1/additionalProperties:",
            Assert.Single(SchemaLint.Check(fixture.Dir)), StringComparison.Ordinal)

        definitions["DerivedMap"]!!["allOf"]!![1]!!["additionalProperties"] = JsonValue.Create(true)
        fixture.Save()
        Assert.Empty(SchemaLint.Check(fixture.Dir))
    }

    @Theory
    @InlineData("\"required\":[\"other\"]", "/required/0", false)
    @InlineData("\"dependentRequired\":{\"id\":[\"other\"]}", "/dependentRequired/id", false)
    @InlineData("\"dependentRequired\":{\"id\":[\"other\"]}", "/dependentRequired/id", true)
    public func RequiredObjectMemberNeedsAPropertyOrExtensionData(requirement string, pointer string, alias bool) {
        using let fixture = SchemaFixture()
        let definitions = fixture.Api["definitions"]!!
        let schema = "\"type\":\"object\",\"properties\":{\"id\":{\"type\":\"string\"}}"
        let record = JsonNode.Parse(if alias { "{$schema}" } else { "{$schema,$requirement}" })!!
        definitions["Record"] = record
        let name = if alias { "RecordAlias" } else { "Record" }
        if alias {
            definitions[name] = JsonNode.Parse("{\"$$ref\":\"#/definitions/Record\",$requirement}")
        }
        fixture.Save()
        Assert.StartsWith("SG028 api.schema.json#/definitions/$name$pointer:",
            Assert.Single(SchemaLint.Check(fixture.Dir)), StringComparison.Ordinal)

        record["additionalProperties"] = JsonValue.Create(true)
        fixture.Save()
        Assert.Empty(SchemaLint.Check(fixture.Dir))
    }

    @Fact
    public func DependentRequiredMustBeDeclaredOnUnionVariantsNotTheirAlias() {
        using let fixture = SchemaFixture()
        let definitions = fixture.Api["definitions"]!!
        definitions["Choice"] = JsonNode.Parse("{\"type\":\"object\",\"oneOf\":[{\"$$ref\":\"#/definitions/First\"},{\"$$ref\":\"#/definitions/Second\"}]}")
        definitions["First"] = JsonNode.Parse("{\"type\":\"object\",\"required\":[\"kind\"]," +
            "\"properties\":{\"kind\":{\"const\":\"first\"},\"detail\":{\"type\":\"string\"}}}")
        definitions["Second"] = JsonNode.Parse("{\"type\":\"object\",\"required\":[\"kind\"],\"properties\":{\"kind\":{\"const\":\"second\"}}}")
        let alias = JsonNode.Parse("{\"$$ref\":\"#/definitions/Choice\",\"dependentRequired\":{\"kind\":[\"detail\"]}}")!!.AsObject()
        definitions["ChoiceAlias"] = alias
        fixture.Save()
        Assert.StartsWith("SG028 api.schema.json#/definitions/ChoiceAlias/dependentRequired:",
            Assert.Single(SchemaLint.Check(fixture.Dir)), StringComparison.Ordinal)

        let _ = alias.Remove("dependentRequired")
        fixture.Save()
        Assert.Empty(SchemaLint.Check(fixture.Dir))
    }

    @Fact
    public func NamedFieldsRequireExplicitlyOpaqueExtraValuesEvenThroughComposition() {
        using let fixture = SchemaFixture()
        let definitions = fixture.Api["definitions"]!!
        definitions["Counters"] = JsonNode.Parse("{\"type\":\"object\",\"additionalProperties\":{\"type\":\"integer\"}}")
        definitions["NamedCounters"] = JsonNode.Parse("{\"type\":\"object\",\"allOf\":[{\"$$ref\":\"#/definitions/Counters\"}]," +
            "\"properties\":{\"id\":{\"type\":\"integer\"}}}")
        fixture.Save()
        Assert.StartsWith("SG028 api.schema.json#/definitions/Counters/additionalProperties:",
            Assert.Single(SchemaLint.Check(fixture.Dir)), StringComparison.Ordinal)
        definitions["Counters"]!!["additionalProperties"]!!["x-raw-json"] = JsonValue.Create(true)
        fixture.Save()
        Assert.Empty(SchemaLint.Check(fixture.Dir))
    }

    @Theory
    @InlineData("type", "{\"type\":\"integer\"}")
    @InlineData("data", "{\"type\":\"string\"}")
    public func EnvelopeMemberDiagnosticsUseTheAuthoredPointer(member string, schema string) {
        using let fixture = SchemaFixture()
        let path = Path.Combine(fixture.Dir, "session-events.schema.json")
        let root = EnvelopeFixture(path)
        let definitions = root["definitions"]!!
        definitions["ActualEnvelope"] = definitions["SessionEventEnvelope"]!!.DeepClone()
        definitions["SessionEventEnvelope"] = JsonNode.Parse("{\"$$ref\":\"#/definitions/ActualEnvelope\"}")
        definitions["ActualEnvelope"]!!["properties"]!![member] = JsonNode.Parse(schema)
        File.WriteAllText(path, root.ToJsonString())
        Assert.StartsWith("SG028 session-events.schema.json#/definitions/ActualEnvelope/properties/$member:",
            Assert.Single(SchemaLint.Check(fixture.Dir)), StringComparison.Ordinal)
    }

    @Fact
    public func ValueConstraintsAndNullableMembersStayTyped() {
        using let fixture = SchemaFixture()
        fixture.Api["definitions"]!!["Record"] = JsonNode.Parse(
            "{\"type\":\"object\",\"properties\":{\"x\":{\"type\":[\"number\",\"null\"],\"minimum\":0,\"format\":\"decimal\"}," +
            "\"link\":{\"anyOf\":[{\"type\":\"null\"},{\"$$ref\":\"#/definitions/JsonRpcError\"}],\"description\":\"optional link\"}," +
            "\"mode\":{\"enum\":[\"small\",\"large\"],\"x-extensible-enum\":[\"small\",\"large\"]}," +
            "\"count\":{\"type\":\"integer\",\"maximum\":10},\"tag\":{\"enum\":[\"fixed\"],\"pattern\":\"^fixed$$\"}}}")
        fixture.Save()
        let output = Path.Combine(fixture.Dir, "generated")
        Assert.Empty(ContractGenerator.Generate(fixture.Dir, output))
        let generated = File.ReadAllText(Path.Combine(output, "RpcTypes.g.gs"))
        Assert.Contains("public let Value float64?", generated, StringComparison.Ordinal)
        Assert.Contains("public let Value JsonRpcError?", generated, StringComparison.Ordinal)
        Assert.Contains("public const Small string", generated, StringComparison.Ordinal)
        Assert.Contains("public prop Count int64?", generated, StringComparison.Ordinal)
        Assert.Contains("public prop Tag string?", generated, StringComparison.Ordinal)
    }

    @Theory
    @InlineData("{\"x-raw-json\":true,\"type\":\"object\",\"properties\":{\"hidden\":{\"type\":\"string\"}}}", "/properties/hidden")
    @InlineData("{\"anyOf\":[{\"$$ref\":\"#/definitions/Uuid\"},{\"type\":\"null\"}]}", "/anyOf/1")
    public func ReferenceCannotUseNonemittableSubschema(target string, suffix string) {
        using let fixture = SchemaFixture()
        fixture.Api["definitions"]!!["Target"] = JsonNode.Parse(target)
        fixture.Api["definitions"]!!["Ref"] = JsonNode.Parse("{\"$$ref\":\"#/definitions/Target$suffix\"}")
        fixture.Save()
        Assert.StartsWith("SG026 api.schema.json#/definitions/Ref/$$ref:",
            Assert.Single(SchemaLint.Check(fixture.Dir)), StringComparison.Ordinal)
    }

    @Theory
    @InlineData("remote.schema.json")
    @InlineData("lifecycle-diagnostics.schema.json")
    public func GenerationStopsBeforeWritingIfAnyDocumentFailsLint(file string) {
        using let fixture = SchemaFixture()
        File.WriteAllText(Path.Combine(fixture.Dir, file), "{\"$$schema\":\"https://json-schema.org/draft/2019-09/schema\"," +
            "\"definitions\":{\"Bad\":{\"oneOf\":[{\"type\":\"string\"},{\"type\":\"integer\"}]}}}")
        let errors = SchemaLint.Check(fixture.Dir)
        Assert.Contains(errors, error -> error.Contains("$file#/definitions/Bad/oneOf/0:", StringComparison.Ordinal))
        let output = Path.Combine(fixture.Dir, "generated")
        Assert.Equal(errors.AsEnumerable(), ContractGenerator.Generate(fixture.Dir, output).AsEnumerable())
        Assert.False(Directory.Exists(output))
    }
}
