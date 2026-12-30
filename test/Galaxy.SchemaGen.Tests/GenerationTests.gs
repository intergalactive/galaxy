package Galaxy.SchemaGen.Tests

import Galaxy.Contracts
import Galaxy.Testing.Common
import Galaxy.Tools.SchemaGen
import System
import System.Collections.Generic
import System.IO
import System.Linq
import System.Text.Json
import System.Text.Json.Nodes
import System.Threading.Tasks
import Xunit

public class GenerationTests {
    private let fixture string = Path.Combine(RepoPaths.FindRepoRoot(), "test", "Fixtures", "GeneratedContracts")

    @Theory
    @InlineData("false")
    @InlineData("{\"enabled\":false}")
    public func SessionCreateParamsRoundTripsInfiniteSessions(option string) {
        let parameters = SessionCreateParams()
        parameters.AvailableTools = List[string]()
        parameters.InfiniteSessions = JsonElement.Parse(option)
        let wire = JsonSerializer.SerializeToElement(parameters, RpcJsonContext.Default.SessionCreateParams)
        Assert.Equal(option, wire.GetProperty("infiniteSessions").GetRawText())
        let replayed = JsonSerializer.Deserialize(wire, RpcJsonContext.Default.SessionCreateParams)!!
        Assert.Equal(option, replayed.InfiniteSessions.GetRawText())
    }

    @Fact
    public func SessionCreateParamsSerializeContextTierAndStreamingOptions() {
        let parameters = SessionCreateParams()
        parameters.AvailableTools = List[string]()
        parameters.ContextTier = SessionCreateParamsContextTier("long_context")
        parameters.Streaming = true
        parameters.IncludeSubAgentStreamingEvents = false
        let wire = JsonSerializer.SerializeToElement(parameters, RpcJsonContext.Default.SessionCreateParams)
        Assert.Equal("long_context", wire.GetProperty("contextTier").GetString())
        Assert.True(wire.GetProperty("streaming").GetBoolean())
        Assert.False(wire.GetProperty("includeSubAgentStreamingEvents").GetBoolean())
    }

    @Fact
    public func NativeAdmissionMetadataIncludesAnnotatedReferencedUnionMembers() {
        using let schema = SchemaFixture()
        AddApiDefinitions(schema,
            "{\"Normal\":{\"type\":\"object\",\"required\":[\"kind\"],\"properties\":{\"kind\":{\"const\":\"normal\"}}}," +
            "\"Preview\":{\"type\":\"object\",\"required\":[\"kind\"],\"x-stability\":\"experimental\",\"x-feature\":\"sessions\"," +
            "\"properties\":{\"kind\":{\"const\":\"preview\"}}}}")
        let leaf = schema.Leaf("server", "session.choose", "session.choose", "experimental", "session")
        leaf["params"] = JsonNode.Parse("{\"type\":\"object\",\"properties\":{\"options\":{\"oneOf\":[" +
            "{\"$$ref\":\"#/definitions/Normal\"},{\"$$ref\":\"#/definitions/Preview\"}]}}}")
        schema.Save()
        let output = Path.Combine(schema.Dir, "generated")
        Assert.Empty(ContractGenerator.Generate(schema.Dir, output))
        let router = File.ReadAllText(Path.Combine(output, "NativeRouter.g.gs"))
        Assert.Contains("NativeParamRule(nil, false, \"kind\", \"preview\"", router, StringComparison.Ordinal)
        Assert.Contains("NativeParamRule(nil, false, nil, nil, true, \"sessions\")", router, StringComparison.Ordinal)
        Assert.DoesNotContain("NativeParamRule(nil, false, \"kind\", \"normal\"", router, StringComparison.Ordinal)
    }

    @Theory
    @InlineData("preview", true)
    @InlineData("normal", false)
    public func NativeAdmissionDiscriminatorMustDistinguishAllArms(value string, succeeds bool) {
        using let schema = SchemaFixture()
        let leaf = schema.Leaf("server", "session.choose", "session.choose", "experimental", "session")
        leaf["params"] = JsonNode.Parse("{\"type\":\"object\",\"properties\":{\"options\":{\"x-raw-json\":true,\"anyOf\":[" +
            "{\"type\":\"object\",\"required\":[\"category\",\"mode\"],\"properties\":{\"category\":{\"const\":\"shared\"},\"mode\":{\"const\":\"normal\"}}}," +
            "{\"type\":\"object\",\"required\":[\"category\",\"mode\"],\"x-stability\":\"experimental\"," +
            "\"properties\":{\"category\":{\"const\":\"shared\"}},\"allOf\":[{\"properties\":{\"mode\":{\"const\":\"$value\"}}}]}]}}}")
        schema.Save()
        let output = Path.Combine(schema.Dir, "generated")
        let errors = ContractGenerator.Generate(schema.Dir, output)
        if succeeds {
            Assert.Empty(errors)
            let router = File.ReadAllText(Path.Combine(output, "NativeRouter.g.gs"))
            Assert.Contains("NativeParamRule(nil, false, \"mode\", \"preview\", true", router, StringComparison.Ordinal)
            Assert.DoesNotContain("NativeParamRule(nil, false, \"category\", \"shared\"", router, StringComparison.Ordinal)
        } else {
            Assert.Contains("parameter admission requires a unique required string discriminator", Assert.Single(errors), StringComparison.Ordinal)
        }
    }

    @Fact
    public func NativeAdmissionSkipsAnEmptyObjectDiscriminator() {
        using let schema = SchemaFixture()
        let leaf = schema.Leaf("server", "session.choose", "session.choose", "experimental", "session")
        leaf["params"] = JsonNode.Parse("{\"type\":\"object\",\"properties\":{\"options\":{\"x-raw-json\":true,\"anyOf\":[" +
            "{\"type\":\"object\",\"required\":[\"\",\"mode\"],\"properties\":{\"\":{\"const\":\"normal\"},\"mode\":{\"const\":\"normal\"}}}," +
            "{\"type\":\"object\",\"required\":[\"\",\"mode\"],\"x-stability\":\"experimental\"," +
            "\"properties\":{\"\":{\"const\":\"preview\"},\"mode\":{\"const\":\"preview\"}}}]}}}")
        schema.Save()
        let output = Path.Combine(schema.Dir, "generated")
        Assert.Empty(ContractGenerator.Generate(schema.Dir, output))
        let router = File.ReadAllText(Path.Combine(output, "NativeRouter.g.gs"))
        Assert.Contains("NativeParamRule(nil, false, \"mode\", \"preview\", true", router, StringComparison.Ordinal)
    }

