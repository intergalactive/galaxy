package Galaxy.SchemaGen.Tests

import Galaxy.Testing.Common
import Galaxy.Tools.SchemaGen
import System
import System.IO
import System.Text.Json.Nodes
import Xunit

public class LintTests {
    @Fact
    public func RepositorySchemasPass() {
        Assert.Empty(SchemaLint.Check(Path.Combine(RepoPaths.FindRepoRoot(), "schema")))
    }

    @Theory
    @InlineData("lifecycle-diagnostics.schema.json", "{", "SG001")
    @InlineData("lifecycle-diagnostics.schema.json", "{\"title\":\"\\uD800\"}", "SG001")
    @InlineData("protocol-version.json", "{\"version\":1,\"version\":2}", "SG001")
    @InlineData("session-events.schema.json", "{\"$$schema\":\"http://json-schema.org/draft-07/schema#\"}", "SG002")
    @InlineData("lifecycle-diagnostics.schema.json", "{}", "SG002")
    @InlineData("remote.schema.json", "{\"$$schema\":\"https://json-schema.org/draft/2020-12/schema\"}", "SG002")
    @InlineData("protocol-version.json", "{\"version\":0}", "SG004")
    @InlineData("protocol-version.json", "{\"version\":1.5}", "SG004")
    @InlineData("protocol-version.json", "{\"version\":\"1\"}", "SG004")
    @InlineData("protocol-version.json", "{\"version\":1,\"extra\":false}", "SG004")
    public func InvalidFiles(file string, content string, rule string) {
        using let fixture = SchemaFixture()
        File.WriteAllText(Path.Combine(fixture.Dir, file), content)
        fixture.Reject(rule, file)
    }

    @Theory
    @InlineData("server")
    @InlineData("session")
    @InlineData("clientSession")
    @InlineData("clientGlobal")
    @InlineData("definitions")
    public func RequiredApiGroups(group string) {
        using let fixture = SchemaFixture()
        let _ = fixture.Api.Remove(group)
        fixture.Reject("SG005", "api.schema.json#/$group")
    }

    @Theory
    @InlineData("rpcMethod", "", "SG006")
    @InlineData("rpcMethod", "\"ping2\"", "SG007")
    @InlineData("description", "", "SG008")
    @InlineData("description", "\" \"", "SG008")
    @InlineData("stability", "\"preview\"", "SG009")
    @InlineData("feature", "", "SG010")
    @InlineData("notification", "true", "SG012")
    @InlineData("notification", "\"false\"", "SG012")
    @InlineData("visibility", "\"internal\"", "SG013")
    @InlineData("visibility", "\"private\"", "SG013")
    @InlineData("handling", "\"engine\"", "SG014")
    @InlineData("handling", "\"custom\"", "SG014")
    @InlineData("feature", "\"server\"", "SG015")
    @InlineData("stability", "\"experimental\"", "SG017")
    @InlineData("access", "null", "SG018")
    @InlineData("access", "{\"administrator\":true}", "SG018")
    @InlineData("access", "{\"ownerOnly\":\"true\"}", "SG018")
    public func InvalidStableLeaf(field string, value string, rule string) {
        using let fixture = SchemaFixture()
        let leaf = fixture.Leaf("server", "ping", "ping", "stable", "core")
        if value == "" {
            let _ = leaf.Remove(field)
        } else {
            leaf[field] = JsonNode.Parse(value)
        }
        fixture.Reject(rule, "api.schema.json#/server/ping")
    }

    @Theory
    @InlineData("session", "send", "session.send", "core")
    @InlineData("clientSession", "userInput.request", "userInput.request", "prompts")
    public func SessionScopedParametersRequireSessionId(group string, name string, method string, feature string) {
        using let fixture = SchemaFixture()
        let leaf = fixture.Leaf(group, name, method, "stable", feature)
        leaf["params"] = JsonNode.Parse("{\"properties\":{\"prompt\":{\"type\":\"string\"}}}")
        fixture.Reject("SG011", "$group/$name/params/properties")
    }

