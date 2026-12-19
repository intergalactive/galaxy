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

    @Fact
    public func StringLiteralResolutionIntersectsUnconditionalConstraints() {
        using let schema = SchemaFixture()
        schema.Api["$$defs"] = JsonNode.Parse(
            "{\"Absent\":{\"oneOf\":[{\"const\":\"only-one-arm\"},{\"type\":\"null\"}]}," +
            "\"Single\":{\"const\":\"fixed\"},\"Empty\":{\"enum\":[\"\"]}," +
            "\"StringArray\":{\"const\":\"fixed\",\"type\":[\"string\"]}," +
            "\"StringAndInteger\":{\"const\":\"fixed\",\"type\":[\"integer\",\"string\"]}," +
            "\"Agree\":{\"enum\":[\"fixed\"],\"allOf\":[{\"$$ref\":\"#/$$defs/Single\"}]}," +
            "\"Conflict\":{\"$$ref\":\"#/$$defs/Single\",\"enum\":[\"other\"]}," +
            "\"LocalConflict\":{\"const\":\"fixed\",\"enum\":[null]}," +
            "\"AllOfConflict\":{\"allOf\":[{\"$$ref\":\"#/$$defs/Single\"},{\"const\":\"other\"}]}," +
            "\"Nullable\":{\"type\":[\"null\",\"string\"]}," +
            "\"NullableExcluded\":{\"$$ref\":\"#/$$defs/Nullable\",\"const\":\"only-one-arm\"}," +
            "\"MultiEnum\":{\"const\":\"fixed\",\"enum\":[\"fixed\",\"other\"]}," +
            "\"Integer\":{\"const\":\"fixed\",\"type\":[\"integer\",\"null\"]}," +
            "\"NestedChoice\":{\"$$ref\":\"#/$$defs/Absent\",\"const\":\"only-one-arm\"}," +
            "\"ObjectHints\":{\"const\":\"fixed\",\"properties\":{\"label\":{\"type\":\"string\"}}}," +
            "\"Negation\":{\"const\":\"fixed\",\"not\":{\"const\":\"other\"}}," +
            "\"InertIf\":{\"const\":\"fixed\",\"if\":{\"type\":\"integer\"}}," +
            "\"OrphanElse\":{\"const\":\"fixed\",\"else\":false}," +
            "\"ActiveIf\":{\"const\":\"fixed\",\"if\":false,\"else\":{\"type\":\"integer\"}}," +
            "\"RecursiveTarget\":{\"$$id\":\"recursive-target\",\"$$recursiveAnchor\":true,\"const\":\"other\"}," +
            "\"DualRef\":{\"const\":\"fixed\",\"$$ref\":\"#/$$defs/Single\",\"$$recursiveRef\":\"#/$$defs/RecursiveTarget\"}," +
            "\"DualRefBare\":{\"$$ref\":\"#/$$defs/Single\",\"$$recursiveRef\":\"#/$$defs/RecursiveTarget\"}," +
            "\"Cycle\":{\"const\":\"fixed\",\"$$ref\":\"#/$$defs/Cycle\"}}"
        )
        schema.Save()
        let input = SchemaInputs(schema.Dir, false, true)
        Assert.Empty(input.Errors)
        let definitions = input.Documents["api.schema.json"].GetProperty("$$defs")
        for (name, state, value, allowsNull) in [](string, StringLiteralState, string?, bool){
            ("Absent", StringLiteralState.Absent, nil, true),
            ("Single", StringLiteralState.Literal, "fixed", false),
            ("Empty", StringLiteralState.Literal, "", false),
            ("StringArray", StringLiteralState.Literal, "fixed", false),
            ("StringAndInteger", StringLiteralState.Literal, "fixed", false),
            ("Agree", StringLiteralState.Literal, "fixed", false),
            ("Conflict", StringLiteralState.Conflict, nil, false),
            ("LocalConflict", StringLiteralState.Conflict, nil, false),
            ("AllOfConflict", StringLiteralState.Conflict, nil, false),
            ("NullableExcluded", StringLiteralState.Literal, "only-one-arm", false),
            ("MultiEnum", StringLiteralState.Unsupported, nil, false),
            ("Integer", StringLiteralState.Unsupported, nil, false),
            ("NestedChoice", StringLiteralState.Unsupported, nil, false),
            ("ObjectHints", StringLiteralState.Unsupported, nil, false),
            ("Negation", StringLiteralState.Unsupported, nil, false),
            ("InertIf", StringLiteralState.Literal, "fixed", false),
            ("OrphanElse", StringLiteralState.Literal, "fixed", false),
            ("ActiveIf", StringLiteralState.Unsupported, nil, false),
            ("DualRef", StringLiteralState.Unsupported, nil, false),
            ("DualRefBare", StringLiteralState.Unsupported, nil, false)
        } {
            let site = definitions.GetProperty(name)
            let result = ResolveStringLiteral(input.References, site, nil)
            Assert.Equal(state, result.State)
            Assert.Equal(value, result.Value)
            Assert.Equal(allowsNull, AllowsNull(input.References, site, nil))
        }
        let cycle = Assert.Throws[InvalidDataException](() -> ResolveStringLiteral(input.References, definitions.GetProperty("Cycle"), nil))
        Assert.Contains("Cyclic schema alias", cycle.Message, StringComparison.Ordinal)
    }

    @Theory
    @InlineData("{\"oneOf\":[{\"type\":\"object\",\"required\":[\"file\"],\"properties\":{\"file\":{\"type\":\"string\"},\"kind\":{\"type\":\"string\"}}},{\"type\":\"object\",\"required\":[\"url\"],\"properties\":{\"url\":{\"type\":\"string\"},\"kind\":{\"type\":\"string\"}}}]}")
    @InlineData("{\"properties\":{\"label\":{\"type\":\"string\"}},\"oneOf\":[{\"type\":\"object\",\"properties\":{\"kind\":{\"type\":\"string\"}}},{\"type\":\"null\"}]}")
    @InlineData("{\"properties\":{\"label\":{\"type\":\"string\"}},\"oneOf\":[{\"type\":\"object\",\"required\":[\"kind\"],\"properties\":{\"kind\":{\"const\":\"fixed\"}}},{\"type\":\"null\"}]}")
    @InlineData("{\"oneOf\":[{\"type\":\"object\",\"required\":[\"file\"],\"properties\":{\"file\":{\"type\":\"string\"},\"kind\":{\"const\":\"file\"}}},{\"type\":\"object\",\"required\":[\"url\"],\"properties\":{\"url\":{\"type\":\"string\"},\"kind\":{\"const\":\"url\"}}}]}")
    @InlineData("{\"oneOf\":[{\"properties\":{\"kind\":{\"const\":\"first\"}}},{\"properties\":{\"note\":{\"type\":\"string\"}}}]}")
    @InlineData("{\"oneOf\":[{\"required\":[\"kind\"],\"properties\":{\"kind\":{\"const\":\"first\"}}}]}")
    public func GenerationProfileRejectsKindChoices(choice string) {
        using let schema = SchemaFixture()
        schema.Api["definitions"]!!.AsObject()["Choice"] = JsonNode.Parse(choice)
        schema.Save()
        AssertUnsupported(schema, "api.schema.json#/definitions/Choice/" +
            (if choice.StartsWith("{\"properties\"", StringComparison.Ordinal) { "properties" } else { "oneOf" }))
    }

    @Theory
    @InlineData("", "", "second")
    @InlineData("\"required\":[\"kind\"],", "", "second")
    @InlineData("\"patternProperties\":{\"^label$\":{\"type\":\"string\"}},", "\"additionalProperties\":false,", "second")
    @InlineData("\"patternProperties\":{\"^kind$\":{\"type\":\"string\"}},", "", "second")
    @InlineData("\"additionalProperties\":{\"type\":\"string\"},", "", "second")
    @InlineData("", "\"allOf\":[{\"additionalProperties\":false}],", "second")
    @InlineData("", "\"allOf\":[{\"patternProperties\":{\"^kind$\":true}}],", "second")
    @InlineData("", "", "first")
    public func GenerationProfileRejectsTaggedChoices(
        enclosing string, firstSibling string, secondTag string
    ) {
        using let schema = SchemaFixture()
        let required = if enclosing.StartsWith("\"required\"", StringComparison.Ordinal) { "" }
                       else { "\"required\":[\"kind\"]," }
        schema.Api["definitions"]!!.AsObject()["Choice"] = JsonNode.Parse(
            "{\"type\":\"object\",$enclosing\"oneOf\":[{$required$firstSibling\"properties\":{\"kind\":{\"const\":\"first\"}}}," +
            "{$required\"properties\":{\"kind\":{\"const\":\"$secondTag\"}}}]}")
        schema.Save()
        let keyword = if enclosing.StartsWith("\"patternProperties\"", StringComparison.Ordinal) { "patternProperties" }
                      else if enclosing.StartsWith("\"additionalProperties\"", StringComparison.Ordinal) { "additionalProperties" }
                      else { "oneOf" }
        AssertUnsupported(schema, "api.schema.json#/definitions/Choice/$keyword")
    }

    @Theory
    @InlineData(false)
    @InlineData(true)
    public func GenerationProfileRejectsReferencedEnclosingDeclarations(throughAllOf bool) {
        using let schema = SchemaFixture()
        let target = "#/definitions/Choice/definitions"
        let reference = "{\"$$ref\":\"$target/Base\"}"
        let shared = "\"properties\":{\"kind\":{\"$$ref\":\"$target/Tag\"}}"
        let enclosing = if throughAllOf { "\"allOf\":[$reference,{$shared}]" }
                        else { "\"$$ref\":\"$target/Base\",$shared" }
        schema.Api["definitions"]!!.AsObject()["Choice"] = JsonNode.Parse(
            "{\"type\":\"object\",\"definitions\":{\"Tag\":{\"const\":\"yes\"}," +
            "\"Base\":{\"required\":[\"kind\"],\"oneOf\":[{\"properties\":{\"kind\":{\"const\":\"yes\"}}}," +
            "{\"properties\":{\"kind\":{\"const\":\"no\"}}}]}},$enclosing}")
        schema.Save()
        AssertUnsupported(schema, "api.schema.json#/definitions/Choice/" + (if throughAllOf { "allOf" } else { "$$ref" }))
    }

    @Theory
    @InlineData("{\"const\":\"one\"}", "{\"const\":\"other\"}")
    @InlineData("{\"const\":\"one\"}", "{\"type\":\"integer\"}")
    @InlineData("{\"enum\":[\"one\",\"other\"]}", "{}")
    @InlineData("{\"type\":\"string\"}", "{}")
    public func GenerationProfileRejectsEventDiscriminatorComposition(first string, second string) {
        using let schema = SchemaFixture()
        File.WriteAllText(Path.Combine(schema.Dir, "session-events.schema.json"),
                          "{\"$$schema\":\"https://json-schema.org/draft/2019-09/schema\",\"oneOf\":[" +
                          "{\"properties\":{\"type\":$first,\"data\":{}},\"allOf\":[{\"properties\":{\"type\":$second}}]}]}")
        AssertUnsupported(schema, "session-events.schema.json#/oneOf")
    }

    @Theory
    @InlineData("\"patternProperties\":{\"^type$\":true},", "SG028 session-events.schema.json#/patternProperties:")
    @InlineData("\"additionalProperties\":{},", "SG028 session-events.schema.json#/additionalProperties:")
    @InlineData("\"patternProperties\":{\"^type$\":{\"description\":\"Event tag\",\"deprecated\":false}},", "SG028 session-events.schema.json#/patternProperties:")
    @InlineData("\"additionalProperties\":{\"title\":\"Any member\",\"examples\":[\"sample\"]},", "SG028 session-events.schema.json#/additionalProperties:")
    @InlineData("\"patternProperties\":{\"^type$\":{\"if\":{\"type\":\"integer\"}}},", "SG028 session-events.schema.json#/patternProperties:")
    @InlineData("\"patternProperties\":{\"^type$\":{\"then\":false}},", "SG028 session-events.schema.json#/patternProperties:")
    @InlineData("\"patternProperties\":{\"^type$\":{\"if\":true,\"then\":false}},", "SG025 session-events.schema.json#/patternProperties/^type$/if:")
    @InlineData("\"patternProperties\":{\"^type$\":false},", "SG028 session-events.schema.json#/patternProperties:")
    @InlineData("\"patternProperties\":{\"^type$\":{\"not\":{}}},", "SG028 session-events.schema.json#/patternProperties:")
    @InlineData("\"patternProperties\":{\"^type$\":{\"type\":\"string\"}},", "SG028 session-events.schema.json#/patternProperties:")
    @InlineData("\"patternProperties\":{\"^type$\":{\"$$ref\":\"#/$$defs/Missing\"}},", "SG026 session-events.schema.json#/patternProperties/^type$/$$ref:")
    @InlineData("\"if\":{\"$$ref\":\"#/oneOf/0/properties/type\"},", "SG028 session-events.schema.json#/if:")
    @InlineData("\"if\":{\"$$ref\":\"#/$$defs/Missing\"},\"else\":false,", "SG025 session-events.schema.json#/if:")
    public func GenerationProfileRejectsUnsupportedEventTagScopes(enclosing string, errorText string) {
        using let schema = SchemaFixture()
        File.WriteAllText(Path.Combine(schema.Dir, "session-events.schema.json"),
                          "{\"$$schema\":\"https://json-schema.org/draft/2019-09/schema\"," +
                          "${enclosing}\"oneOf\":[{\"required\":[\"type\"],\"properties\":{\"type\":{\"const\":\"sample\"},\"data\":{}}}]}")
        let output = Path.Combine(schema.Dir, "generated")
        Assert.StartsWith(errorText, Assert.Single(ContractGenerator.Generate(schema.Dir, output)), StringComparison.Ordinal)
        Assert.False(Directory.Exists(output))
    }

    @Fact
    public func GenerationProfileRejectsStandaloneIfOnTaggedChoice() {
        using let schema = SchemaFixture()
        File.WriteAllText(Path.Combine(schema.Dir, "session-events.schema.json"),
                          "{\"$$schema\":\"https://json-schema.org/draft/2019-09/schema\"," +
                          "\"definitions\":{\"Block\":{\"patternProperties\":{\"^kind$\":false}}," +
                          "\"Choice\":{\"type\":\"object\",\"required\":[\"kind\"]," +
                          "\"if\":{\"$$ref\":\"#/definitions/Block\"},\"oneOf\":[" +
                          "{\"properties\":{\"kind\":{\"const\":\"first\"}}},{\"properties\":{\"kind\":{\"const\":\"second\"}}}]}}," +
                          "\"oneOf\":[{\"properties\":{\"type\":{\"const\":\"sample\"},\"data\":{\"$$ref\":\"#/definitions/Choice\"}}}]}")
        let output = Path.Combine(schema.Dir, "generated")
        Assert.StartsWith("SG028 session-events.schema.json#/oneOf:",
                          Assert.Single(ContractGenerator.Generate(schema.Dir, output)), StringComparison.Ordinal)
    }

    @Theory
    @InlineData("ACTIVE", "")
    @InlineData("{\"allOf\":[{\"not\":ACTIVE}]}", "/allOf/0/not")
    @InlineData("{\"allOf\":[{\"$$ref\":\"#/definitions/ProfileCase\"},ACTIVE]}", "/allOf/1")
    @InlineData("{\"anyOf\":[true,ACTIVE]}", "/anyOf/1")
    @InlineData("{\"oneOf\":[ACTIVE,false]}", "/oneOf/0")
    @InlineData("{\"properties\":{\"a/~b\":ACTIVE}}", "/properties/a~1~0b")
    @InlineData("{\"items\":ACTIVE}", "/items")
    @InlineData("{\"items\":[ACTIVE]}", "/items/0")
    @InlineData("{\"prefixItems\":[ACTIVE]}", "/prefixItems/0")
    @InlineData("{\"items\":[true],\"additionalItems\":ACTIVE}", "/additionalItems")
    @InlineData("{\"contains\":ACTIVE}", "/contains")
    @InlineData("{\"unevaluatedItems\":ACTIVE}", "/unevaluatedItems")
    @InlineData("{\"propertyNames\":ACTIVE}", "/propertyNames")
    @InlineData("{\"unevaluatedProperties\":ACTIVE}", "/unevaluatedProperties")
    @InlineData("{\"contentSchema\":ACTIVE}", "/contentSchema")
    @InlineData("{\"properties\":{\"then\":ACTIVE}}", "/properties/then")
    @InlineData("{\"patternProperties\":{\"^a$\":ACTIVE}}", "/patternProperties/^a$")
    @InlineData("{\"additionalProperties\":ACTIVE}", "/additionalProperties")
    @InlineData("{\"dependentSchemas\":{\"a\":ACTIVE}}", "/dependentSchemas/a")
    @InlineData("{\"dependencies\":{\"a\":ACTIVE}}", "/dependencies/a")
    @InlineData("{\"$$defs\":{\"target\":ACTIVE}}", "/$$defs/target")
    @InlineData("{\"definitions\":{\"target\":ACTIVE}}", "/definitions/target")
    @InlineData("{\"x-future\":{\"shapes\":[[ACTIVE]]}}", "/x-future/shapes/0/0")
    @InlineData("{\"$$defs\":{\"target\":ACTIVE},\"$$recursiveRef\":\"#/definitions/ProfileCase/$$defs/target\"}", "/$$defs/target")
    @InlineData("{\"then\":ACTIVE,\"$$ref\":\"#/definitions/ProfileCase/then\"}", "/then")
    @InlineData("{\"then\":{\"shapes\":[ACTIVE]},\"$$dynamicRef\":\"#/definitions/ProfileCase/then/shapes/0\"}", "/then/shapes/0")
    @InlineData("{\"then\":{\"a/b\":ACTIVE},\"$$ref\":\"#%2Fdefinitions%2FProfileCase%2Fthen%2Fa~1b\"}", "/then/a~1b")
    @InlineData("{\"if\":ACTIVE}", "/if")
    @InlineData("{\"then\":ACTIVE}", "/then")
    @InlineData("{\"else\":ACTIVE}", "/else")
    public func GenerationProfileRejectsConditionalsAcrossTheDocument(shape string, path string) {
        using let schema = SchemaFixture()
        schema.Api["definitions"]!!.AsObject()["ProfileCase"] = JsonNode.Parse(
            shape.Replace("ACTIVE", "{\"if\":{\"required\":[\"marker\"]},\"then\":{\"required\":[\"receipt\"]}}"))
        schema.Save()
        if path == "" {
            Assert.Empty(SchemaLint.Check(schema.Dir))
        }
        RejectConditional(schema, "api.schema.json#/definitions/ProfileCase$path/if")
    }

    @Theory
    @InlineData("{\"not\":{\"$$ref\":\"urn:profile:guard\"},\"$$defs\":{\"guard\":{\"$$id\":\"urn:profile:guard\",\"if\":true,\"then\":true}}}", "/not/$$ref")
    @InlineData("{\"$$dynamicRef\":\"#guard\"}", "/$$dynamicRef")
    @InlineData("{\"$$recursiveRef\":\"other.json#/guard\"}", "/$$recursiveRef")
    @InlineData("{\"$$ref\":\"#/a~2b\"}", "/$$ref")
    @InlineData("{\"$$ref\":\"\"}", "/$$ref")
    @InlineData("{\"$$defs\":{\"guard\":{\"$$id\":\"urn:profile:guard\"}}}", "/$$defs/guard/$$id")
    @InlineData("{\"prefixItems\":[{\"$$anchor\":\"guard\"}]}", "/prefixItems/0/$$anchor")
    @InlineData("{\"x-future\":{\"$$dynamicAnchor\":\"guard\"}}", "/x-future/$$dynamicAnchor")
    public func GenerationProfileRejectsNonPointerReferencesAndEmbeddedResources(shape string, path string) {
        using let schema = SchemaFixture()
        schema.Api["definitions"]!!.AsObject()["ProfileCase"] = JsonNode.Parse(shape)
        schema.Save()
        if path == "/not/$$ref" {
            Assert.Empty(SchemaLint.Check(schema.Dir))
        }
        let output = Path.Combine(schema.Dir, "generated")
        let error = Assert.Single(ContractGenerator.Generate(schema.Dir, output))
        Assert.StartsWith("SG026 api.schema.json#/definitions/ProfileCase$path:", error, StringComparison.Ordinal)
        Assert.Contains("interim contract generation profile (#43)", error, StringComparison.Ordinal)
        Assert.False(Directory.Exists(output))
    }

    @Fact
    public func GenerationProfileRejectsResourceAboveAReferencedSchemaInAnOrphanBranch() {
        using let schema = SchemaFixture()
        let definitions = schema.Api["definitions"]!!.AsObject()
        definitions["ProfileCase"] = JsonNode.Parse(
            "{\"$$ref\":\"#/definitions/ProfileHolder/then/$$defs/Body\"}")
        definitions["ProfileHolder"] = JsonNode.Parse(
            "{\"then\":{\"$$id\":\"local\",\"$$defs\":{" +
            "\"Body\":{\"type\":\"object\",\"properties\":{\"note\":{\"type\":\"string\"}},\"$$ref\":\"#/$$defs/Rule\"}," +
            "\"Rule\":{\"if\":true,\"then\":{\"required\":[\"receipt\"]}}}}}")
        schema.Save()
        let output = Path.Combine(schema.Dir, "generated")
        let error = Assert.Single(ContractGenerator.Generate(schema.Dir, output))
        Assert.StartsWith("SG026 api.schema.json#/definitions/ProfileHolder/then/$$id:", error, StringComparison.Ordinal)
        Assert.False(Directory.Exists(output))
    }

    @Theory
    @InlineData("{\"type\":\"object\",\"anyOf\":[{\"type\":\"object\"},{\"type\":\"string\",\"properties\":{\"value\":{\"type\":\"integer\"}}}]}", "/anyOf/1/properties")
    @InlineData("{\"type\":\"array\",\"additionalProperties\":false}", "/additionalProperties")
    @InlineData("{\"properties\":{\"member\":{\"type\":\"string\",\"additionalProperties\":{\"type\":\"integer\"}}}}", "/properties/member/additionalProperties")
    @InlineData("{\"type\":[\"array\"],\"required\":[\"value\"]}", "/required")
    @InlineData("{\"type\":[\"string\",\"integer\"],\"unevaluatedProperties\":false}", "/unevaluatedProperties")
    @InlineData("{\"$$ref\":\"#/definitions/ProfileScalar\",\"dependentRequired\":{\"a\":[\"b\"]}}", "/dependentRequired")
    @InlineData("{\"allOf\":[{\"type\":[\"object\",\"integer\"]},{\"type\":[\"integer\",\"null\"]}],\"minProperties\":1}", "/minProperties")
    @InlineData("{\"anyOf\":[{\"type\":\"string\"},{\"type\":\"null\"}],\"properties\":{\"value\":true}}", "/properties")
    public func GenerationProfileRejectsObjectApplicatorsOnEffectiveNonObjectTypes(shape string, path string) {
        using let schema = SchemaFixture()
        let definitions = schema.Api["definitions"]!!.AsObject()
        definitions["ProfileCase"] = JsonNode.Parse(shape)
        definitions["ProfileScalar"] = JsonNode.Parse("{\"type\":\"string\"}")
        schema.Save()
        Assert.Empty(SchemaLint.Check(schema.Dir))
        let output = Path.Combine(schema.Dir, "generated")
        let error = Assert.Single(ContractGenerator.Generate(schema.Dir, output))
        Assert.StartsWith("SG027 api.schema.json#/definitions/ProfileCase$path:", error, StringComparison.Ordinal)
        Assert.Contains("interim contract generation profile (#43)", error, StringComparison.Ordinal)
        Assert.False(Directory.Exists(output))
    }

    @Fact
    public func GenerationProfileAllowsNullableObjects() {
        using let schema = SchemaFixture()
        schema.Api["definitions"]!!.AsObject()["ProfileCase"] = JsonNode.Parse(
            "{\"type\":[\"null\",\"object\"],\"properties\":{\"value\":{\"type\":\"integer\"}}}")
        schema.Save()
        let output = Path.Combine(schema.Dir, "generated")
        Assert.Empty(ContractGenerator.Generate(schema.Dir, output))
        let types = File.ReadAllText(Path.Combine(output, "RpcTypes.g.gs"))
        Assert.Contains("class ProfileCase {", types, StringComparison.Ordinal)
        Assert.Contains("public prop Value int64?", types, StringComparison.Ordinal)
    }

    @Theory
    @InlineData("{}")
    @InlineData("{\"description\":\"Session identifier\"}")
    public func GenerationProfileRejectsUntypedSessionIdProperties(field string) {
        using let schema = SchemaFixture()
        let leaf = schema.Leaf("session", "sample", "session.sample", "experimental", "session")
        leaf["params"] = JsonNode.Parse(
            "{\"type\":\"object\",\"properties\":{\"sessionId\":$field}}")
        schema.Save()
        Assert.Empty(SchemaLint.Check(schema.Dir))
        let output = Path.Combine(schema.Dir, "generated")
        let error = Assert.Single(ContractGenerator.Generate(schema.Dir, output))
        Assert.Equal("SG028 api.schema.json#/session/sample/params/properties/sessionId: 'sessionId' must declare a type " +
                     "in the interim contract generation profile (#43).", error)
        Assert.False(Directory.Exists(output))
    }

    @Theory
    @InlineData("server", "preview", "server", "[\"object\",\"null\"]")
    @InlineData("session", "sample", "session", "[\"null\",\"object\"]")
    @InlineData("clientGlobal", "settings.read", "settings", "[\"object\",\"null\"]")
    @InlineData("clientSession", "providerToken.acquire", "providerToken", "[\"null\",\"object\"]")
    public func GenerationProfileRejectsNullableRpcParams(group string, key string, feature string, type string) {
        using let schema = SchemaFixture()
        let method = if group == "session" { "session.$key" } else { key }
        let leaf = schema.Leaf(group, key, method, "experimental", feature)
        leaf["params"] = JsonNode.Parse(
            "{\"type\":$type,\"properties\":{\"sessionId\":{\"type\":\"string\"}}}")
        schema.Save()
        Assert.Empty(SchemaLint.Check(schema.Dir))
        let output = Path.Combine(schema.Dir, "generated")
        let error = Assert.Single(ContractGenerator.Generate(schema.Dir, output))
        Assert.Equal("SG028 api.schema.json#/$group/$key/params/type: nullable RPC parameters are unsupported " +
                     "in the interim contract generation profile (#43).", error)
        Assert.False(Directory.Exists(output))
    }

    @Fact
    public func GenerationProfileAllowsNullableCallbackMembersAndResults() {
        using let schema = SchemaFixture()
        let leaf = schema.Leaf("clientGlobal", "sample", "sample", "experimental", "sample")
        leaf["params"] = JsonNode.Parse(
            "{\"type\":\"object\",\"properties\":{\"params\":{\"type\":[\"null\",\"object\"],\"properties\":{\"note\":{\"type\":\"string\"}}}}}")
        leaf["result"] = JsonNode.Parse(
            "{\"type\":[\"object\",\"null\"],\"properties\":{\"note\":{\"type\":\"string\"}}}")
        schema.Save()
        Assert.Empty(ContractGenerator.Generate(schema.Dir, Path.Combine(schema.Dir, "generated")))
    }

    @Theory
    @InlineData("costUsd", "CostUsd", "{\"type\":\"string\"}", "string")
    @InlineData("maxSessionCostUsd", "MaxSessionCostUsd", "{\"type\":\"boolean\"}", "bool")
    @InlineData("costUsd", "CostUsd", "{}", "JsonElement")
    @InlineData("maxSessionCostUsd", "MaxSessionCostUsd", "{\"type\":[\"string\",\"number\",\"null\"]}", "JsonElement")
    @InlineData("costUsd", "CostUsd", "{\"type\":\"object\",\"properties\":{\"note\":{\"type\":\"string\"}}}", "ProfileMoneyCostUsd?")
    @InlineData("maxSessionCostUsd", "MaxSessionCostUsd", "{\"type\":[\"number\",\"null\"]}", "decimal?")
    @InlineData("costUsd", "CostUsd", "{\"type\":\"integer\"}", "decimal")
    public func MoneyFieldNamesOnlySelectDecimalForNumericTypes(wire string, member string, field string, expected string) {
        using let schema = SchemaFixture()
        schema.Api["definitions"]!!.AsObject()["ProfileMoney"] = JsonNode.Parse(
            "{\"type\":\"object\",\"required\":[\"$wire\"],\"properties\":{\"$wire\":$field}}")
        schema.Save()
        let output = Path.Combine(schema.Dir, "generated")
        Assert.Empty(ContractGenerator.Generate(schema.Dir, output))
        let types = File.ReadAllText(Path.Combine(output, "RpcTypes.g.gs"))
        Assert.Contains("public prop $member $expected\n", types, StringComparison.Ordinal)
    }

    @Fact
    public func GenerationProfileRejectsIntegerNarrowingOfNumberBeforeEmission() {
        using let schema = SchemaFixture()
        let definitions = schema.Api["definitions"]!!.AsObject()
        definitions["ProfileNumber"] = JsonNode.Parse(
            "{\"type\":\"number\",\"allOf\":[{\"type\":\"integer\"}]}")
        schema.Save()
        Assert.Empty(SchemaLint.Check(schema.Dir))
        AssertUnsupported(schema, "api.schema.json#/definitions/ProfileNumber/allOf")
    }

    @Theory
    @InlineData("{\"$$ref\":\"#/definitions/BaseItems\",\"items\":{\"type\":\"object\"}}", "ProfileCase/$$ref", "$$ref")
    @InlineData("{\"$$ref\":\"#/definitions/BaseItems\",\"properties\":{\"member\":{}}}", "", "properties")
    @InlineData("{\"$$ref\":\"#/definitions/BaseObject\",\"properties\":{\"member\":{}}}", "ProfileCase/$$ref", "$$ref")
    @InlineData("{\"$$ref\":\"#/definitions/BaseObject\"}", "ProfileCase/$$ref", "$$ref")
    @InlineData("{\"$$dynamicRef\":\"#/definitions/BaseItems\",\"type\":\"string\"}", "ProfileCase/$$dynamicRef", "$$dynamicRef")
    @InlineData("{\"$$recursiveRef\":\"#/definitions/BaseItems\"}", "ProfileCase/$$recursiveRef", "$$recursiveRef")
    @InlineData("{\"allOf\":[{\"type\":\"number\",\"x-type\":\"decimal\"}]}", "ProfileCase/allOf", "allOf")
    @InlineData("{\"allOf\":[{\"$$ref\":\"#/definitions/DecimalAmount\"}]}", "ProfileCase/allOf", "allOf")
    @InlineData("{\"type\":\"number\",\"anyOf\":[{\"type\":\"number\"}],\"x-type\":\"decimal\"}", "ProfileCase/anyOf", "anyOf")
    @InlineData("{\"allOf\":[{\"$$ref\":\"#/definitions/BaseItems\"}]}", "ProfileCase/allOf", "allOf")
    @InlineData("{\"items\":{\"type\":\"string\"},\"allOf\":[{\"type\":\"array\"}]}", "ProfileCase/items", "items")
    @InlineData("{\"items\":[{\"type\":\"integer\"}]}", "ProfileCase/items", "items")
    @InlineData("{\"type\":\"object\",\"x-unknown\":true}", "ProfileCase/x-unknown", "x-unknown")
    @InlineData("{\"dependentSchemas\":{\"marker\":true}}", "ProfileCase/dependentSchemas", "dependentSchemas")
    @InlineData("{\"properties\":{\"status\":{\"type\":\"string\"}}}", "ProfileCase/properties", "properties")
    @InlineData("{\"required\":[\"status\"]}", "ProfileCase/required", "required")
    @InlineData("{\"type\":[\"object\",\"string\"],\"properties\":{\"value\":{\"type\":\"integer\"}}}", "ProfileCase/properties", "properties")
    @InlineData("{\"type\":[\"object\",\"null\",\"string\"],\"required\":[\"value\"]}", "ProfileCase/required", "required")
    @InlineData("{\"type\":\"object\",\"additionalProperties\":false}", "ProfileCase/additionalProperties", "additionalProperties")
    @InlineData("{\"type\":\"string\",\"x-extensible-enum\":[\"pending\"]}", "ProfileCase/x-extensible-enum", "x-extensible-enum")
    public func GenerationProfileAllowsOnlyExplicitlySupportedForms(shape string, path string, keyword string) {
        using let schema = SchemaFixture()
        let definitions = schema.Api["definitions"]!!.AsObject()
        definitions["ProfileCase"] = JsonNode.Parse(shape)
        definitions["BaseItems"] = JsonNode.Parse(
            "{\"type\":\"array\",\"items\":{\"type\":\"object\",\"properties\":{\"value\":{\"type\":\"string\"}}}}")
        definitions["BaseObject"] = JsonNode.Parse("{\"type\":\"object\"}")
        definitions["DecimalAmount"] = JsonNode.Parse("{\"type\":\"number\",\"x-type\":\"decimal\"}")
        schema.Save()
        let output = Path.Combine(schema.Dir, "generated")
        let error = Assert.Single(ContractGenerator.Generate(schema.Dir, output))
        if path == "" {
            Assert.StartsWith("SG027 api.schema.json#/definitions/ProfileCase/properties:", error, StringComparison.Ordinal)
        } else {
            Assert.Equal("SG028 api.schema.json#/definitions/$path: '$keyword' is unsupported in the interim contract generation profile (#43).", error)
        }
        Assert.False(Directory.Exists(output))
    }

    @Theory
    @InlineData("lifecycle-diagnostics.schema.json", "not", "$$ref", "#/missing")
    @InlineData("lifecycle-diagnostics.schema.json", "not", "$$ref", "#/title")
    @InlineData("session-events.schema.json", "not", "$$ref", "#/missing")
    @InlineData("session-events.schema.json", "not", "$$ref", "#/title")
    @InlineData("session-events.schema.json", "not", "$$ref", "#/examples/0")
    @InlineData("session-events.schema.json", "not", "$$ref", "#/definitions")
    @InlineData("session-events.schema.json", "not", "$$ref", "#/prefixItems/0/not/0")
    @InlineData("session-events.schema.json", "then", "$$recursiveRef", "#/missing")
    @InlineData("session-events.schema.json", "if", "$$dynamicRef", "#/missing")
    public func GenerationProfileRejectsUnresolvedOrNonSchemaFragments(file string, applicator string, key string, reference string) {
        using let schema = SchemaFixture()
        File.WriteAllText(Path.Combine(schema.Dir, file),
            "{\"$$schema\":\"https://json-schema.org/draft/2019-09/schema\",\"title\":\"Label\"," +
            "\"examples\":[{}],\"definitions\":{},\"prefixItems\":[{\"not\":[{}]}],\"$applicator\":{\"$key\":\"$reference\"}}")
        Assert.Empty(SchemaLint.Check(schema.Dir))
        let output = Path.Combine(schema.Dir, "generated")
        let error = Assert.Single(ContractGenerator.Generate(schema.Dir, output))
        Assert.StartsWith("SG026 $file#/$applicator/$key:", error, StringComparison.Ordinal)
        Assert.Contains("target '$reference' must resolve to an object or boolean schema position", error, StringComparison.Ordinal)
        Assert.False(Directory.Exists(output))
    }

    @Fact
    public func GenerationProfileRejectsReferenceToAnIndexedBooleanSchema() {
        using let schema = SchemaFixture()
        let definitions = schema.Api["definitions"]!!.AsObject()
        definitions["ProfileCase"] = JsonNode.Parse("{\"$$ref\":\"#/definitions/ProfileHolder/not\"}")
        definitions["ProfileHolder"] = JsonNode.Parse("{\"not\":true}")
        schema.Save()
        AssertUnsupported(schema, "api.schema.json#/definitions/ProfileCase/$$ref")
    }

    @Fact
    public func GenerationProfileRejectsBooleanRpcResultSchema() {
        using let schema = SchemaFixture()
        let leaf = schema.Leaf("server", "preview", "preview", "experimental", "server")
        leaf["result"] = JsonNode.Parse("true")
        schema.Save()
        AssertUnsupported(schema, "api.schema.json#/server/preview/result")
    }

    @Theory
    @InlineData("\"definitions\":{\"SessionEventEnvelope\":{\"if\":true,\"then\":{\"properties\":{\"receipt\":true}}}}",
                "/definitions/SessionEventEnvelope")
    @InlineData("\"oneOf\":[{\"required\":[\"type\"],\"properties\":{\"type\":{\"const\":\"sample\"}},\"if\":true," +
                "\"then\":{\"required\":[\"data\"],\"properties\":{\"data\":true}}}]", "/oneOf/0")
    @InlineData("\"oneOf\":[{\"properties\":{\"type\":{\"const\":\"sample\"},\"data\":{\"if\":true,\"else\":false}}}]",
                "/oneOf/0/properties/data")
    @InlineData("\"events\":{\"sample\":{\"if\":false,\"then\":true}}", "/events/sample")
    public func GenerationProfileRejectsConditionalsInEventSchemas(document string, path string) {
        using let schema = SchemaFixture()
        File.WriteAllText(Path.Combine(schema.Dir, "session-events.schema.json"),
                          "{\"$$schema\":\"https://json-schema.org/draft/2019-09/schema\",$document}")
        RejectConditional(schema, "session-events.schema.json#$path/if")
    }

    @Theory
    @InlineData("params")
    @InlineData("result")
    public func GenerationProfileRejectsAtRpcMemberBeforeEmission(member string) {
        using let schema = SchemaFixture()
        let leaf = schema.Leaf("server", "preview", "preview", "experimental", "server")
        leaf[member] = JsonNode.Parse("{\"if\":true,\"then\":true}")
        schema.Save()
        RejectConditional(schema, "api.schema.json#/server/preview/$member/if")
    }

    @Fact
    public func GenerationProfileDoesNotTreatAnnotationDataAsASchema() {
        using let schema = SchemaFixture()
        schema.Api["definitions"]!!.AsObject()["ProfileCase"] = JsonNode.Parse(
            "{\"examples\":[{\"if\":true,\"then\":true,\"$$ref\":\"urn:example\",\"x-type\":\"decimal\"}]," +
            "\"properties\":{\"value\":{\"type\":\"string\"}}}")
        schema.Save()
        AssertUnsupported(schema, "api.schema.json#/definitions/ProfileCase/examples")
    }

    private func AssertUnsupported(schema SchemaFixture, path string) {
        let output = Path.Combine(schema.Dir, "generated")
        let error = Assert.Single(ContractGenerator.Generate(schema.Dir, output))
        Assert.StartsWith("SG028 $path:", error, StringComparison.Ordinal)
        Assert.False(Directory.Exists(output))
    }

    private func RejectConditional(schema SchemaFixture, path string) {
        let output = Path.Combine(schema.Dir, "generated")
        Assert.Equal("SG025 $path: applicable conditionals are not supported by the interim contract generation profile (#43).",
                     Assert.Single(ContractGenerator.Generate(schema.Dir, output)))
        Assert.False(Directory.Exists(output))
    }

    @Theory
    @InlineData(false)
    @InlineData(true)
    public func GenerationProfileRejectsMultipleDiscriminatedOneOfGroups(throughAllOf bool) {
        using let schema = SchemaFixture()
        let definitions = schema.Api["definitions"]!!.AsObject()
        let composed = if throughAllOf { "\"allOf\":[{\"$$ref\":\"#/definitions/Base\"}]," } else { "\"$$ref\":\"#/definitions/Base\"," }
        definitions["Choice"] = JsonNode.Parse("{$composed\"oneOf\":[{\"required\":[\"kind\"],\"properties\":{\"kind\":{\"const\":\"second\"}}}]}")
        definitions["Base"] = JsonNode.Parse("{\"type\":\"object\",\"required\":[\"kind\"],\"oneOf\":[{\"properties\":{\"kind\":{\"const\":\"first\"}}}]}")
        schema.Save()
        AssertUnsupported(schema, "api.schema.json#/definitions/Choice/" + (if throughAllOf { "allOf" } else { "$$ref" }))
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
    public func SameDirectionWireDuplicatesRemainInvalid() {
        using let schema = SchemaFixture()
        let _ = schema.Leaf("server", "session.choose", "session.choose", "experimental", "session")
        let session = schema.Leaf("session", "choose", "session.choose", "experimental", "session")
        session["params"] = JsonNode.Parse("{\"type\":\"object\",\"properties\":{\"sessionId\":{\"type\":\"string\"}}}")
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
    @InlineData(false)
    @InlineData(true)
    public func GenerationProfileRejectsComposedLegacyCallbackMetadata(throughAllOf bool) {
        using let schema = SchemaFixture()
        schema.Api["$$defs"] = JsonNode.Parse(
            "{\"ResumeOptions\":{\"callbacks\":{" +
            "\"highlight\":{\"$$ref\":\"#/$$defs/PreviewOption\"}," +
            "\"palette\":{\"$$ref\":\"#/$$defs/PreviewOption\"},\"ordinary\":{\"type\":\"boolean\"}}}," +
            "\"PreviewOption\":{\"type\":\"boolean\",\"x-stability\":\"experimental\"}}"
        )
        let target = "{\"$$ref\":\"#/$$defs/ResumeOptions\"}"
        let composed = if throughAllOf { "\"allOf\":[$target]," } else { "\"$$ref\":\"#/$$defs/ResumeOptions\"," }
        let resume = schema.Leaf("server", "session.resume", "session.resume", "stable", "core")
        resume["params"] = JsonNode.Parse(
            "{$composed\"callbacks\":{\"highlight\":{\"type\":\"boolean\"}," +
            "\"palette\":{\"$$ref\":\"#/$$defs/PreviewOption\"}}}"
        )
        schema.Save()
        AssertUnsupported(schema, "api.schema.json#/server/session.resume/params/" + (if throughAllOf { "allOf" } else { "$$ref" }))
    }

    @Fact
    public func GenerationProfileRejectsDynamicResourcesInExperimentalFieldMetadata() {
        using let schema = SchemaFixture()
        schema.Api["$$defs"] = JsonNode.Parse(
            "{\"PreviewOptions\":{\"$$id\":\"preview-options\",\"$$recursiveAnchor\":true," +
            "\"x-stability\":\"experimental\",\"allOf\":[{\"$$ref\":\"#/$$defs/Inner\"}]," +
            "\"$$defs\":{\"Inner\":{\"$$id\":\"inner-options\",\"$$recursiveAnchor\":true," +
            "\"properties\":{\"theme\":{\"$$recursiveRef\":\"#\"}," +
            "\"callbacks\":{\"x-stability\":\"experimental\",\"properties\":{" +
            "\"onPalette\":{\"allOf\":[{\"$$recursiveRef\":\"#\"}]},\"ordinary\":{\"type\":\"boolean\"}}}}," +
            "\"callbacks\":{\"legacyPalette\":{\"$$recursiveRef\":\"#\"}}}}}}"
        )
        let resume = schema.Leaf("server", "session.resume", "session.resume", "stable", "core")
        resume["params"] = JsonNode.Parse("{\"$$ref\":\"#/$$defs/PreviewOptions\"}")
        schema.Save()
        let output = Path.Combine(schema.Dir, "generated")
        let error = Assert.Single(ContractGenerator.Generate(schema.Dir, output))
        Assert.StartsWith("SG026 api.schema.json#/$$defs/PreviewOptions/$$id:", error, StringComparison.Ordinal)
        Assert.False(Directory.Exists(output))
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
    @InlineData("{\"Foo\":{\"type\":\"string\"},\"FooConverter\":{}}", "FooConverter")
    @InlineData("{\"FooConverter\":{},\"Foo\":{\"type\":\"string\"}}", "FooConverter")
    @InlineData("{\"UnknownSessionEvent\":{}}", "UnknownSessionEvent")
    @InlineData("{\"SessionEventConverter\":{}}", "SessionEventConverter")
    @InlineData("{\"RpcJsonContext\":{}}", "RpcJsonContext")
    @InlineData("{\"JsonElement\":{\"type\":\"string\"}}", "JsonElement")
    @InlineData("{\"OptionalMoney\":{}}", "OptionalMoney")
    @InlineData("{\"ContractRouterTable\":{}}", "ContractRouterTable")
    @InlineData("{\"SessionEventPayloadStatus\":{}}", "SessionEventPayloadStatus")
    @InlineData("{\"SessionEventRecordValidator\":{}}", "SessionEventRecordValidator")
    @InlineData("{\"ModelMetricBuilder\":{}}", "ModelMetricBuilder")
    @InlineData("{\"SessionStartEventBuilder\":{}}", "SessionStartEventBuilder")
    public func EmittedHelperNamesCannotCollide(definitions string, symbol string) {
        using let schema = SchemaFixture()
        schema.Api["definitions"] = JsonNode.Parse(definitions)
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
                "{\"type\":\"object\",\"stability\":\"experimental\",\"required\":[\"type\",\"data\"]," +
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
            "{\"type\":\"object\",\"properties\":{\"record\":{\"$$ref\":\"#/definitions/SessionEventWriterEnvelope\"}}}"
        )
        File.WriteAllText(path, root.ToJsonString())
        let output = Path.Combine(schema.Dir, "generated")
        let error = Assert.Single(ContractGenerator.Generate(schema.Dir, output))
        Assert.Equal("SG024: 'SessionEventsJsonContext' references generated type 'SessionEventWriterEnvelope', but no declaration was emitted.", error)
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
            "{\"type\":\"object\",\"stability\":\"experimental\",\"required\":[\"type\",\"data\"]," +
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
    public func SchemaDefinitionsCannotShadowFrameworkTypes(symbol string) {
        using let schema = SchemaFixture()
        schema.Api["definitions"] = JsonNode.Parse("{\"$symbol\":{\"type\":\"string\"}}")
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
        let definitions = JsonObject()
        for name in names {
            definitions[name] = JsonNode.Parse("{\"type\":\"string\"}")
        }
        schema.Api["definitions"] = definitions
        schema.Save()
        let output = Path.Combine(schema.Dir, "generated")
        Assert.Empty(ContractGenerator.Generate(schema.Dir, output))
        let types = File.ReadAllText(Path.Combine(output, "RpcTypes.g.gs"))
        for name in names {
            Assert.Contains("public partial class $name {", types, StringComparison.Ordinal)
        }
    }

    @Theory
    @InlineData(true)
    @InlineData(false)
    public func GenerationProfileRejectsAlternativeDefinitionContainer(envelopeFirst bool) {
        using let schema = SchemaFixture()
        let envelope = "\"SessionEventEnvelope\":{\"properties\":{\"sampleLabel\":{\"type\":\"string\"}}}"
        let events = "\"SessionEvent\":{\"oneOf\":[{\"properties\":{\"type\":{\"const\":\"sample.ready\"}," +
                     "\"data\":{\"properties\":{\"count\":{\"type\":\"integer\"}}}}}]}"
        let legacy = if envelopeFirst { envelope } else { events }
        let current = if envelopeFirst { events } else { envelope }
        File.WriteAllText(Path.Combine(schema.Dir, "session-events.schema.json"),
                          "{\"$$schema\":\"https://json-schema.org/draft/2019-09/schema\"," +
                          "\"definitions\":{$legacy},\"$$defs\":{$current}}")
        AssertUnsupported(schema, "session-events.schema.json#/$$defs")
    }

    @Theory
    @InlineData("SessionEvent")
    @InlineData("SessionEventEnvelope")
    public func ProfileRejectsAlternativeContainerBeforeDuplicateDefinitionEmission(name string) {
        using let schema = SchemaFixture()
        File.WriteAllText(Path.Combine(schema.Dir, "session-events.schema.json"),
                          "{\"$$schema\":\"https://json-schema.org/draft/2019-09/schema\"," +
                          "\"definitions\":{\"$name\":{}},\"$$defs\":{\"$name\":{}}}")
        AssertUnsupported(schema, "session-events.schema.json#/$$defs")
    }

    @Theory
    @InlineData("#/session/abort/params/definitions/Local")
    @InlineData("#%2Fsession%2Fabort%2Fparams%2Fdefinitions%2FLocal")
    public func GenerationProfileRejectsEvenValidPointersInSessionParams(reference string) {
        using let schema = SchemaFixture()
        let leaf = schema.Leaf("session", "abort", "session.abort", "stable", "core")
        leaf["params"] = JsonNode.Parse(
            "{\"$$ref\":\"$reference\",\"definitions\":{\"Local\":{\"type\":\"object\",\"properties\":{\"sessionId\":{}}}}}"
        )
        schema.Save()
        AssertUnsupported(schema, "api.schema.json#/session/abort/params/$$ref")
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
    public async func GenerateTwiceProducesIdenticalSources() Task {
        using let temp = TestTempDirectory("source")
        let schema = Path.Combine(fixture, "schema")
        let first = temp.ChildPath("first")
        let second = temp.ChildPath("second")
        let cli = typeof(ContractGenerator).Assembly.Location
        for output in []string{first, second} {
            let _ = await Run(RepoPaths.ResolveDotnetPath(), []string{cli, "generate", "--schema-dir", schema, "--out-dir", output})
        }
        let files = Directory.GetFiles(first)
        Assert.NotEmpty(files)
        Assert.Equal(files.Length, Directory.GetFiles(second).Length)
        for file in files {
            Assert.DoesNotContain("\r", File.ReadAllText(file), StringComparison.Ordinal)
            Assert.Equal(File.ReadAllBytes(file), File.ReadAllBytes(Path.Combine(second, Path.GetFileName(file))))
        }
    }

    @Fact
    public async func GeneratedContractsPassUnsuppressedCompilerProbeAndMatchNativeAot() Task {
        // Build below the repository so the probe inherits global.json and all
        // warning-as-error settings, independent of the OS temp location.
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
            let inputs = SchemaInputs(schemaDir, false, true)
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