    @Fact
    public func NativeAdmissionMetadataDistinguishesNullableReferencesFromSeparateNullArms() {
        using let schema = SchemaFixture()
        AddApiDefinitions(schema, "{\"NullablePreview\":{\"type\":[\"string\",\"null\"],\"x-stability\":\"experimental\"}," +
            "\"PreviewAlias\":{\"$$ref\":\"#/definitions/NullablePreview\"}}")
        AddApiDefinitions(schema, "{\"PreviewText\":{\"type\":\"string\",\"x-stability\":\"experimental\"}}")
        let leaf = schema.Leaf("server", "session.choose", "session.choose", "experimental", "session")
        leaf["params"] = JsonNode.Parse("{\"type\":\"object\",\"properties\":{" +
            "\"nullablePreview\":{\"$$ref\":\"#/definitions/PreviewAlias\"}," +
            "\"optionalPreview\":{\"anyOf\":[{\"$$ref\":\"#/definitions/PreviewText\"},{\"type\":\"null\"}]}}}")
        schema.Save()
        let output = Path.Combine(schema.Dir, "generated")
        Assert.Empty(ContractGenerator.Generate(schema.Dir, output))
        let router = File.ReadAllText(Path.Combine(output, "NativeRouter.g.gs"))
        Assert.Contains("NativeParamRule(\"nullablePreview\", false, nil, nil, false, nil, []NativeParamRule{" +
            "NativeParamRule(nil, false, nil, nil, false, nil, []NativeParamRule{" +
            "NativeParamRule(nil, false, nil, nil, true, nil)})})", router, StringComparison.Ordinal)
        Assert.Contains("NativeParamRule(\"optionalPreview\", false, nil, nil, false, nil, []NativeParamRule{" +
            "NativeParamRule(nil, false, nil, nil, false, nil, []NativeParamRule{" +
            "NativeParamRule(nil, false, nil, nil, true, nil)}, branchMatch: NativeParamBranchMatch.NonNull)})",
            router, StringComparison.Ordinal)
    }

    @Theory
    @InlineData("{\"type\":\"null\"}")
    @InlineData("{\"$$ref\":\"#/definitions/NullType\"}")
    @InlineData("{\"$$ref\":\"#/definitions/NullConst\"}")
    @InlineData("{\"$$ref\":\"#/definitions/NullEnum\"}")
    @InlineData("{\"$$ref\":\"#/definitions/NullChain\"}")
    public func NativeAdmissionTreatsAliasedNullOnlyArmsLikeInlineNull(nullArm string) {
        let router = GenerateOptionalPreview(nullArm)
        Assert.Contains("NativeParamRule(\"optionalPreview\", false, nil, nil, false, nil, []NativeParamRule{" +
            "NativeParamRule(nil, false, nil, nil, false, nil, []NativeParamRule{" +
            "NativeParamRule(nil, false, nil, nil, true, nil)}, branchMatch: NativeParamBranchMatch.NonNull)})",
            router, StringComparison.Ordinal)
    }

    @Theory
    @InlineData("{\"$$ref\":\"#/definitions/NullableText\"}")
    @InlineData("{\"$$ref\":\"#/definitions/NullLoop\"}")
    public func NativeAdmissionCountsAliasesThatAdmitNonNullValuesAsArms(arm string) {
        let errors = GenerateOptionalPreviewErrors(arm)
        Assert.Contains("parameter admission requires a unique required string discriminator", Assert.Single(errors), StringComparison.Ordinal)
    }

    private func GenerateOptionalPreview(nullArm string) string {
        using let schema = OptionalPreviewSchema(nullArm)
        let output = Path.Combine(schema.Dir, "generated")
        Assert.Empty(ContractGenerator.Generate(schema.Dir, output))
        return File.ReadAllText(Path.Combine(output, "NativeRouter.g.gs"))
    }

    private func GenerateOptionalPreviewErrors(arm string) IReadOnlyList[string] {
        using let schema = OptionalPreviewSchema(arm)
        return ContractGenerator.Generate(schema.Dir, Path.Combine(schema.Dir, "generated"))
    }

    private func OptionalPreviewSchema(otherArm string) SchemaFixture {
        let schema = SchemaFixture()
        // Null-only definitions and alias chains are outside the typed profile, so they are opaque here.
        AddApiDefinitions(schema, "{\"PreviewText\":{\"type\":\"string\",\"x-stability\":\"experimental\"}," +
            "\"NullType\":{\"x-raw-json\":true,\"type\":\"null\"}," +
            "\"NullConst\":{\"x-raw-json\":true,\"const\":null},\"NullEnum\":{\"x-raw-json\":true,\"enum\":[null]}," +
            "\"NullChain\":{\"x-raw-json\":true,\"$$ref\":\"#/definitions/NullLink\"}," +
            "\"NullLink\":{\"x-raw-json\":true,\"$$ref\":\"#/definitions/NullType\"}," +
            "\"NullableText\":{\"x-raw-json\":true,\"enum\":[null,\"text\"]}," +
            "\"NullLoop\":{\"x-raw-json\":true,\"anyOf\":[{\"type\":\"null\"},{\"$$ref\":\"#/definitions/NullLoop\"}]}}")
        let leaf = schema.Leaf("server", "session.choose", "session.choose", "experimental", "session")
        leaf["params"] = JsonNode.Parse("{\"type\":\"object\",\"properties\":{" +
            "\"optionalPreview\":{\"x-raw-json\":true,\"anyOf\":[{\"$$ref\":\"#/definitions/PreviewText\"},$otherArm]}}}")
        schema.Save()
        return schema
    }