    @Theory
    @InlineData("")
    @InlineData("{}")
    @InlineData("{\"$$ref\":\"#/definitions/Unknown\"}")
    @InlineData("{\"$$ref\":\"#/definitions/JsonRpcError\"}")
    @InlineData("{\"$$ref\":\"#/definitions/Loop\"}")
    @InlineData("{\"allOf\":[{}, {\"$$ref\":\"#/definitions/RequestId\"}]}")
    @InlineData("{\"anyOf\":[{\"properties\":{\"sessionId\":{}}}, {}]}")
    @InlineData("{\"oneOf\":[{}, {\"properties\":{\"sessionId\":{}}}]}")
    public func SessionParamsMustResolveAndDeclareSessionId(schema string) {
        using let fixture = SchemaFixture()
        let leaf = fixture.Leaf("session", "abort", "session.abort", "stable", "core")
        if schema == "" {
            let _ = leaf.Remove("params")
        } else {
            leaf["params"] = JsonNode.Parse(schema)
        }
        fixture.Api["definitions"]!!.AsObject()["Loop"] = JsonNode.Parse("{\"$$ref\":\"#/definitions/Loop\"}")
        fixture.Reject("SG011", "session/abort/params")
    }

    @Theory
    @InlineData("#/examples/0")
    @InlineData("#/title")
    @InlineData("#/definitions/Example/examples/0")
    @InlineData("#/definitions/Example/properties")
    public func PointersMustResolveToSchemaPositionsEvenWithSiblingSessionId(pointer string) {
        using let fixture = SchemaFixture()
        let leaf = fixture.Leaf("session", "abort", "session.abort", "stable", "core")
        leaf["params"]!!.AsObject()["$$ref"] = JsonNode.Parse("\"$pointer\"")
        fixture.Api["examples"] = JsonNode.Parse("[{\"properties\":{\"sessionId\":{}}}]")
        fixture.Api["definitions"]!!.AsObject()["Example"] = JsonNode.Parse("{\"examples\":[true],\"properties\":{}}")
        fixture.Reject("SG011", "session/abort/params")
    }

    @Fact
    public func NestedResourceCannotBorrowSessionIdFromRoot() {
        using let fixture = SchemaFixture()
        let leaf = fixture.Leaf("session", "abort", "session.abort", "stable", "core")
        fixture.Api["definitions"]!!.AsObject()["Params"] = JsonNode.Parse("{\"properties\":{\"sessionId\":{}}}")
        leaf["params"] = JsonNode.Parse(
            "{\"anyOf\":[{\"$$ref\":\"#/definitions/Params\"}," +
            "{\"$$id\":\"inner\",\"definitions\":{\"Params\":{}},\"$$ref\":\"#/definitions/Params\"}]}"
        )
        fixture.Reject("SG011", "session/abort/params")
    }

    @Theory
    @InlineData("#/$$defs/Local")
    @InlineData("#params")
    public func SessionReferencesUseEnclosingResource(pointer string) {
        using let fixture = SchemaFixture()
        let leaf = fixture.Leaf("session", "abort", "session.abort", "stable", "core")
        fixture.Api["$$defs"] = JsonNode.Parse("{\"Local\":{\"$$anchor\":\"params\"}}")
        leaf["params"] = JsonNode.Parse(
            "{\"$$id\":\"inner\",\"$$defs\":{\"Local\":{\"$$anchor\":\"params\",\"properties\":{\"sessionId\":{}}}}," +
            "\"allOf\":[{\"$$ref\":\"$pointer\"}]}"
        )
        fixture.Save()
        Assert.Empty(SchemaLint.Check(fixture.Dir))
    }

    @Fact
    public func ForwardPointerCanTargetABooleanSchemaInALaterLeaf() {
        using let fixture = SchemaFixture()
        let leaf = fixture.Leaf("session", "abort", "session.abort", "stable", "core")
        leaf["params"]!!.AsObject()["$$ref"] = JsonNode.Parse("\"#/session/send/result\"")
        let later = fixture.Leaf("session", "send", "session.send", "stable", "core")
        later["result"] = JsonNode.Parse("true")
        fixture.Save()
        Assert.Empty(SchemaLint.Check(fixture.Dir))
    }

