package Galaxy.SchemaGen.Tests

import Galaxy.Tools.SchemaGen
import System
import System.IO
import System.Text.Json.Nodes
import Xunit

public class EventLintTests {
    private func Write(fixture SchemaFixture, content string) {
        fixture.UseMinimalApi()
        File.WriteAllText(Path.Combine(fixture.Dir, "session-events.schema.json"),
            "{\"$$schema\":\"https://json-schema.org/draft/2019-09/schema\",$content}")
    }

    @Theory
    @InlineData("session.start", "{}", "SG034")
    @InlineData("assistant.message", "{\"stability\":\"experimental\"}", "SG034")
    @InlineData("extension.future", "{\"stability\":\"stable\"}", "SG034")
    @InlineData("session.run_started", "{\"stability\":\"experimental\"}", "SG033")
    @InlineData("session.usage_record", "{\"visibility\":\"internal\",\"stability\":\"experimental\"}", "SG033")
    @InlineData("private.receipt", "{\"visibility\":\"internal\",\"stability\":null}", "SG033")
    @InlineData("assistant.idle", "{\"stability\":\"stable\",\"required\":[\"ephemeral\"],\"properties\":{\"ephemeral\":{\"const\":true}}}", "SG029")
    @Trait("CiScope", "PrPortable")
    public func PayloadMapsCannotBypassEventRules(tag string, payload string, rule string) {
        using let fixture = SchemaFixture()
        Write(fixture, "\"events\":{\"$tag\":$payload}")
        fixture.Reject(rule, tag)
    }

    @Theory
    @InlineData("", "{}")
    @InlineData("", "{\"const\":true}")
    @InlineData("\"required\":[\"ephemeral\"],", "{\"type\":\"boolean\"}")
    @InlineData("\"required\":[\"ephemeral\"],", "{\"const\":false}")
    @InlineData("\"required\":[\"ephemeral\"],", "{\"enum\":[true]}")
    @Trait("CiScope", "PrPortable")
    public func PinnedEnvelopeRequiresBothRequiredAndTrueConst(required string, flag string) {
        using let fixture = SchemaFixture()
        Write(fixture, "\"oneOf\":[{\"stability\":\"stable\",${required}\"properties\":{" +
            "\"type\":{\"const\":\"session.idle\"},\"data\":{},\"ephemeral\":$flag}}]")
        fixture.Reject("SG029", "ephemeral")
    }

    @Fact
    @Trait("CiScope", "PrPortable")
    public func EventBranchesIncludeTheCommonEnvelopePin() {
        using let fixture = SchemaFixture()
        let common = "\"required\":[\"ephemeral\"],\"properties\":{\"ephemeral\":{\"const\":true},\"data\":{}},"
        let branch = "\"oneOf\":[{\"stability\":\"stable\",\"properties\":{\"type\":{\"const\":\"session.idle\"}}}]"
        Write(fixture, common + branch)
        Assert.Empty(fixture.ProtocolErrors())
        Write(fixture, common + branch.Replace("\"type\":", "\"ephemeral\":{\"const\":false},\"type\":"))
        fixture.Reject("SG029", "session.idle")
    }

    @Fact
    @Trait("CiScope", "PrPortable")
    public func OpaqueBooleanPinStillAppliesToTheProtocol() {
        using let fixture = SchemaFixture()
        let schema = "\"type\":\"object\",\"properties\":{\"ephemeral\":{\"type\":\"boolean\"}}," +
            "\"definitions\":{\"SessionEventEnvelope\":{\"type\":\"object\",\"required\":[\"type\",\"data\"]," +
            "\"properties\":{\"type\":{\"type\":\"string\"},\"data\":{\"x-raw-json\":true},\"ephemeral\":{\"type\":\"boolean\"}}}," +
            "\"SessionEvent\":{\"oneOf\":[{\"$$ref\":\"#/definitions/Idle\"}]}," +
            "\"Idle\":{\"type\":\"object\",\"stability\":\"stable\",\"allOf\":[{\"$$ref\":\"#/definitions/SessionEventEnvelope\"}]," +
            "\"required\":[\"ephemeral\"],\"properties\":{" +
            "\"type\":{\"const\":\"session.idle\"},\"data\":{\"type\":\"object\"}," +
            "\"ephemeral\":{\"x-raw-json\":true,\"allOf\":[{\"const\":true}]}}}}"
        Write(fixture, schema)
        Assert.Empty(SchemaLint.Check(fixture.Dir))
        Write(fixture, schema.Replace("\"const\":true", "\"const\":false"))
        Assert.Contains("SG029", Assert.Single(SchemaLint.Check(fixture.Dir)), StringComparison.Ordinal)
    }