    @Fact
    public func NativeAdmissionMetadataUsesExplicitOpaqueBranchTypeDespiteOtherAssertions() {
        using let schema = SchemaFixture()
        AddApiDefinitions(schema,
            "{\"OpaquePreview\":{\"x-raw-json\":true,\"x-stability\":\"experimental\",\"type\":\"object\"," +
            "\"allOf\":[{\"not\":{\"type\":\"null\"}}]}}")
        let leaf = schema.Leaf("server", "session.choose", "session.choose", "experimental", "session")
        leaf["params"] = JsonNode.Parse("{\"type\":\"object\",\"properties\":{" +
            "\"opaquePreview\":{\"anyOf\":[{\"$$ref\":\"#/definitions/OpaquePreview\"},{\"type\":\"null\"}]}}}")
        schema.Save()
        let output = Path.Combine(schema.Dir, "generated")
        Assert.Empty(ContractGenerator.Generate(schema.Dir, output))
        let router = File.ReadAllText(Path.Combine(output, "NativeRouter.g.gs"))
        Assert.Contains("NativeParamRule(\"opaquePreview\", false, nil, nil, false, nil, []NativeParamRule{" +
            "NativeParamRule(nil, false, nil, nil, false, nil, []NativeParamRule{" +
            "NativeParamRule(nil, false, nil, nil, true, nil)}, branchMatch: NativeParamBranchMatch.NonNull)})",
            router, StringComparison.Ordinal)
        let dto = File.ReadAllText(Path.Combine(output, "RpcTypes.g.gs"))
        Assert.Contains("public prop OpaquePreview JsonElement", dto, StringComparison.Ordinal)
    }

    @Fact
    public func NativeAdmissionSkipsAnnotationFreeSharedReferenceLayers() {
        using let schema = SchemaFixture()
        let layers = 30
        let definitions = JsonObject()
        var layer = 0
        while layer < layers {
            let next = "#/definitions/AdmissionLayer${layer + 1}"
            definitions["AdmissionLayer$layer"] = JsonNode.Parse("{\"type\":\"object\",\"properties\":{" +
                "\"left\":{\"$$ref\":\"$next\"},\"right\":{\"$$ref\":\"$next\"}}}")
            layer++
        }
        definitions["AdmissionLayer$layers"] = JsonNode.Parse("{\"type\":\"string\"}")
        AddApiDefinitions(schema, definitions.ToJsonString())
        let leaf = schema.Leaf("server", "session.choose", "session.choose", "experimental", "session")
        leaf["params"] = JsonNode.Parse("{\"type\":\"object\",\"properties\":{\"root\":{\"$$ref\":\"#/definitions/AdmissionLayer0\"}}}")
        schema.Save()
        let output = Path.Combine(schema.Dir, "generated")
        // Expanding each shared reference per path would take 2^30 visits; a linear walk takes milliseconds.
        let generation = Task.Run(() -> ContractGenerator.Generate(schema.Dir, output))
        Assert.True(generation.Wait(TimeSpan.FromSeconds(60)), "generation did not finish within 60 seconds")
        Assert.Empty(generation.Result)
        let router = File.ReadAllText(Path.Combine(output, "NativeRouter.g.gs"))
        let route = Assert.Single(router.Split('\n'), line -> line.Contains("NativeContractRoute(\"session.choose\"", StringComparison.Ordinal))
        Assert.DoesNotContain("NativeParamRule", route, StringComparison.Ordinal)
    }

    @Fact
    public func NativeAdmissionExpandsAnnotatedSharedReferencesOnEveryPath() {
        using let schema = SchemaFixture()
        AddApiDefinitions(schema,
            "{\"SharedPreview\":{\"type\":\"string\",\"x-stability\":\"experimental\",\"x-feature\":\"sessions\"}," +
            "\"SharedPlain\":{\"type\":\"object\",\"properties\":{\"again\":{\"$$ref\":\"#/definitions/SharedPlain\"}," +
            "\"text\":{\"$$ref\":\"#/definitions/SharedText\"},\"more\":{\"$$ref\":\"#/definitions/SharedText\"}}}," +
            "\"SharedText\":{\"type\":\"string\"}," +
            "\"SharedPair\":{\"type\":\"object\",\"properties\":{\"left\":{\"$$ref\":\"#/definitions/SharedPreview\"}," +
            "\"plain\":{\"$$ref\":\"#/definitions/SharedPlain\"},\"right\":{\"$$ref\":\"#/definitions/SharedPreview\"}}}}")
        let leaf = schema.Leaf("server", "session.choose", "session.choose", "experimental", "session")
        leaf["params"] = JsonNode.Parse("{\"type\":\"object\",\"properties\":{" +
            "\"first\":{\"$$ref\":\"#/definitions/SharedPair\"},\"second\":{\"$$ref\":\"#/definitions/SharedPair\"}," +
            "\"list\":{\"type\":\"array\",\"items\":{\"$$ref\":\"#/definitions/SharedPair\"}}," +
            "\"plain\":{\"$$ref\":\"#/definitions/SharedPlain\"}}}")
        schema.Save()
        let output = Path.Combine(schema.Dir, "generated")
        Assert.Empty(ContractGenerator.Generate(schema.Dir, output))
        let router = File.ReadAllText(Path.Combine(output, "NativeRouter.g.gs"))
        let preview = "NativeParamRule(nil, false, nil, nil, true, \"sessions\")"
        let pair = "NativeParamRule(nil, false, nil, nil, false, nil, []NativeParamRule{" +
            "NativeParamRule(\"left\", false, nil, nil, false, nil, []NativeParamRule{$preview}), " +
            "NativeParamRule(\"right\", false, nil, nil, false, nil, []NativeParamRule{$preview})})"
        let expected = ", []NativeParamRule{NativeParamRule(nil, false, nil, nil, false, nil, []NativeParamRule{" +
            "NativeParamRule(\"first\", false, nil, nil, false, nil, []NativeParamRule{$pair}), " +
            "NativeParamRule(\"second\", false, nil, nil, false, nil, []NativeParamRule{$pair}), " +
            "NativeParamRule(\"list\", false, nil, nil, false, nil, []NativeParamRule{" +
            "NativeParamRule(nil, true, nil, nil, false, nil, []NativeParamRule{$pair})})})}),"
        let route = Assert.Single(router.Split('\n'), line -> line.Contains("NativeContractRoute(\"session.choose\"", StringComparison.Ordinal))
        Assert.EndsWith(expected, route, StringComparison.Ordinal)
    }