    @Theory
    @InlineData("{\"$$ref\":\"#/definitions/Params\"}")
    @InlineData("{\"allOf\":[{}, {\"$$ref\":\"#/definitions/Params\"}]}")
    @InlineData("{\"anyOf\":[{\"$$ref\":\"#/definitions/Params\"}, {\"$$ref\":\"#/definitions/Params\"}]}")
    @InlineData("{\"oneOf\":[{\"properties\":{\"sessionId\":{}}}, {\"$$ref\":\"#/definitions/Params\"}]}")
    public func CallbackSessionIdCanComeFromComposedLocalPointers(schema string) {
        using let fixture = SchemaFixture()
        let leaf = fixture.Leaf("clientSession", "userInput.request", "userInput.request", "stable", "prompts")
        leaf["params"] = JsonNode.Parse(schema)
        fixture.Api["definitions"]!!.AsObject()["Params"] = JsonNode.Parse("{\"$$ref\":\"#/$$defs/Session~1~0/anyOf/0\"}")
        fixture.Api["$$defs"] = JsonNode.Parse("{\"Session/~\":{\"anyOf\":[{\"properties\":{\"sessionId\":{}}}]}}")
        fixture.Save()
        Assert.Empty(SchemaLint.Check(fixture.Dir))
    }

    @Theory
    @InlineData(false, false)
    @InlineData(true, true)
    @InlineData(false, true)
    public func KnownNotificationRequiresTrueAndNoResult(marked bool, hasResult bool) {
        using let fixture = SchemaFixture()
        let leaf = fixture.Leaf("clientSession", "session.event", "session.event", "stable", "core")
        if marked {
            leaf["notification"] = JsonNode.Parse("true")
        }
        if !hasResult {
            let _ = leaf.Remove("result")
        }
        fixture.Reject("SG012", "clientSession/session.event")
    }

    @Theory
    @InlineData("stable", "session.history", "SG017")
    @InlineData("experimental", "history", "SG015")
    public func UnlistedSurfaceUsesExperimentalNamespace(stability string, feature string, rule string) {
        using let fixture = SchemaFixture()
        let _ = fixture.Leaf("session", "history.read", "session.history.read", stability, feature)
        fixture.Reject(rule, "session/history.read")
    }

    @Fact
    public func EngineHooksCallbackMustBeInClientSession() {
        using let fixture = SchemaFixture()
        let leaf = fixture.Leaf("clientGlobal", "hooks.invoke", "hooks.invoke", "experimental", "hooks")
        leaf["handling"] = JsonNode.Parse("\"engine\"")
        fixture.Reject("SG014", "clientGlobal/hooks.invoke/handling")
    }

    @Fact
    public func EngineHandlesStatusButNotSessionsOpen() {
        using let fixture = SchemaFixture()
        let status = fixture.Leaf("server", "status.get", "status.get", "stable", "core")
        status["handling"] = JsonNode.Parse("\"engine\"")
        fixture.Save()
        Assert.Empty(SchemaLint.Check(fixture.Dir))
        let openSessions = fixture.Leaf("server", "sessions.open", "sessions.open", "stable", "core")
        openSessions["handling"] = JsonNode.Parse("\"engine\"")
        fixture.Reject("SG014", "server/sessions.open/handling")
    }

    @Fact
    public func CatalogFeaturesDoNotRequireAnAuthoredMethod() {
        using let fixture = SchemaFixture()
        let definitions = fixture.Api["definitions"]!!.AsObject()
        definitions["Option"] = JsonNode.Parse("{\"x-feature\":\"session.github\"}")
        definitions["Future"] = JsonNode.Parse("{\"x-feature\":\"session.canvas\"}")
        fixture.Save()
        Assert.Empty(SchemaLint.Check(fixture.Dir))
        definitions["Unknown"] = JsonNode.Parse("{\"x-feature\":\"bogus.feature\"}")
        fixture.Reject("SG016", "definitions/Unknown/x-feature")
    }

    @Fact
    public func FeatureLocationsEscapeNamesWithoutOverwritingOtherOccurrences() {
        using let fixture = SchemaFixture()
        let definitions = fixture.Api["definitions"]!!.AsObject()
        definitions["A/properties/B"] = JsonNode.Parse("{\"x-feature\":\"unknown\"}")
        definitions["A"] = JsonNode.Parse("{\"properties\":{\"B\":{\"x-feature\":\"core\"}}}")
        fixture.Reject("SG016", "definitions/A~1properties~1B/x-feature")
    }

    @Theory
    @InlineData("connect", "params", "purpose")
    @InlineData("connect", "result", "preview")
    @InlineData("session.create", "params", "extra")
    @InlineData("session.resume", "params", "name")
    @InlineData("session.send", "result", "sessionId")
    public func UnlistedMembersRequireExperimentalMarker(method string, part string, name string) {
        using let fixture = SchemaFixture()
        let leaf = fixture.Leaf("server", method, method, "stable", "core")
        let member = JsonNode.Parse("{\"properties\":{\"$name\":{}}}")!!.AsObject()
        leaf[part] = member
        fixture.Reject("SG023", "$method/$part/properties/$name")
        member["properties"]!!.AsObject()[name] = JsonNode.Parse("{\"x-stability\":\"experimental\"}")
        fixture.Save()
        Assert.Empty(SchemaLint.Check(fixture.Dir))
    }