    @Fact
    @Trait("CiScope", "PrPortable")
    public func EventBranchesCheckNarrowedFieldsInCommonData() {
        using let fixture = SchemaFixture()
        let schema = "\"properties\":{\"data\":{\"properties\":{\"encryptedContent\":{}}}}," +
            "\"oneOf\":[{\"stability\":\"stable\",\"properties\":{\"type\":{\"const\":\"assistant.message\"},\"data\":{}}}]"
        Write(fixture, schema)
        fixture.Reject("SG030", "encryptedContent")
        Write(fixture, schema.Replace("\"encryptedContent\":{}", "\"encryptedContent\":{\"x-stability\":\"experimental\"}"))
        Assert.Empty(fixture.ProtocolErrors())
    }

    @Theory
    @InlineData("assistant.message", "encryptedContent")
    @InlineData("session.error", "url")
    @InlineData("tool.execution_complete", "codeIndex")
    @InlineData("user.message", "codeContext")
    @InlineData("exit_plan_mode.completed", "freshContext")
    @InlineData("session.compaction_start", "nativeCompaction")
    @InlineData("subagent.failed", "worktree")
    @Trait("CiScope", "PrPortable")
    public func NarrowingOnlyAppliesWhenAFieldExists(tag string, name string) {
        using let fixture = SchemaFixture()
        let pin = if tag == "exit_plan_mode.completed" { "\"required\":[\"ephemeral\"]," } else { "" }
        let flag = if tag == "exit_plan_mode.completed" { "\"ephemeral\":{\"const\":true}," } else { "" }
        let prefix = "\"oneOf\":[{${pin}\"stability\":\"stable\",\"properties\":{${flag}\"type\":{\"const\":\"$tag\"}," +
            "\"data\":{\"$$ref\":\"#/definitions/Data\"}}}]," +
            "\"definitions\":{\"Data\":{\"allOf\":[{\"properties\":{"
        let suffix = "}}]}}"
        Write(fixture, prefix + suffix)
        Assert.Empty(fixture.ProtocolErrors())
        Write(fixture, prefix + "\"$name\":{\"x-stability\":\"stable\"}" + suffix)
        fixture.Reject("SG030", name)
        Write(fixture, prefix + "\"$name\":{\"x-stability\":\"experimental\"}" + suffix)
        Assert.Empty(fixture.ProtocolErrors())
    }

    @Fact
    @Trait("CiScope", "PrPortable")
    public func NarrowingsApplyToDiscriminatedPermissionAndAttachmentMembers() {
        using let fixture = SchemaFixture()
        Write(fixture, "\"events\":{\"permission.requested\":{\"stability\":\"stable\",\"properties\":{" +
            "\"permissionRequest\":{\"oneOf\":[{\"properties\":{\"kind\":{\"const\":\"shell\"},\"stdinFor\":{}}}]}}}}")
        fixture.Reject("SG030", "shell/stdinFor")
        Write(fixture, "\"events\":{\"user.message\":{\"stability\":\"stable\",\"properties\":{" +
            "\"attachments\":{\"items\":{\"oneOf\":[{\"properties\":{\"type\":{\"const\":\"github_file\"}}}]}}}}}")
        fixture.Reject("SG030", "github_file")
    }

    @Theory
    @InlineData("permission.requested", "\"permissionRequest\":{\"properties\":{\"kind\":{\"const\":\"shell\"},\"stdinFor\":MARKER}}", "shell/stdinFor")
    @InlineData("user.message", "\"attachments\":{\"items\":{\"allOf\":[MARKER,{\"properties\":{\"type\":{\"const\":\"github_file\"}}}]}}", "github_file")
    @Trait("CiScope", "PrPortable")
    public func DirectDiscriminatorsRequireExperimentalMarkers(tag string, payload string, member string) {
        using let fixture = SchemaFixture()
        let schema = "\"events\":{\"$tag\":{\"stability\":\"stable\",\"properties\":{$payload}}}"
        Write(fixture, schema.Replace("MARKER", "{}"))
        fixture.Reject("SG030", member)
        Write(fixture, schema.Replace("MARKER", "{\"x-stability\":\"experimental\"}"))
        Assert.Empty(fixture.ProtocolErrors())
    }

