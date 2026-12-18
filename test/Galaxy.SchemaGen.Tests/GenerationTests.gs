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
    public func OrdinaryKindFieldsDoNotCreateTaggedUnions(choice string) {
        using let schema = SchemaFixture()
        schema.Api["$$defs"] = JsonNode.Parse("{\"Choice\":$choice}")
        schema.Save()
        let output = Path.Combine(schema.Dir, "generated")
        Assert.Empty(ContractGenerator.Generate(schema.Dir, output))
        let types = File.ReadAllText(Path.Combine(output, "RpcTypes.g.gs"))
        Assert.Contains("public partial class Choice {", types, StringComparison.Ordinal)
        Assert.DoesNotContain("UnknownChoice", types, StringComparison.Ordinal)
    }

    @Theory
    @InlineData("", "", "second", true)
    @InlineData("\"required\":[\"kind\"],", "", "second", true)
    @InlineData("\"patternProperties\":{\"^label$\":{\"type\":\"string\"}},", "\"additionalProperties\":false,", "second", true)
    @InlineData("\"patternProperties\":{\"^kind$\":{\"type\":\"string\"}},", "", "second", false)
    @InlineData("\"additionalProperties\":{\"type\":\"string\"},", "", "second", false)
    @InlineData("", "\"allOf\":[{\"additionalProperties\":false}],", "second", false)
    @InlineData("", "\"allOf\":[{\"patternProperties\":{\"^kind$\":true}}],", "second", true)
    @InlineData("", "", "first", false)
    public func KindDispatchRequiresDistinctUnconstrainedRequiredTags(
        enclosing string, firstSibling string, secondTag string, dispatch bool
    ) {
        using let schema = SchemaFixture()
        let required = if enclosing.StartsWith("\"required\"", StringComparison.Ordinal) { "" }
                       else { "\"required\":[\"kind\"]," }
        schema.Api["$$defs"] = JsonNode.Parse(
            "{\"Choice\":{\"type\":\"object\",$enclosing\"oneOf\":[{$required$firstSibling\"properties\":{\"kind\":{\"const\":\"first\"}}}," +
            "{$required\"properties\":{\"kind\":{\"const\":\"$secondTag\"}}}]}}")
        schema.Save()
        let output = Path.Combine(schema.Dir, "generated")
        Assert.Empty(ContractGenerator.Generate(schema.Dir, output))
        let types = File.ReadAllText(Path.Combine(output, "RpcTypes.g.gs"))
        if dispatch {
            Assert.Contains("case \"first\": ChoiceFirst(", types, StringComparison.Ordinal)
            Assert.Contains("case \"second\": ChoiceSecond(", types, StringComparison.Ordinal)
        } else {
            Assert.DoesNotContain("UnknownChoice", types, StringComparison.Ordinal)
        }
    }

    @Theory
    @InlineData(false)
    @InlineData(true)
    public func KindDiscriminatorKeepsReferencedEnclosingDeclarations(throughAllOf bool) {
        using let schema = SchemaFixture()
        let target = "#/$$defs/Choice/$$defs"
        let reference = "{\"$$ref\":\"$target/Base\"}"
        let shared = "\"properties\":{\"kind\":{\"$$ref\":\"$target/Tag\"}}"
        let enclosing = if throughAllOf { "\"allOf\":[$reference,{$shared}]" }
                        else { "\"$$ref\":\"$target/Base\",$shared" }
        schema.Api["$$defs"] = JsonNode.Parse(
            "{\"Choice\":{\"type\":\"object\",\"$$defs\":{\"Tag\":{\"const\":\"yes\"}," +
            "\"Base\":{\"required\":[\"kind\"],\"oneOf\":[{\"properties\":{\"kind\":{\"const\":\"yes\"}}}," +
            "{\"properties\":{\"kind\":{\"const\":\"no\"}}}]}},$enclosing}}")
        schema.Save()
        let output = Path.Combine(schema.Dir, "generated")
        if !throughAllOf {
            Assert.StartsWith("SG028 api.schema.json#/$$defs/Choice/type:",
                              Assert.Single(ContractGenerator.Generate(schema.Dir, output)), StringComparison.Ordinal)
            return
        }
        Assert.Empty(ContractGenerator.Generate(schema.Dir, output))
        Assert.DoesNotContain("UnknownChoice", File.ReadAllText(Path.Combine(output, "RpcTypes.g.gs")), StringComparison.Ordinal)
    }

    @Theory
    @InlineData("{\"const\":\"one\"}", "{\"const\":\"other\"}", "conflicting")
    @InlineData("{\"const\":\"one\"}", "{\"type\":\"integer\"}", "unsupported")
    @InlineData("{\"enum\":[\"one\",\"other\"]}", "{}", "unsupported")
    @InlineData("{\"type\":\"string\"}", "{}", "ambiguous")
    public func EventDiscriminatorDiagnosticNamesBranch(first string, second string, reason string) {
        using let schema = SchemaFixture()
        File.WriteAllText(Path.Combine(schema.Dir, "session-events.schema.json"),
                          "{\"$$schema\":\"https://json-schema.org/draft/2019-09/schema\",\"oneOf\":[" +
                          "{\"properties\":{\"type\":$first,\"data\":{}},\"allOf\":[{\"properties\":{\"type\":$second}}]}]}")
        Assert.Empty(SchemaLint.Check(schema.Dir))
        let output = Path.Combine(schema.Dir, "generated")
        let error = Assert.Single(ContractGenerator.Generate(schema.Dir, output))
        Assert.Contains("session-events.schema.json#/oneOf/0: $reason discriminator 'type' (see #43)", error, StringComparison.Ordinal)
        Assert.False(Directory.Exists(output))
    }

    @Theory
    @InlineData("\"patternProperties\":{\"^type$\":true},", "")
    @InlineData("\"additionalProperties\":{},", "")
    @InlineData("\"patternProperties\":{\"^type$\":{\"description\":\"Event tag\",\"deprecated\":false}},", "")
    @InlineData("\"additionalProperties\":{\"title\":\"Any member\",\"examples\":[\"sample\"]},", "")
    @InlineData("\"patternProperties\":{\"^type$\":{\"if\":{\"type\":\"integer\"}}},", "SG028 session-events.schema.json#/patternProperties/^type$/if:")
    @InlineData("\"patternProperties\":{\"^type$\":{\"then\":false}},", "SG028 session-events.schema.json#/patternProperties/^type$/then:")
    @InlineData("\"patternProperties\":{\"^type$\":{\"if\":true,\"then\":false}},", "SG025 session-events.schema.json#/patternProperties/^type$/if:")
    @InlineData("\"patternProperties\":{\"^type$\":false},", "unsupported discriminator 'type'")
    @InlineData("\"patternProperties\":{\"^type$\":{\"not\":{}}},", "SG028 session-events.schema.json#/patternProperties/^type$/not:")
    @InlineData("\"patternProperties\":{\"^type$\":{\"type\":\"string\"}},", "unsupported discriminator 'type'")
    @InlineData("\"patternProperties\":{\"^type$\":{\"$$ref\":\"#/$$defs/Missing\"}},", "SG026 session-events.schema.json#/patternProperties/^type$/$$ref:")
    @InlineData("\"if\":{\"$$ref\":\"#/oneOf/0/properties/type\"},", "SG028 session-events.schema.json#/if:")
    @InlineData("\"if\":{\"$$ref\":\"#/$$defs/Missing\"},\"else\":false,", "SG025 session-events.schema.json#/if:")
    public func EventDispatchIgnoresInertTagScopes(enclosing string, errorText string) {
        using let schema = SchemaFixture()
        File.WriteAllText(Path.Combine(schema.Dir, "session-events.schema.json"),
                          "{\"$$schema\":\"https://json-schema.org/draft/2019-09/schema\"," +
                          "${enclosing}\"oneOf\":[{\"required\":[\"type\"],\"properties\":{\"type\":{\"const\":\"sample\"},\"data\":{}}}]}")
        let output = Path.Combine(schema.Dir, "generated")
        let errors = ContractGenerator.Generate(schema.Dir, output)
        if errorText != "" {
            Assert.Contains(errorText, Assert.Single(errors), StringComparison.Ordinal)
        } else {
            Assert.Empty(errors)
            let events = File.ReadAllText(Path.Combine(output, "SessionEvents.g.gs"))
            Assert.Contains("case \"sample\": SampleEvent(", events, StringComparison.Ordinal)
        }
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
        Assert.StartsWith("SG028 session-events.schema.json#/definitions/Choice/if:",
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
    public func GenerationProfileAllowsTypeArraysThatAdmitObjects() {
        using let schema = SchemaFixture()
        schema.Api["definitions"]!!.AsObject()["ProfileCase"] = JsonNode.Parse(
            "{\"type\":[\"object\",\"string\"],\"properties\":{\"value\":{\"type\":\"integer\"}}}")
        schema.Save()
        let output = Path.Combine(schema.Dir, "generated")
        Assert.Empty(ContractGenerator.Generate(schema.Dir, output))
        let types = File.ReadAllText(Path.Combine(output, "RpcTypes.g.gs"))
        Assert.Contains("class ProfileCase {", types, StringComparison.Ordinal)
        Assert.Contains("Value JsonElement", types, StringComparison.Ordinal)
    }

    @Fact
    public func EffectiveNonObjectTypesKeepArrayAndScalarRepresentations() {
        using let schema = SchemaFixture()
        let definitions = schema.Api["definitions"]!!.AsObject()
        definitions["ProfileList"] = JsonNode.Parse(
            "{\"type\":[\"array\"],\"items\":{\"type\":\"string\"}}")
        definitions["ProfileRecord"] = JsonNode.Parse(
            "{\"type\":\"object\",\"properties\":{\"text\":{\"allOf\":[" +
            "{\"type\":\"string\"},{\"additionalProperties\":{\"type\":\"integer\"}}]}},\"required\":[\"text\"]}")
        schema.Save()
        let output = Path.Combine(schema.Dir, "generated")
        Assert.Empty(ContractGenerator.Generate(schema.Dir, output))
        let types = File.ReadAllText(Path.Combine(output, "RpcTypes.g.gs"))
        Assert.Contains("Value List[string]", types, StringComparison.Ordinal)
        Assert.Contains("Text string", types, StringComparison.Ordinal)
        Assert.DoesNotContain("Dictionary[string, int64]", types, StringComparison.Ordinal)
    }

    @Theory
    @InlineData("{\"$$ref\":\"#/definitions/BaseItems\",\"items\":{\"type\":\"object\"}}", "ProfileCase/items", "items")
    @InlineData("{\"$$ref\":\"#/definitions/BaseItems\",\"properties\":{\"member\":{}}}", "", "properties")
    @InlineData("{\"$$ref\":\"#/definitions/BaseObject\",\"properties\":{\"member\":{}}}", "ProfileCase/properties", "properties")
    @InlineData("{\"$$dynamicRef\":\"#/definitions/BaseItems\",\"type\":\"string\"}", "ProfileCase/$$dynamicRef", "$$dynamicRef")
    @InlineData("{\"$$recursiveRef\":\"#/definitions/BaseItems\"}", "ProfileCase/$$recursiveRef", "$$recursiveRef")
    @InlineData("{\"allOf\":[{\"type\":\"number\",\"x-type\":\"decimal\"}]}", "ProfileCase/allOf/0/x-type", "x-type")
    @InlineData("{\"allOf\":[{\"$$ref\":\"#/definitions/DecimalAmount\"}]}", "DecimalAmount/x-type", "x-type")
    @InlineData("{\"type\":\"number\",\"anyOf\":[{\"type\":\"number\"}],\"x-type\":\"decimal\"}", "ProfileCase/x-type", "x-type")
    @InlineData("{\"allOf\":[{\"$$ref\":\"#/definitions/BaseItems\"}]}", "BaseItems/items", "items")
    @InlineData("{\"items\":{\"type\":\"string\"},\"allOf\":[{\"type\":\"array\"}]}", "ProfileCase/items", "items")
    @InlineData("{\"items\":[{\"type\":\"integer\"}]}", "ProfileCase/items", "items")
    @InlineData("{\"type\":\"object\",\"x-unknown\":true}", "ProfileCase/x-unknown", "x-unknown")
    @InlineData("{\"dependentSchemas\":{\"marker\":true}}", "ProfileCase/dependentSchemas", "dependentSchemas")
    public func GenerationProfileAllowsOnlyExplicitlySupportedForms(shape string, path string, keyword string) {
        using let schema = SchemaFixture()
        let definitions = schema.Api["definitions"]!!.AsObject()
        definitions["BaseItems"] = JsonNode.Parse(
            "{\"type\":\"array\",\"items\":{\"type\":\"object\",\"properties\":{\"value\":{\"type\":\"string\"}}}}")
        definitions["BaseObject"] = JsonNode.Parse("{\"type\":\"object\"}")
        definitions["DecimalAmount"] = JsonNode.Parse("{\"type\":\"number\",\"x-type\":\"decimal\"}")
        definitions["ProfileCase"] = JsonNode.Parse(shape)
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
    public func GenerationProfileAcceptsBooleanRpcSchemaTargets() {
        using let schema = SchemaFixture()
        let leaf = schema.Leaf("server", "preview", "preview", "experimental", "server")
        leaf["result"] = JsonNode.Parse("true")
        schema.Api["definitions"]!!.AsObject()["ProfileCase"] = JsonNode.Parse(
            "{\"$$ref\":\"#/server/preview/result\"}")
        schema.Save()
        Assert.Empty(ContractGenerator.Generate(schema.Dir, Path.Combine(schema.Dir, "generated")))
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
    public func GenerationProfileIgnoresSchemaLookingAnnotationData() {
        using let schema = SchemaFixture()
        schema.Api["definitions"]!!.AsObject()["ProfileCase"] = JsonNode.Parse(
            "{\"examples\":[{\"if\":true,\"then\":true,\"$$ref\":\"urn:example\",\"x-type\":\"decimal\"}]," +
            "\"properties\":{\"value\":{\"type\":\"string\"}}}")
        schema.Save()
        let output = Path.Combine(schema.Dir, "generated")
        Assert.Empty(ContractGenerator.Generate(schema.Dir, output))
        let types = File.ReadAllText(Path.Combine(output, "RpcTypes.g.gs"))
        Assert.Contains("public prop Value string?", types, StringComparison.Ordinal)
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
    public func MultipleDiscriminatedOneOfGroupsFallBack(throughAllOf bool) {
        using let schema = SchemaFixture()
        let composed = if throughAllOf { "\"allOf\":[{\"$$ref\":\"#/$$defs/Base\"}]," } else { "\"$$ref\":\"#/$$defs/Base\"," }
        schema.Api["$$defs"] = JsonNode.Parse(
            "{\"Base\":{\"type\":\"object\",\"required\":[\"kind\"],\"oneOf\":[{\"properties\":{\"kind\":{\"const\":\"first\"}}}]}," +
            "\"Choice\":{$composed\"oneOf\":[{\"required\":[\"kind\"],\"properties\":{\"kind\":{\"const\":\"second\"}}}]}}"
        )
        schema.Save()
        let output = Path.Combine(schema.Dir, "generated")
        if !throughAllOf {
            Assert.StartsWith("SG028 api.schema.json#/$$defs/Choice/oneOf:",
                              Assert.Single(ContractGenerator.Generate(schema.Dir, output)), StringComparison.Ordinal)
            return
        }
        Assert.Empty(ContractGenerator.Generate(schema.Dir, output))
        Assert.DoesNotContain("UnknownChoice", File.ReadAllText(Path.Combine(output, "RpcTypes.g.gs")), StringComparison.Ordinal)
    }

    @Fact
    public func ProductionContextsSerializeEmbeddedContractTypes() {
        let rpc = RpcJsonContext.Default
        let error = JsonSerializer.Deserialize("{\"code\":-32020,\"message\":\"preview\",\"data\":null}", rpc.JsonRpcError)!!
        Assert.Equal(JsonValueKind.Null, error.Data.ValueKind)
        Assert.Equal("{\"code\":-32020,\"message\":\"preview\",\"data\":null}", JsonSerializer.Serialize(error, rpc.JsonRpcError))
        let events = SessionEventsJsonContext.Default
        let json = "{\"id\":\"x\",\"timestamp\":\"t\",\"parentId\":null,\"type\":\"future\",\"data\":null}"
        let unknown = Assert.IsType[UnknownSessionEvent](JsonSerializer.Deserialize(json, events.SessionEvent))
        Assert.Equal(JsonValueKind.Null, unknown.RawData.ValueKind)
        Assert.Equal(json, JsonSerializer.Serialize[SessionEvent](unknown, events.SessionEvent))
    }

    @Fact
    public func SameDirectionWireDuplicatesRemainInvalid() {
        using let schema = SchemaFixture()
        let _ = schema.Leaf("server", "session.choose", "session.choose", "experimental", "session")
        let session = schema.Leaf("session", "choose", "session.choose", "experimental", "session")
        session["params"] = JsonNode.Parse("{\"properties\":{\"sessionId\":{\"type\":\"string\"}}}")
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
    public func LegacyCallbackMetadataFollowsComposedParams(throughAllOf bool) {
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
        if throughAllOf {
            AssertExperimentalFieldRow(schema, "session.resume", "\"highlight\", \"palette\"")
        } else {
            schema.Save()
            let error = Assert.Single(ContractGenerator.Generate(schema.Dir, Path.Combine(schema.Dir, "generated")))
            Assert.StartsWith("SG028 api.schema.json#/server/session.resume/params/callbacks:", error, StringComparison.Ordinal)
        }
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

    private func AssertExperimentalFieldRow(schema SchemaFixture, method string, fields string) {
        schema.Save()
        let output = Path.Combine(schema.Dir, "generated")
        Assert.Empty(ContractGenerator.Generate(schema.Dir, output))
        AssertExperimentalFieldRow(File.ReadLines(Path.Combine(output, "ContractTables.g.gs")), method, fields)
    }

    private func AssertExperimentalFieldRow(rows IEnumerable[string], method string, fields string) {
        let row = Assert.Single(rows.Where(line -> line.Contains("result.Add((\"$method\", true), Array.AsReadOnly", StringComparison.Ordinal)))
        Assert.Equal("result.Add((\"$method\", true), Array.AsReadOnly([]string{$fields}))", row.Trim())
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
    @InlineData("{\"OptionalFooChildConverter\":{},\"Foo\":{\"properties\":{\"child\":{\"type\":[\"array\",\"null\"],\"items\":{\"type\":\"string\"}}}}}", "OptionalFooChildConverter")
    public func EmittedHelperNamesCannotCollide(definitions string, symbol string) {
        using let schema = SchemaFixture()
        schema.Api["$$defs"] = JsonNode.Parse(definitions)
        schema.Save()
        let output = Path.Combine(schema.Dir, "generated")
        let error = Assert.Single(ContractGenerator.Generate(schema.Dir, output))
        Assert.StartsWith("SG024:", error, StringComparison.Ordinal)
        Assert.Contains(symbol, error, StringComparison.Ordinal)
        Assert.False(Directory.Exists(output))
    }

    @Theory
    @InlineData("Type")
    @InlineData("JsonSerializerOptions")
    @InlineData("Task")
    @InlineData("JsonPropertyNameAttribute")
    @InlineData("Stream")
    public func SchemaDefinitionsCannotShadowFrameworkTypes(symbol string) {
        using let schema = SchemaFixture()
        schema.Api["$$defs"] = JsonNode.Parse("{\"$symbol\":{\"type\":\"string\"}}")
        schema.Save()
        let output = Path.Combine(schema.Dir, "generated")
        let error = Assert.Single(ContractGenerator.Generate(schema.Dir, output))
        Assert.Equal("SG024: Duplicate generated type '$symbol'.", error)
        Assert.False(Directory.Exists(output))
    }

    @Fact
    public func SchemaDefinitionsCanShareNamesWithNonconflictingFrameworkUses() {
        using let schema = SchemaFixture()
        let names = []string{"Func", "Dictionary", "IReadOnlyList", "JsonTypeInfo", "List", "InvalidOperationException"}
        let definitions = JsonObject()
        for name in names {
            definitions[name] = JsonNode.Parse("{\"type\":\"string\"}")
        }
        schema.Api["$$defs"] = definitions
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
    public func SpecialEventDefinitionsCanBeSplitAcrossContainers(envelopeFirst bool) {
        using let schema = SchemaFixture()
        let envelope = "\"SessionEventEnvelope\":{\"properties\":{\"sampleLabel\":{\"type\":\"string\"}}}"
        let events = "\"SessionEvent\":{\"oneOf\":[{\"properties\":{\"type\":{\"const\":\"sample.ready\"}," +
                     "\"data\":{\"properties\":{\"count\":{\"type\":\"integer\"}}}}}]}"
        let legacy = if envelopeFirst { envelope } else { events }
        let current = if envelopeFirst { events } else { envelope }
        File.WriteAllText(Path.Combine(schema.Dir, "session-events.schema.json"),
                          "{\"$$schema\":\"https://json-schema.org/draft/2019-09/schema\"," +
                          "\"definitions\":{$legacy},\"$$defs\":{$current}}")
        let output = Path.Combine(schema.Dir, "generated")
        Assert.Empty(ContractGenerator.Generate(schema.Dir, output))
        let generated = File.ReadAllText(Path.Combine(output, "SessionEvents.g.gs"))
        Assert.Contains("public prop SampleLabel string?", generated, StringComparison.Ordinal)
        Assert.Contains("case \"sample.ready\": SampleReadyEvent(", generated, StringComparison.Ordinal)
    }

    @Theory
    @InlineData("SessionEvent")
    @InlineData("SessionEventEnvelope")
    public func DuplicateSpecialEventDefinitionsAreRejected(name string) {
        using let schema = SchemaFixture()
        File.WriteAllText(Path.Combine(schema.Dir, "session-events.schema.json"),
                          "{\"$$schema\":\"https://json-schema.org/draft/2019-09/schema\"," +
                          "\"definitions\":{\"$name\":{}},\"$$defs\":{\"$name\":{}}}")
        let output = Path.Combine(schema.Dir, "generated")
        let error = Assert.Single(ContractGenerator.Generate(schema.Dir, output))
        Assert.Equal("SG024: Duplicate generated type '$name'.", error)
        Assert.False(Directory.Exists(output))
    }

    @Theory
    @InlineData("#/session/abort/params/$$defs/Local")
    @InlineData("#%2Fsession%2Fabort%2Fparams%2F$$defs%2FLocal")
    public func ReferencesInSessionParamsUseTheAuthoredPointer(reference string) {
        using let schema = SchemaFixture()
        let leaf = schema.Leaf("session", "abort", "session.abort", "stable", "core")
        schema.Api["$$defs"] = JsonNode.Parse("{\"Local\":{\"properties\":{\"outer\":{}}}}")
        leaf["params"] = JsonNode.Parse(
            "{\"$$defs\":{\"Local\":{\"properties\":{\"sessionId\":{}}}}," +
            "\"allOf\":[{\"$$ref\":\"$reference\"}]}"
        )
        schema.Save()
        let output = Path.Combine(schema.Dir, "generated")
        Assert.Empty(ContractGenerator.Generate(schema.Dir, output))
        let proxies = File.ReadAllText(Path.Combine(output, "RpcProxies.g.gs"))
        Assert.Contains("SessionAbortParams{SessionId: sessionId}", proxies, StringComparison.Ordinal)
        Assert.DoesNotContain("Outer:", proxies, StringComparison.Ordinal)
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
            Assert.Empty(ContractGenerator.Generate(Path.Combine(fixture, "schema"), Path.Combine(project, "Generated")))
            let jitDir = Path.Combine(root, "jit")
            let build = await Run(host, []string{"build", project, "-c", "Release", "-o", jitDir, "-nr:false"})
            Assert.DoesNotContain("GALAXY0001", build, StringComparison.Ordinal)
            let jit = await Run(host, []string{Path.Combine(jitDir, "GeneratedContracts.dll")})
            Assert.Contains("contract fixture passed", jit, StringComparison.Ordinal)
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