    @Fact
    public func ExplicitRawMembersIgnoreEvenRecognizableInnerTypes() {
        using let schema = SchemaFixture()
        AddApiDefinitions(schema,
            "{\"Opaque\":{\"x-raw-json\":true,\"type\":\"object\",\"properties\":{\"shadow\":" +
            "{\"$$ref\":\"lifecycle-diagnostics.schema.json#/definitions/LifecycleDiagnostic\"}}," +
            "\"if\":{\"properties\":{\"shadow\":{\"const\":\"tag\"}}},\"then\":{\"not\":{\"type\":\"number\"}}}," +
            "\"Holder\":{\"type\":\"object\",\"properties\":{\"direct\":{\"x-raw-json\":true,\"type\":\"string\",\"const\":\"before\"}," +
            "\"alias\":{\"$$ref\":\"#/definitions/Opaque\"},\"items\":{\"type\":\"array\",\"items\":{\"x-raw-json\":true}}}}}"
        )
        let leaf = schema.Leaf("server", "session.choose", "session.choose", "experimental", "session")
        leaf["result"] = JsonNode.Parse("{\"$$ref\":\"#/definitions/Holder\"}")
        schema.Save()
        let output = Path.Combine(schema.Dir, "generated")
        Assert.Empty(ContractGenerator.Generate(schema.Dir, output))
        let emitted = File.ReadAllText(Path.Combine(output, "RpcTypes.g.gs"))
        Assert.Contains("public prop Direct JsonElement", emitted, StringComparison.Ordinal)
        Assert.Contains("public prop Alias JsonElement", emitted, StringComparison.Ordinal)
        Assert.Contains("List[JsonElement]", emitted, StringComparison.Ordinal)
        Assert.DoesNotContain("Shadow", emitted, StringComparison.Ordinal)
        Assert.DoesNotContain("\"before\"", emitted, StringComparison.Ordinal)
    }

    @Fact
    public func OpaqueEventDefinitionUsesOnlyBoundaryVisibility() {
        using let schema = SchemaFixture()
        let path = Path.Combine(schema.Dir, "session-events.schema.json")
        let root = JsonNode.Parse(File.ReadAllText(path))!!
        root["definitions"]!!["OpaqueEvent"] = JsonNode.Parse(
            "{\"x-raw-json\":true,\"$$ref\":\"#/definitions/PrivateOpaqueEvent\",\"allOf\":[{\"visibility\":\"internal\"}]}")
        root["definitions"]!!["PrivateOpaqueEvent"] = JsonNode.Parse("{\"x-raw-json\":true,\"visibility\":\"internal\"}")
        File.WriteAllText(path, root.ToJsonString())
        let output = Path.Combine(schema.Dir, "generated")
        Assert.Empty(ContractGenerator.Generate(schema.Dir, output))
        let emitted = File.ReadAllText(Path.Combine(output, "SessionEvents.g.gs"))
        Assert.Contains("public partial class OpaqueEvent {", emitted, StringComparison.Ordinal)
        Assert.DoesNotContain("class PrivateOpaqueEvent", emitted, StringComparison.Ordinal)
    }

    @Fact
    public func EnumConstantsKeepDistinctWireValuesWhenNamesCollide() {
        using let schema = SchemaFixture()
        schema.Api["definitions"]!!["Mode"] = JsonNode.Parse("{\"enum\":[\"foo-bar\",\"foo.bar\",\"foo_bar\"]}")
        schema.Save()
        let output = Path.Combine(schema.Dir, "generated")
        Assert.Empty(ContractGenerator.Generate(schema.Dir, output))
        let emitted = File.ReadAllText(Path.Combine(output, "RpcTypes.g.gs"))
        Assert.Contains("public const FooBar string = \"foo-bar\"", emitted, StringComparison.Ordinal)
        Assert.Contains("public const FooBar2 string = \"foo.bar\"", emitted, StringComparison.Ordinal)
        Assert.Contains("public const FooBar3 string = \"foo_bar\"", emitted, StringComparison.Ordinal)
    }

    @Fact
    public func ExtensibleEnumCanExposeOneExplicitConstant() {
        using let schema = SchemaFixture()
        schema.Api["definitions"]!!["Mode"] = JsonNode.Parse("{\"enum\":[\"one\",\"two\"],\"x-extensible-enum\":[\"one\"]}")
        schema.Save()
        let output = Path.Combine(schema.Dir, "generated")
        Assert.Empty(ContractGenerator.Generate(schema.Dir, output))
        let emitted = File.ReadAllText(Path.Combine(output, "RpcTypes.g.gs"))
        Assert.Contains("public const One string = \"one\"", emitted, StringComparison.Ordinal)
        Assert.DoesNotContain("public const Two string = \"two\"", emitted, StringComparison.Ordinal)
    }

    @Fact
    public func ProductionContextsSerializeEmbeddedContractTypes() {
        let rpc = RpcJsonContext.Default
        let error = JsonSerializer.Deserialize("{\"code\":-32020,\"message\":\"preview\",\"data\":null}", rpc.JsonRpcError)!!
        Assert.Equal(JsonValueKind.Null, error.Data.ValueKind)
        Assert.Equal("{\"code\":-32020,\"message\":\"preview\",\"data\":null}", JsonSerializer.Serialize(error, rpc.JsonRpcError))
        for (wire, kind) in [](string, JsonValueKind){
            ("null", JsonValueKind.Null), ("9007199254740993.25", JsonValueKind.Number), ("\"request-7\"", JsonValueKind.String)
        } {
            let id = JsonSerializer.Deserialize(wire, rpc.RequestId)!!
            Assert.Equal(kind, id.Value.ValueKind)
            Assert.Equal(wire, JsonSerializer.Serialize(id, rpc.RequestId))
        }
        let events = SessionEventsJsonContext.Default
        let json = "{\"type\":\"future\",\"data\":null,\"id\":\"x\",\"timestamp\":\"t\",\"parentId\":null}"
        let unknown = Assert.IsType[UnknownSessionEvent](JsonSerializer.Deserialize(json, events.SessionEvent))
        Assert.Equal(JsonValueKind.Null, unknown.RawData.ValueKind)
        Assert.Equal(json, JsonSerializer.Serialize[SessionEvent](unknown, events.SessionEvent))
    }