    @Theory
    @InlineData("oneOf")
    @InlineData("anyOf")
    @Trait("CiScope", "PrPortable")
    public func PermissionVariantsCheckFieldsBesideTheChoice(keyword string) {
        using let fixture = SchemaFixture()
        let schema = "\"definitions\":{\"Shell\":{\"type\":\"string\"}}," +
            "\"events\":{\"permission.requested\":{\"stability\":\"stable\",\"properties\":{" +
            "\"permissionRequest\":{\"x-raw-json\":true,\"allOf\":[{\"properties\":{\"stdinFor\":{}}}," +
            "{\"$keyword\":[{\"properties\":{\"kind\":{\"x-raw-json\":true,\"const\":\"shell\",\"$$ref\":\"#/definitions/Shell\"}}}]}]}}}}"
        Write(fixture, schema)
        fixture.Reject("SG030", "shell/stdinFor")
        Write(fixture, schema.Replace("\"stdinFor\":{}", "\"stdinFor\":{\"x-stability\":\"experimental\"}"))
        Assert.Empty(fixture.ProtocolErrors())
    }

    @Fact
    @Trait("CiScope", "PrPortable")
    public func OpaqueBundleReferencesKeepEventAssertions() {
        using let fixture = SchemaFixture()
        let file = Path.Combine(fixture.Dir, "session-events.schema.json")
        let root = JsonNode.Parse(File.ReadAllText(file))!!
        let _ = root.AsObject().Remove("events")
        let definitions = root["definitions"]!!
        root["$$ref"] = JsonValue.Create("#/definitions/OpaqueRoot")
        definitions["OpaqueRoot"] = JsonNode.Parse("{\"x-raw-json\":true," +
            "\"$$ref\":\"lifecycle-diagnostics.schema.json#/definitions/OpaqueProbe\"}")
        let diagnosticsFile = Path.Combine(fixture.Dir, "lifecycle-diagnostics.schema.json")
        let diagnostics = JsonNode.Parse(File.ReadAllText(diagnosticsFile))!!
        diagnostics["definitions"]!!["OpaqueProbe"] = JsonNode.Parse("{\"x-raw-json\":true}")
        File.WriteAllText(diagnosticsFile, diagnostics.ToJsonString())
        definitions["SessionErrorRecord"]!!["properties"]!!["data"] = JsonNode.Parse(
            "{\"x-raw-json\":true,\"anyOf\":[{\"allOf\":[{\"type\":\"object\"}," +
            "{\"properties\":{\"url\":{\"type\":\"string\"}}}]}]}")
        File.WriteAllText(file, root.ToJsonString())
        Assert.Contains("SG030", Assert.Single(SchemaLint.Check(fixture.Dir)), StringComparison.Ordinal)

        let url = definitions["SessionErrorRecord"]!!["properties"]!!["data"]!!["anyOf"]!![0]!!["allOf"]!![1]!!["properties"]!!["url"]!!
        url["x-stability"] = JsonValue.Create("experimental")
        File.WriteAllText(file, root.ToJsonString())
        Assert.Empty(SchemaLint.Check(fixture.Dir))
        let bundle = Path.Combine(fixture.Dir, "bundle")
        Assert.Empty(SchemaBundle.Generate(fixture.Dir, "0.1.0", bundle))
        Assert.Contains("lifecycle-diagnostics.schema.json#/definitions/OpaqueProbe",
            File.ReadAllText(Path.Combine(bundle, "bundle.json")), StringComparison.Ordinal)
        Assert.Empty(ContractGenerator.Generate(fixture.Dir, Path.Combine(fixture.Dir, "generated")))
    }

    @Fact
    @Trait("CiScope", "PrPortable")
    public func ComposedPinsAndTransportNarrowingsApplyToTheSameEvent() {
        using let fixture = SchemaFixture()
        let schema = "\"definitions\":{\"Pin\":{\"required\":[\"ephemeral\"],\"properties\":{\"ephemeral\":{\"const\":true}}}}," +
            "\"oneOf\":[{\"allOf\":[{\"$$ref\":\"#/definitions/Pin\"}],\"stability\":\"stable\",\"properties\":{" +
            "\"type\":{\"const\":\"assistant.usage\"},\"data\":{\"properties\":{\"websocketFallbackReason\":{}}}}}]"
        Write(fixture, schema)
        fixture.Reject("SG030", "websocketFallbackReason")
        Write(fixture, schema.Replace("\"websocketFallbackReason\":{}", "\"websocketFallbackReason\":{\"x-stability\":\"experimental\"}"))
        Assert.Empty(fixture.ProtocolErrors())
    }