    @Theory
    @InlineData("connect", "params", "other")
    @InlineData("connect", "result", "contractDigest")
    @InlineData("session.create", "params", "name")
    @InlineData("session.resume", "params", "continuePendingWork")
    @InlineData("session.resume", "result", "workspacePath")
    @InlineData("session.send", "params", "clientTurnId")
    @InlineData("session.send", "result", "messageId")
    public func StableMembersCannotBeDemoted(method string, part string, name string) {
        using let fixture = SchemaFixture()
        let leaf = fixture.Leaf("server", method, method, "stable", "core")
        leaf[part] = JsonNode.Parse("{\"properties\":{\"$name\":{\"x-stability\":\"experimental\"}}}")
        fixture.Reject("SG023", "$method/$part/properties/$name")
    }

    @Fact
    public func MemberRulesApplyToComposedAndReferencedParams() {
        using let fixture = SchemaFixture()
        let leaf = fixture.Leaf("session", "send", "session.send", "stable", "core")
        leaf["params"] = JsonNode.Parse("{\"allOf\":[{\"properties\":{\"sessionId\":{}}},{\"$$ref\":\"#/definitions/Options\"}]}")
        fixture.Api["definitions"]!!.AsObject()["Options"] = JsonNode.Parse("{\"properties\":{\"preview\":{}}}")
        fixture.Reject("SG023", "#/definitions/Options/properties/preview")
    }

    @Theory
    @InlineData("then")
    @InlineData("else")
    @InlineData("dependentSchemas")
    public func ConditionalMembersRequireStabilityButCannotSupplySessionId(keyword string) {
        using let fixture = SchemaFixture()
        let leaf = fixture.Leaf("session", "send", "session.send", "stable", "core")
        let parameters = leaf["params"]!!.AsObject()
        let branch = JsonNode.Parse("{\"properties\":{\"preview\":{}}}")!!.AsObject()
        if keyword == "dependentSchemas" {
            parameters[keyword] = JsonObject()
            parameters[keyword]!!.AsObject()["a~/b"] = branch
        } else {
            parameters["if"] = JsonNode.Parse("{\"required\":[\"prompt\"]}")
            parameters[keyword] = branch
        }
        let location = if keyword == "dependentSchemas" { "dependentSchemas/a~0~1b" } else { keyword }
        fixture.Reject("SG023", "params/$location/properties/preview")
        let _ = parameters.Remove("properties")
        branch["properties"] = JsonNode.Parse("{\"sessionId\":{}}")
        fixture.Reject("SG011", "session/send/params")
    }

    @Theory
    @InlineData("{\"x-stability\":\"stable\"}")
    @InlineData("{\"properties\":{\"nested\":{\"items\":{\"x-stability\":\"stable\"}}}}")
    @InlineData("{\"$$ref\":\"#/definitions/Shared\"}")
    @InlineData("{\"$$ref\":\"#shared\"}")
    @InlineData("{\"$$id\":\"inner\",\"$$defs\":{\"Local\":{\"$$anchor\":\"local\",\"x-stability\":\"stable\"}},\"$$ref\":\"#local\"}")
    public func ExperimentalLeavesCannotDeclareStableMembers(result string) {
        using let fixture = SchemaFixture()
        let leaf = fixture.Leaf("server", "preview", "preview", "experimental", "server")
        leaf["result"] = JsonNode.Parse(result)
        fixture.Api["definitions"]!!.AsObject()["Shared"] = JsonNode.Parse("{\"$$anchor\":\"shared\",\"x-stability\":\"stable\"}")
        fixture.Reject("SG023", "server/preview/result")
    }