    @Fact
    public func SendContractsDecodeAndPreserveExplicitNullMode() {
        let rpc = RpcJsonContext.Default
        let single = JsonSerializer.Deserialize("{\"sessionId\":\"s\",\"prompt\":\"\",\"mode\":null}", rpc.SendRequest)!!
        let batch = JsonSerializer.Deserialize("{\"sessionId\":\"s\",\"messages\":[],\"mode\":null}", rpc.SendMessagesRequest)!!
        Assert.Equal(JsonValueKind.Null, JsonSerializer.SerializeToElement(single, rpc.SendRequest).GetProperty("mode").ValueKind)
        Assert.Equal(JsonValueKind.Null, JsonSerializer.SerializeToElement(batch, rpc.SendMessagesRequest).GetProperty("mode").ValueKind)
    }

    @Fact
    public func BatchContractRoundTripsTurnControls() {
        let rpc = RpcJsonContext.Default
        let json = "{\"sessionId\":\"s\",\"messages\":[{\"prompt\":\"\",\"source\":\"autopilot-objective\"}]," +
            "\"mode\":\"enqueue\",\"prepend\":true,\"agentMode\":\"plan\",\"requestHeaders\":{\"x-turn\":\"first\"}," +
            "\"responseFormat\":{\"type\":\"json_schema\",\"jsonSchema\":false},\"reasoningEffort\":\"max\"," +
            "\"traceparent\":\"parent\",\"tracestate\":\"state\",\"clientTurnId\":\"turn\",\"wait\":true}"
        let batch = JsonSerializer.Deserialize(json, rpc.SendMessagesRequest)!!
        Assert.True(JsonElement.DeepEquals(JsonElement.Parse(json), JsonSerializer.SerializeToElement(batch, rpc.SendMessagesRequest)))
    }

    @Fact
    public func HostEventProjectionCertifiesPairingAssertionsAndRawPayload() {
        using let schema = SchemaFixture()
        let parameters = schema.Api["clientGlobal"]!!["host.event"]!!["params"]!!
        let pairing = parameters["allOf"]!![0]!!["then"]!!["properties"]!!["payload"]!!
        pairing["description"] = JsonValue.Create("Pairing request data.")
        let kinds = parameters["properties"]!!["kind"]!!["enum"]!!.AsArray()
        kinds.Add(JsonValue.Create("ordinary_event"))
        schema.Save()
        Assert.Empty(ContractGenerator.GenerateFiles(schema.Dir).Item2)
        kinds.Add(JsonValue.Create("ordinary_event"))
        schema.Save()
        let duplicateKind = Assert.Single(ContractGenerator.GenerateFiles(schema.Dir).Item2)
        Assert.Contains("api.schema.json#/clientGlobal/host.event/params/properties/kind/enum", duplicateKind)
        kinds.RemoveAt(kinds.Count - 1)
        let required = pairing["required"]!!.DeepClone()
        pairing["required"] = JsonNode.Parse("[\"pairingId\"]")
        schema.Save()
        let error = Assert.Single(ContractGenerator.GenerateFiles(schema.Dir).Item2)
        Assert.Contains("api.schema.json#/clientGlobal/host.event/params/allOf", error)
        pairing["required"] = required
        let special = Assert.Single(kinds.Where(kind -> kind!!.GetValue[string]() == "remote_pairing_request"))
        let _ = kinds.Remove(special)
        schema.Save()
        let missingKind = Assert.Single(ContractGenerator.GenerateFiles(schema.Dir).Item2)
        Assert.Contains("api.schema.json#/clientGlobal/host.event/params/properties/kind/enum", missingKind)
    }

    @Fact
    public func RawHostEventHandlerUsesTheOutgoingKindMetadataForSharedWireNames() {
        using let schema = SchemaFixture()
        let _ = schema.Leaf("server", "host.event", "host.event", "experimental", "host")
        schema.Save()
        let (files, errors) = ContractGenerator.GenerateFiles(schema.Dir)
        Assert.Empty(errors)
        let handlers = System.Text.Encoding.UTF8.GetString(files!!["ClientHandlers.g.gs"])
        Assert.Contains("transport.RegisterRaw(\"host.event\"", handlers)
        Assert.Contains("JsonSerializer.Deserialize(kind, RpcJsonContext.Default.Outgoing_HostEvent_ParamsKind)", handlers)
    }

    @Fact
    public func ASessionHostEventMethodDoesNotUseTheGlobalPayloadProjection() {
        using let schema = SchemaFixture()
        let leaf = schema.Api["clientGlobal"]!!["host.event"]!!.DeepClone()
        let _ = schema.Api["clientGlobal"]!!.AsObject().Remove("host.event")
        leaf["params"] = JsonNode.Parse(
            "{\"type\":\"object\",\"required\":[\"sessionId\"],\"properties\":{\"sessionId\":{\"type\":\"string\"}}}")
        schema.Api["clientSession"]!!["host.event"] = leaf
        schema.Save()
        let (files, errors) = ContractGenerator.GenerateFiles(schema.Dir)
        Assert.Empty(errors)
        let handlers = System.Text.Encoding.UTF8.GetString(files!!["ClientHandlers.g.gs"])
        Assert.Contains("transport.Register(\"host.event\", sessionId,", handlers)
        Assert.DoesNotContain("RegisterRaw(\"host.event\"", handlers)
    }

    @Fact
    public func SameDirectionWireDuplicatesRemainInvalid() {
        using let schema = SchemaFixture()
        let _ = schema.Leaf("server", "session.choose", "session.choose", "experimental", "session")
        let _ = schema.Leaf("session", "choose", "session.choose", "experimental", "session")
        schema.Save()
        let output = Path.Combine(schema.Dir, "generated")
        let error = Assert.Single(ContractGenerator.Generate(schema.Dir, output))
        Assert.StartsWith("SG005", error, StringComparison.Ordinal)
        Assert.Contains("duplicate wire method 'session.choose' in this direction", error, StringComparison.Ordinal)
        Assert.False(Directory.Exists(output))
    }