    @Fact
    @Trait("CiScope", "PrPortable")
    public func StableFieldNarrowingsFollowReferencedPayloads() {
        using let fixture = SchemaFixture()
        Write(fixture, "\"definitions\":{\"Body\":{\"properties\":{\"reasoningBlocks\":{\"type\":\"string\"}}}}," +
            "\"oneOf\":[{\"stability\":\"stable\"," +
            "\"properties\":{\"type\":{\"const\":\"assistant.message\"},\"data\":{\"$$ref\":\"#/definitions/Body\"}}}]")
        fixture.Reject("SG030", "reasoningBlocks")
    }

    @Fact
    @Trait("CiScope", "PrPortable")
    public func VisibilityAppliesThroughReferencesAndComposition() {
        using let fixture = SchemaFixture()
        Write(fixture, "\"events\":{\"private.map\":{\"visibility\":\"internal\"},\"public.example\":{\"stability\":\"experimental\"}}," +
            "\"definitions\":{\"SessionEvent\":{\"oneOf\":[{\"$$ref\":\"#/definitions/PrivateBranch\"}]}," +
            "\"PrivateBranch\":{\"allOf\":[{\"visibility\":\"internal\"}]," +
            "\"properties\":{\"type\":{\"const\":\"private.branch\"},\"data\":{}}}}")
        Assert.Empty(fixture.ProtocolErrors())
        let path = Path.Combine(fixture.Dir, "session-events.schema.json")
        File.WriteAllText(path, File.ReadAllText(path).Replace("\"private.branch\"", "\"session.start\""))
        fixture.Reject("SG033", "session.start")
    }

    @Theory
    @InlineData("sibling", "/additionalProperties")
    @InlineData("pattern", "/properties/data/pattern")
    @InlineData("names", "/propertyNames/type")
    @InlineData("negation", "/propertyNames/not/enum")
    @Trait("CiScope", "PrPortable")
    public func WriterProfileRejectsNearbyUnsupportedForms(form string, pointer string) {
        using let fixture = SchemaFixture()
        let file = Path.Combine(fixture.Dir, "session-events.schema.json")
        let root = JsonNode.Parse(File.ReadAllText(file))!!
        let definitions = root["definitions"]!!.AsObject()
        let writer = definitions["SessionEventWriterEnvelope"]!!.AsObject()
        var owner = "SessionEventWriterEnvelope"
        switch form {
            case "sibling": { writer["additionalProperties"] = JsonValue.Create(false) }
            case "pattern": { writer["properties"]!!["data"]!!["pattern"] = JsonValue.Create("^anything") }
            case "names": { writer["propertyNames"]!!["type"] = JsonValue.Create("string") }
            default: { writer["propertyNames"]!!["not"]!!["enum"] = JsonNode.Parse("[true]") }
        }
        File.WriteAllText(file, root.ToJsonString())
        let error = Assert.Single(ContractGenerator.Generate(fixture.Dir, Path.Combine(fixture.Dir, "out")))
        Assert.StartsWith("SG028 session-events.schema.json#/definitions/$owner$pointer:", error, StringComparison.Ordinal)
    }

    @Theory
    @InlineData("id", "\"^.*$$\"", false)
    @InlineData("timestamp", "\"Z$$\"", false)
    @InlineData("parentId", "\"^[-A-Fa-f0-9]+$$\"", false)
    @InlineData("enum", "[\"galaxyArchive\",\"galaxyTranscript\"]", false)
    @InlineData("enum", "[\"galaxyArchive\",\"galaxyTranscript\",\"other\"]", false)
    @InlineData("enum", "[\"galaxyArchive\",\"galaxyArchive\",\"galaxyTrajectory\"]", false)
    @InlineData("enum", "[\"galaxyTrajectory\",\"galaxyTranscript\",\"galaxyArchive\"]", true)
    @Trait("CiScope", "PrPortable")
    public func WriterProfilePinsConstraintValues(member string, json string, allowed bool) {
        using let fixture = SchemaFixture()
        let file = Path.Combine(fixture.Dir, "session-events.schema.json")
        let root = JsonNode.Parse(File.ReadAllText(file))!!
        let writer = root["definitions"]!!["SessionEventWriterEnvelope"]!!
        let pointer = if member == "enum" { "/propertyNames/not/enum" } else { "/properties/$member/pattern" }
        if member == "enum" {
            writer["propertyNames"]!!["not"]!!["enum"] = JsonNode.Parse(json)
        } else {
            writer["properties"]!![member]!!["pattern"] = JsonNode.Parse(json)
        }
        File.WriteAllText(file, root.ToJsonString())
        let errors = ContractGenerator.Generate(fixture.Dir, Path.Combine(fixture.Dir, "out"))
        if allowed {
            Assert.Empty(errors)
        } else {
            Assert.StartsWith("SG028 session-events.schema.json#/definitions/SessionEventWriterEnvelope$pointer:",
                Assert.Single(errors), StringComparison.Ordinal)
        }
    }