    @Theory
    @InlineData("type", "\"invalid\"", "SG003")
    @InlineData("type", "[\"integer\",\"integer\"]", "SG003")
    @InlineData("required", "[\"x\",\"x\"]", "SG003")
    @InlineData("items", "123", "SG003")
    @InlineData("minLength", "-1", "SG003")
    @InlineData("minLength", "1.0000000000000001", "SG003")
    @InlineData("minLength", "1e-500", "SG003")
    @InlineData("minLength", "1e-99999999999", "SG003")
    @InlineData("multipleOf", "-1e-500", "SG003")
    @InlineData("multipleOf", "0e500", "SG003")
    @InlineData("x-feature", "\"unregistered\"", "SG016")
    @InlineData("x-secret", "1", "SG019")
    @InlineData("x-extensible-enum", "[]", "SG020")
    @InlineData("x-extensible-enum", "[\"x\",\"x\"]", "SG020")
    @InlineData("x-extensible-enum", "[\"\"]", "SG020")
    @InlineData("x-extensible-enum", "[42]", "SG020")
    @InlineData("deprecated", "\"yes\"", "SG021")
    @InlineData("x-stability", "\"released\"", "SG022")
    public func ChecksNestedSchemaKeywords(key string, value string, rule string) {
        using let fixture = SchemaFixture()
        fixture.Api["definitions"]!!.AsObject()["Foo"] = JsonNode.Parse("{\"anyOf\":[{\"$key\":$value}]}")
        fixture.Reject(rule, "definitions/Foo/anyOf/0/$key")
    }

    @Fact
    public func ExactNumbersAcceptTinyPositiveMultiplesAndIntegralExponents() {
        using let fixture = SchemaFixture()
        fixture.Api["definitions"]!!.AsObject()["Exact"] = JsonNode.Parse(
            "{\"multipleOf\":1e-500,\"minLength\":-0.0,\"maxItems\":1200.00e-2,\"minItems\":1.23E+2,\"maxLength\":1e99999999999}"
        )
        fixture.Save()
        Assert.Empty(SchemaLint.Check(fixture.Dir))
    }

    @Fact
    public func MethodNamesCanCoincideWithMetadataKeys() {
        using let fixture = SchemaFixture()
        fixture.Api["server"]!!.AsObject()["settings"] = JsonNode.Parse(
            "{\"access\":{\"rpcMethod\":\"settings.access\",\"description\":\"Access settings\"," +
            "\"stability\":\"experimental\",\"feature\":\"settings\",\"result\":{}}}"
        )
        fixture.Save()
        Assert.Empty(SchemaLint.Check(fixture.Dir))
    }

    @Fact
    public func AcceptsDottedAndNestedMethodsAndValidAnnotations() {
        using let fixture = SchemaFixture()
        let cancel = fixture.Leaf("server", "$/cancelRequest", "$/cancelRequest", "stable", "core")
        cancel["notification"] = JsonNode.Parse("true")
        cancel["handling"] = JsonNode.Parse("\"engine\"")
        let _ = cancel.Remove("result")
        let create = fixture.Leaf("server", "session.create", "session.create", "stable", "core")
        create["handling"] = JsonNode.Parse("\"engine\"")
        create["access"] = JsonNode.Parse("{\"localAuthority\":true,\"ownerOnly\":false,\"noExtension\":true}")
        let _ = fixture.Leaf("session", "sendAndWait", "session.sendAndWait", "stable", "sendAndWait")
        let _ = fixture.Leaf("session", "retry", "session.retry", "experimental", "session")
        let _ = fixture.Leaf("server", "reset", "reset", "experimental", "server")
        let _ = fixture.Leaf("clientGlobal", "userInput.request", "userInput.request", "stable", "prompts")
        let hooks = fixture.Leaf("clientSession", "hooks.invoke", "hooks.invoke", "experimental", "hooks")
        hooks["handling"] = JsonNode.Parse("\"engine\"")
        hooks["visibility"] = JsonNode.Parse("\"internal\"")
        fixture.Api["server"]!!.AsObject()["replay"] = JsonNode.Parse(
            "{\"scripts\":{\"add\":{\"rpcMethod\":\"replay.scripts.add\",\"description\":\"Add\"," +
            "\"stability\":\"stable\",\"feature\":\"replay\",\"result\":{\"x-feature\":\"hooks\"}}}}"
        )
        fixture.Api["definitions"]!!.AsObject()["Sample"] = JsonNode.Parse(
            "{\"properties\":{\"deprecated\":{\"x-secret\":true,\"deprecated\":false," +
            "\"x-stability\":\"stable\",\"x-extensible-enum\":[\"a\",\"b\"],\"x-feature\":\"core\"}}}"
        )
        fixture.Save()
        Assert.Empty(SchemaLint.Check(fixture.Dir))
    }
}