    @Fact
    public func SharedWireNameKeepsScopeAndDeclarationsInBothDirections() {
        using let temp = TestTempDirectory("shared-wire")
        let output = temp.ChildPath("generated")
        Assert.Empty(ContractGenerator.Generate(Path.Combine(fixture, "schema"), output))
        let tables = File.ReadAllText(Path.Combine(output, "ContractTables.g.gs"))
        Assert.Contains("(\"settings.read\", true), ContractRoute(\"server\",", tables, StringComparison.Ordinal)
        Assert.Contains("(\"settings.read\", false), ContractRoute(\"clientGlobal\",", tables, StringComparison.Ordinal)
        let declarations = File.ReadAllText(Path.Combine(output, "RpcTypes.g.gs"))
        Assert.Contains("public partial class SettingsReadParams {", declarations, StringComparison.Ordinal)
        Assert.Contains("public partial class Outgoing_SettingsRead_Params {", declarations, StringComparison.Ordinal)
        Assert.Contains("public partial class OutgoingSettingsReadParams {", declarations, StringComparison.Ordinal)
        Assert.Contains("public partial class SettingsReadResult {", declarations, StringComparison.Ordinal)
        Assert.Contains("public partial class Outgoing_SettingsRead_Result {", declarations, StringComparison.Ordinal)
        Assert.Contains("public partial class OutgoingSettingsReadResult {", declarations, StringComparison.Ordinal)
    }

    @Theory
    @InlineData("my-group.one", "my_group.two", "IMyGroupHandler")
    @InlineData("probe", "probe.probe", "IProbeHandler.ProbeAsync")
    public func HandlerIdentifiersMustBeUnique(first string, second string, symbol string) {
        using let schema = SchemaFixture()
        for method in []string{first, second} {
            let _ = schema.Leaf("clientGlobal", method, method, "experimental", method.Split('.')[0])
        }
        schema.Save()
        let error = Assert.Single(ContractGenerator.Generate(schema.Dir, Path.Combine(schema.Dir, "generated")))
        Assert.StartsWith("SG024:", error, StringComparison.Ordinal)
        Assert.Contains(symbol, error, StringComparison.Ordinal)
    }

    @Theory
    @InlineData("{\"Foo\":{\"type\":\"string\"},\"FooConverter\":{\"type\":\"object\"}}", "FooConverter")
    @InlineData("{\"FooConverter\":{\"type\":\"object\"},\"Foo\":{\"type\":\"string\"}}", "FooConverter")
    @InlineData("{\"UnknownSessionEvent\":{\"type\":\"object\"}}", "UnknownSessionEvent")
    @InlineData("{\"SessionEventConverter\":{\"type\":\"object\"}}", "SessionEventConverter")
    @InlineData("{\"RpcJsonContext\":{\"type\":\"object\"}}", "RpcJsonContext")
    @InlineData("{\"JsonElement\":{\"type\":\"string\"}}", "JsonElement")
    @InlineData("{\"Value\":{\"type\":\"string\"}}", "Value.Value")
    @InlineData("{\"OptionalMoney\":{\"type\":\"object\"}}", "OptionalMoney")
    @InlineData("{\"ContractRouterTable\":{\"type\":\"object\"}}", "ContractRouterTable")
    @InlineData("{\"NativeParamBranchMatch\":{\"type\":\"object\"}}", "NativeParamBranchMatch")
    @InlineData("{\"NativeParamRule\":{\"type\":\"object\"}}", "NativeParamRule")
    @InlineData("{\"SessionEventBuilder\":{\"type\":\"object\"}}", "SessionEventBuilder")
    @InlineData("{\"SessionEventRecordValidator\":{\"type\":\"object\"}}", "SessionEventRecordValidator")
    @InlineData("{\"SessionEventPayloadStatus\":{\"type\":\"object\"}}", "SessionEventPayloadStatus")
    @InlineData("{\"SessionEventValidationResult\":{\"type\":\"object\"}}", "SessionEventValidationResult")
    public func EmittedHelperNamesCannotCollide(definitions string, symbol string) {
        using let schema = SchemaFixture()
        AddApiDefinitions(schema, definitions)
        schema.Save()
        let output = Path.Combine(schema.Dir, "generated")
        let error = Assert.Single(ContractGenerator.Generate(schema.Dir, output))
        Assert.StartsWith("SG024:", error, StringComparison.Ordinal)
        Assert.Contains(symbol, error, StringComparison.Ordinal)
        Assert.False(Directory.Exists(output))
    }

    @Fact
    public func NormalizedEventValidatorNamesCannotCollide() {
        using let schema = SchemaFixture()
        let path = Path.Combine(schema.Dir, "session-events.schema.json")
        let root = JsonNode.Parse(File.ReadAllText(path))!!.AsObject()
        let definitions = root["definitions"]!!.AsObject()
        let branches = definitions["SessionEvent"]!!["oneOf"]!!.AsArray()
        for (name, tag) in [](string, string){("DashRecord", "test.foo-bar"), ("UnderscoreRecord", "test.foo_bar")} {
            definitions[name] = JsonNode.Parse(
                "{\"type\":\"object\",\"stability\":\"experimental\",\"allOf\":[{\"$$ref\":\"#/definitions/SessionEventEnvelope\"}]," +
                "\"properties\":{\"type\":{\"type\":\"string\",\"const\":\"$tag\"},\"data\":{\"type\":\"object\"}}}"
            )
            branches.Add(JsonNode.Parse("{\"$$ref\":\"#/definitions/$name\"}"))
        }
        File.WriteAllText(path, root.ToJsonString())
        let output = Path.Combine(schema.Dir, "generated")
        let error = Assert.Single(ContractGenerator.Generate(schema.Dir, output))
        Assert.Equal("SG024: Event types 'test.foo-bar' and 'test.foo_bar' generate the same validator 'ValidateEvent_TestFooBar'.", error)
        Assert.False(Directory.Exists(output))
    }

    @Fact
    public func EventWriterNamesRejectCollisionsBeforeEmittingCode() {
        using let schema = SchemaFixture()
        AddEventWriterProbe(schema, "{\"type\":\"object\",\"properties\":{\"validateRequiredAssigned\":{\"type\":\"string\"}}}", "{}")
        let output = Path.Combine(schema.Dir, "generated")
        let error = Assert.Single(ContractGenerator.Generate(schema.Dir, output))
        Assert.StartsWith("SG024:", error, StringComparison.Ordinal)
        Assert.Contains("Duplicate generated member 'ProbePayload.ValidateRequiredAssigned'", error, StringComparison.Ordinal)
        Assert.False(Directory.Exists(output))
    }