    @Theory
    @InlineData("id", "minLength", "100")
    @InlineData("id", "pattern", "")
    @InlineData("data", "type", "\"string\"")
    @InlineData("", "required", "[]")
    @Trait("CiScope", "PrPortable")
    public func WriterProfileRejectsChangesToTheCompleteAssertionShape(member string, keyword string, json string) {
        using let fixture = SchemaFixture()
        let file = Path.Combine(fixture.Dir, "session-events.schema.json")
        let root = JsonNode.Parse(File.ReadAllText(file))!!
        let writer = root["definitions"]!!["SessionEventWriterEnvelope"]!!
        let schema = if member == "" { writer.AsObject() } else { writer["properties"]!![member]!!.AsObject() }
        if json == "" {
            let _ = schema.Remove(keyword)
        } else {
            schema[keyword] = JsonNode.Parse(json)
        }
        File.WriteAllText(file, root.ToJsonString())
        let error = Assert.Single(ContractGenerator.Generate(fixture.Dir, Path.Combine(fixture.Dir, "out")))
        let path = if member == "" { "" } else { "/properties/$member" }
        Assert.StartsWith("SG028 session-events.schema.json#/definitions/SessionEventWriterEnvelope$path/$keyword:",
            error, StringComparison.Ordinal)
    }

    @Fact
    @Trait("CiScope", "PrPortable")
    public func WriterProfileAcceptsAnnotationsAndReorderedAssertions() {
        using let fixture = SchemaFixture()
        let file = Path.Combine(fixture.Dir, "session-events.schema.json")
        let root = JsonNode.Parse(File.ReadAllText(file))!!
        let writer = root["definitions"]!!["SessionEventWriterEnvelope"]!!
        writer["required"] = JsonNode.Parse("[\"id\",\"timestamp\",\"parentId\",\"type\",\"data\"]")
        let id = writer["properties"]!!["id"]!!.AsObject()
        let type = id["type"]!!.DeepClone()
        let _ = id.Remove("type")
        id["type"] = type
        id["description"] = JsonValue.Create("Canonical UUIDv4.")
        File.WriteAllText(file, root.ToJsonString())
        Assert.Empty(ContractGenerator.Generate(fixture.Dir, Path.Combine(fixture.Dir, "out")))
    }

    @Fact
    @Trait("CiScope", "PrPortable")
    public func CurrentDefinitionContainerCannotDuplicateOrBypassWriterAssertions() {
        using let fixture = SchemaFixture()
        let file = Path.Combine(fixture.Dir, "session-events.schema.json")
        let root = JsonNode.Parse(File.ReadAllText(file))!!
        let definitions = root["definitions"]!!.AsObject()
        let name = "SessionEventWriterEnvelope"
        let writer = definitions[name]!!.DeepClone()
        let current = JsonObject()
        current[name] = writer
        root["$$defs"] = current
        File.WriteAllText(file, root.ToJsonString())
        Assert.StartsWith("SG028 session-events.schema.json#/$$defs/$name:",
            Assert.Single(SchemaLint.Check(fixture.Dir)), StringComparison.Ordinal)

        let _ = definitions.Remove(name)
        File.WriteAllText(file, root.ToJsonString())
        Assert.Empty(SchemaLint.Check(fixture.Dir))

        writer["properties"]!!["id"]!!["pattern"] = JsonValue.Create(".*")
        File.WriteAllText(file, root.ToJsonString())
        Assert.StartsWith("SG028 session-events.schema.json#/$$defs/$name/properties/id/pattern:",
            Assert.Single(SchemaLint.Check(fixture.Dir)), StringComparison.Ordinal)
    }

    @Theory
    @InlineData("galaxyArchive")
    @InlineData("galaxyTranscript")
    @InlineData("galaxyTrajectory")
    @InlineData("__galaxyOriginatingMessageId")
    @Trait("CiScope", "PrPortable")
    public func ReservedNamesAreRejectedOnRootAndNamedEventSchemas(name string) {
        using let fixture = SchemaFixture()
        let properties = "\"properties\":{\"$name\":{\"type\":\"string\"}}"
        Write(fixture, properties)
        fixture.Reject("SG032", "#/properties/$name")
        Write(fixture, "\"$$ref\":\"#/definitions/SessionEvent\",\"definitions\":{\"SessionEvent\":{$properties}}")
        fixture.Reject("SG032", "#/definitions/SessionEvent/properties/$name")
    }
}