    @Fact
    public func EventPayloadCannotReferenceARecordDefinition() {
        using let schema = SchemaFixture()
        let path = Path.Combine(schema.Dir, "session-events.schema.json")
        let root = JsonNode.Parse(File.ReadAllText(path))!!.AsObject()
        root["definitions"]!!["SessionInfoData"]!!["properties"]!!["previousStart"] =
            JsonNode.Parse("{\"$$ref\":\"#/definitions/SessionStartRecord\"}")
        File.WriteAllText(path, root.ToJsonString())
        let output = Path.Combine(schema.Dir, "generated")
        let error = Assert.Single(ContractGenerator.Generate(schema.Dir, output))
        Assert.Equal("SG024: Event 'session.info' payload at 'data.previousStart' references event record '#/definitions/SessionStartRecord', which is not a payload type.", error)
        Assert.False(Directory.Exists(output))
    }

    @Fact
    public func GenerationCannotReferenceAnUnemittedNamedType() {
        using let schema = SchemaFixture()
        let path = Path.Combine(schema.Dir, "session-events.schema.json")
        let root = JsonNode.Parse(File.ReadAllText(path))!!.AsObject()
        root["definitions"]!!["Probe"] = JsonNode.Parse(
            "{\"type\":\"object\",\"properties\":{\"record\":{\"$$ref\":\"#/definitions/SessionStartRecord\"}}}"
        )
        File.WriteAllText(path, root.ToJsonString())
        let output = Path.Combine(schema.Dir, "generated")
        let error = Assert.Single(ContractGenerator.Generate(schema.Dir, output))
        Assert.Equal("SG024: 'SessionEventsJsonContext' references generated type 'SessionStartRecord', but no declaration was emitted.", error)
        Assert.False(Directory.Exists(output))
    }

    @Fact
    public func EventBuilderRejectsTypesWithoutAssignmentTraversal() {
        using let schema = SchemaFixture()
        AddEventWriterProbe(schema,
            "{\"type\":\"object\",\"properties\":{\"record\":{\"$$ref\":\"#/definitions/SessionEventEnvelope\"}}}", "{}")
        let output = Path.Combine(schema.Dir, "generated")
        let expected = "SG024: Required-assignment checks cannot traverse emitted type 'SessionEventEnvelope'."
        Assert.Equal(expected, Assert.Single(SchemaLint.Check(schema.Dir)))
        let error = Assert.Single(ContractGenerator.Generate(schema.Dir, output))
        Assert.Equal(expected, error)
        Assert.False(Directory.Exists(output))
        let bundle = Path.Combine(schema.Dir, "bundle")
        Assert.Equal(expected, Assert.Single(SchemaBundle.Generate(schema.Dir, "0.1.0", bundle)))
        Assert.False(Directory.Exists(bundle))
    }

    @Theory
    @InlineData("{\"type\":\"object\",\"oneOf\":[{\"$$ref\":\"#/definitions/ProbeFirst\"},{\"$$ref\":\"#/definitions/ProbeSecond\"}]}", "data")
    @InlineData("{\"type\":\"object\",\"properties\":{\"items\":{\"type\":\"array\",\"items\":{\"type\":\"object\",\"additionalProperties\":{\"$$ref\":\"#/definitions/ProbeChoice\"}}}}}", "data.items[].*")
    public func EventWriterRejectsKindUnionsAtAnyPayloadDepth(payload string, diagnosticPath string) {
        using let schema = SchemaFixture()
        AddEventWriterProbe(schema, payload,
            "{\"ProbeChoice\":{\"type\":\"object\",\"oneOf\":[{\"$$ref\":\"#/definitions/ProbeFirst\"},{\"$$ref\":\"#/definitions/ProbeSecond\"}]}," +
            "\"ProbeFirst\":{\"type\":\"object\",\"required\":[\"kind\",\"amount\"],\"properties\":{\"kind\":{\"const\":\"first\"},\"amount\":{\"type\":\"integer\"}}}," +
            "\"ProbeSecond\":{\"type\":\"object\",\"required\":[\"kind\"],\"properties\":{\"kind\":{\"const\":\"second\"}}}}"
        )
        let output = Path.Combine(schema.Dir, "generated")
        let error = Assert.Single(ContractGenerator.Generate(schema.Dir, output))
        Assert.Equal("SG024: Event 'test.writer_probe' payload at '$diagnosticPath' uses a kind-discriminated union, which event builders do not support.", error)
        Assert.False(Directory.Exists(output))
    }

    private func AddEventWriterProbe(schema SchemaFixture, payload string, extras string) {
        let path = Path.Combine(schema.Dir, "session-events.schema.json")
        let root = JsonNode.Parse(File.ReadAllText(path))!!.AsObject()
        let definitions = root["definitions"]!!.AsObject()
        for name, value in JsonNode.Parse(extras)!!.AsObject() {
            definitions[name] = value?.DeepClone()
        }
        definitions["ProbePayload"] = JsonNode.Parse(payload)
        definitions["ProbeRecord"] = JsonNode.Parse(
            "{\"type\":\"object\",\"stability\":\"experimental\",\"allOf\":[{\"$$ref\":\"#/definitions/SessionEventEnvelope\"}]," +
            "\"properties\":{\"type\":{\"type\":\"string\",\"const\":\"test.writer_probe\"},\"data\":{\"$$ref\":\"#/definitions/ProbePayload\"}}}"
        )
        definitions["SessionEvent"]!!["oneOf"]!!.AsArray().Add(JsonNode.Parse("{\"$$ref\":\"#/definitions/ProbeRecord\"}"))
        File.WriteAllText(path, root.ToJsonString())
    }

    @Theory
    @InlineData("Type")
    @InlineData("JsonSerializerOptions")
    @InlineData("Task")
    @InlineData("JsonPropertyNameAttribute")
    @InlineData("Stream")
    @InlineData("Regex")
    @InlineData("JsonNode")
    @InlineData("ReferenceEqualityComparer")
    @InlineData("JsonTypeInfo")
    @InlineData("JsonReaderOptions")
    @InlineData("Math")
    @InlineData("ReadOnlyMemory")
    @InlineData("JsonMarshal")
    @InlineData("Utf8")
    public func SchemaDefinitionsCannotShadowFrameworkTypes(symbol string) {
        using let schema = SchemaFixture()
        schema.Api["definitions"]!![symbol] = JsonNode.Parse("{\"type\":\"string\"}")
        schema.Save()
        let output = Path.Combine(schema.Dir, "generated")
        let error = Assert.Single(ContractGenerator.Generate(schema.Dir, output))
        Assert.Equal("SG024: Duplicate generated type '$symbol'.", error)
        Assert.False(Directory.Exists(output))
    }

    @Fact
    public func SchemaDefinitionsCanShareNamesWithNonconflictingFrameworkUses() {
        using let schema = SchemaFixture()
        let names = []string{"Uri", "TimeZoneInfo"}
        let definitions = schema.Api["definitions"]!!.AsObject()
        for name in names {
            definitions[name] = JsonNode.Parse("{\"type\":\"string\"}")
        }
        schema.Save()
        let output = Path.Combine(schema.Dir, "generated")
        Assert.Empty(ContractGenerator.Generate(schema.Dir, output))
        let types = File.ReadAllText(Path.Combine(output, "RpcTypes.g.gs"))
        for name in names {
            Assert.Contains("public partial class $name {", types, StringComparison.Ordinal)
        }
    }

    private func AddApiDefinitions(schema SchemaFixture, definitions string) {
        let authored = schema.Api["definitions"]!!.AsObject()
        for definition in JsonNode.Parse(definitions)!!.AsObject() {
            authored[definition.Key] = definition.Value?.DeepClone()
        }
    }

    @Fact
    public func AccessOnlyChangesProxyDocumentation() {
        using let temp = TestTempDirectory("access")
        let schema = temp.ChildPath("schema")
        let _ = Directory.CreateDirectory(schema)
        for file in Directory.GetFiles(Path.Combine(fixture, "schema"), "*.json") {
            File.Copy(file, Path.Combine(schema, Path.GetFileName(file)))
        }
        let generated = temp.ChildPath("generated")
        Assert.Empty(ContractGenerator.Generate(schema, generated))
        let proxies = Path.Combine(generated, "RpcProxies.g.gs")
        let before = File.ReadAllLines(proxies)
        let comment = Assert.Single(before.Where(line -> line.Contains("/// Runtime access:")))
        Assert.Contains("ownerOnly: true", comment, StringComparison.Ordinal)
        let path = Path.Combine(schema, "api.schema.json")
        let api = JsonNode.Parse(File.ReadAllText(path))!!
        Assert.True(api["session"]!!["send"]!!.AsObject().Remove("access"))
        File.WriteAllText(path, api.ToJsonString())
        Assert.Empty(ContractGenerator.Generate(schema, generated))
        Assert.Equal(string.Join("\n", before.Where(line -> line != comment)) + "\n", File.ReadAllText(proxies))
    }

    @Fact
    @Trait("Cost", "NativeParity")
    public async func GeneratedContractsPassUnsuppressedCompilerProbeAndMatchNativeAot() Task {
        let root = Path.Combine(RepoPaths.FindRepoRoot(), "artifacts", "contract-test-${Guid.NewGuid():N}")
        let project = Path.Combine(root, "project")
        let host = RepoPaths.ResolveDotnetPath()
        try {
            let _ = Directory.CreateDirectory(project)
            for file in []string{"GeneratedContracts.gsproj", "Program.gs"} {
                File.Copy(Path.Combine(fixture, file), Path.Combine(project, file))
            }
            let schemaDir = Path.Combine(fixture, "schema")
            Assert.Empty(ContractGenerator.Generate(schemaDir, Path.Combine(project, "Generated")))
            let inputs = SchemaLint.LoadForGeneration(schemaDir)
            let leaves = RpcMethods(inputs.Documents["api.schema.json"], inputs.References)
            let expected = leaves.Select(leaf -> "native route ${leaf.Scope} ${leaf.Method} ${string.Join("|", leaf.Path.Split('.'))}")
            let jitDir = Path.Combine(root, "jit")
            let build = await Run(host, []string{"build", project, "-c", "Release", "-o", jitDir, "-nr:false"})
            Assert.DoesNotContain("GALAXY0001", build, StringComparison.Ordinal)
            let jit = await Run(host, []string{Path.Combine(jitDir, "GeneratedContracts.dll")})
            Assert.Contains("contract fixture passed", jit, StringComparison.Ordinal)
            let actual = jit.Split(Environment.NewLine).Where(line -> line.StartsWith("native route ", StringComparison.Ordinal))
            Assert.Equal[string](expected, actual)
            let nativeDir = Path.Combine(root, "native")
            let publish = await Run(host, []string{
                "publish", project, "-c", "Release", "-r", RepoPaths.GetCurrentPortableRid(), "-o", nativeDir,
                "-p:PublishAot=true", "-p:TrimMode=full", "-nr:false"
            })
            Assert.DoesNotMatch("IL[23][0-9]{3}", publish)
            let exe = if OperatingSystem.IsWindows() { "GeneratedContracts.exe" } else { "GeneratedContracts" }
            let native = await Run(Path.Combine(nativeDir, exe), Array.Empty[string]())
            Assert.Equal(jit, native)
        } finally {
            if Directory.Exists(root) {
                Directory.Delete(root, true)
            }
        }
    }

    private async func Run(executable string, arguments []string) Task[string] {
        let options = ChildProcessOptions(executable)
        options.WorkingDirectory = RepoPaths.FindRepoRoot()
        options.EnvironmentVariables["MSBUILDDISABLENODEREUSE"] = "1"
        options.Arguments.AddRange(arguments)
        options.Timeout = TimeSpan.FromMinutes(5)
        let result = await ChildProcessRunner.RunAsync(options)
        let output = result.StdoutUtf8 + result.StderrUtf8
        Assert.True(!result.TimedOut && result.ExitCode == 0, "$executable ${string.Join(" ", arguments)} failed:\n$output")
        return output
    }
}
