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

    @Fact
    public func InProcessOnlyMethodsCannotBeWireLeaves() {
        using let fixture = SchemaFixture()
        let _ = fixture.Leaf("session", "mcp.getAgentTools", "session.mcp.getAgentTools", "experimental", "session.mcp")
        fixture.Reject("SG005", "in-process-only method 'session.mcp.getAgentTools'")
    }

    @Theory
    @InlineData("true")
    @InlineData("\" \"")
    public func WireImplementationOverrideMustBeNonEmptyText(value string) {
        using let fixture = SchemaFixture()
        let leaf = fixture.Leaf("server", "preview", "preview", "experimental", "server")
        leaf["implName"] = JsonNode.Parse(value)
        fixture.Reject("SG005", "/server/preview/implName")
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
        if group == "definitions" {
            // Removing the group also dangles real production references; isolate the missing-group rule.
            let _ = fixture.Api["server"]!!.AsObject().Remove("connect")
            let _ = fixture.Api["clientGlobal"]!!.AsObject().Remove("host.event")
        }
        let _ = fixture.Api.Remove(group)
        fixture.Reject("SG005", "api.schema.json#/$group")
    }

    @Fact
    public func ServerAndSessionCannotShareAnIncomingWireName() {
        using let fixture = SchemaFixture()
        let _ = fixture.Leaf("server", "session.send", "session.send", "stable", "core")
        let _ = fixture.Leaf("session", "send", "session.send", "stable", "core")
        fixture.Reject("SG005", "session/send")
    }

    @Fact
    public func CallbackScopesCannotShareAnOutgoingWireName() {
        using let fixture = SchemaFixture()
        let _ = fixture.Leaf("clientSession", "userInput.request", "userInput.request", "stable", "prompts")
        let _ = fixture.Leaf("clientGlobal", "userInput.request", "userInput.request", "stable", "prompts")
        fixture.Reject("SG005", "clientGlobal/userInput.request")
    }

    @Fact
    public func ExperimentalCallbackCanShareAnIncomingStableName() {
        using let fixture = SchemaFixture()
        let _ = fixture.Leaf("server", "connect", "connect", "stable", "core")
        let callback = fixture.Leaf("clientGlobal", "connect", "connect", "experimental", "connect")
        callback["params"] = JsonNode.Parse("{\"properties\":{\"token\":{\"x-stability\":\"experimental\"}}}")
        callback["result"] = JsonNode.Parse("{\"properties\":{\"preview\":{}}}")
        fixture.Save()
        Assert.Empty(fixture.ProtocolErrors())

        callback["result"] = JsonNode.Parse("{\"properties\":{\"ok\":{\"x-stability\":\"stable\"}}}")
        fixture.Reject("SG023", "clientGlobal/connect/result/properties/ok")
    }

    @Fact
    public func RequestAndNotificationRulesDoNotCrossDirections() {
        using let fixture = SchemaFixture()
        let _ = fixture.Leaf("server", "session.event", "session.event", "experimental", "session")
        let callback = fixture.Leaf("clientSession", "connect", "connect", "experimental", "connect")
        callback["notification"] = JsonNode.Parse("true")
        let _ = callback.Remove("result")
        fixture.Save()
        Assert.Empty(fixture.ProtocolErrors())
    }

    @Theory
    @InlineData("bar")
    @InlineData("params")
    public func LeafCannotAlsoContainAnotherMethod(child string) {
        using let fixture = SchemaFixture()
        let leaf = fixture.Leaf("server", "foo", "foo", "experimental", "server")
        leaf[child] = JsonNode.Parse(
            "{\"rpcMethod\":\"foo.$child\",\"description\":\"Nested\",\"feature\":\"foo\",\"stability\":\"experimental\",\"result\":{}}"
        )
        fixture.Reject("SG005", "server/foo/$child")
    }

    @Theory
    @InlineData("foo. .bar")
    @InlineData(" .foo")
    @InlineData("foo. ")
    public func DottedMethodSegmentsCannotBeWhitespace(name string) {
        using let fixture = SchemaFixture()
        let _ = fixture.Leaf("server", name, name, "experimental", "server")
        fixture.Reject("SG005", "server/$name")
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
    @InlineData("handleHumanAskUser")
    @InlineData("handleHumanUserInput")
    @InlineData("handleHumanExitPlanMode")
    public func HumanUiMethodsRequireOwnerOnly(name string) {
        using let fixture = SchemaFixture()
        let leaf = fixture.Leaf("session", "ui.$name", "session.ui.$name", "experimental", "session.ui")
        for access in []string{"", "{}", "{\"ownerOnly\":false}"} {
            if access != "" {
                leaf["access"] = JsonNode.Parse(access)
            }
            fixture.Reject("SG018", "session/ui.$name/access/ownerOnly")
        }
        leaf["access"] = JsonNode.Parse("{\"ownerOnly\":true}")
        fixture.Save()
        Assert.Empty(SchemaLint.Check(fixture.Dir))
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
    @InlineData("session", "abort", "session.abort", "SG011", "session/abort/params/properties")
    @InlineData("server", "session.resume", "session.resume", "SG023", "cyclic reference")
    public func ParamsRejectCyclesThroughReferencedAllOfChildren(group string, name string, method string, rule string, expected string) {
        using let fixture = SchemaFixture()
        let leaf = fixture.Leaf(group, name, method, "stable", "core")
        leaf["params"] = JsonNode.Parse("{\"$$ref\":\"#/definitions/Params/allOf/0\"}")
        fixture.Api["definitions"]!!.AsObject()["Params"] = JsonNode.Parse(
            "{\"properties\":{\"sessionId\":{}},\"allOf\":[{\"$$ref\":\"#/definitions/Params\"}]}"
        )
        fixture.Reject(rule, expected)
    }

    @Theory
    @InlineData("#/definitions/Unknown")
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
        fixture.Save()
        let errors = fixture.ProtocolErrors()
        Assert.Equal(2, errors.Length)
        Assert.Contains(errors, e -> e.StartsWith("SG011 api.schema.json#/session/abort/params/properties", StringComparison.Ordinal))
        Assert.Contains(errors, e -> e.StartsWith("SG023 api.schema.json#/session/abort/params/$$ref", StringComparison.Ordinal))
    }

    @Theory
    @InlineData("server", "connect", "result", "core")
    @InlineData("server", "session.create", "params", "core")
    @InlineData("server", "session.resume", "result", "core")
    @InlineData("session", "send", "result", "core")
    @InlineData("clientSession", "userInput.request", "result", "prompts")
    @InlineData("clientGlobal", "userInput.request", "params", "prompts")
    public func DanglingApiReferenceReportsAuthoredLocation(group string, name string, part string, feature string) {
        using let fixture = SchemaFixture()
        let method = if group == "session" { "session.$name" } else { name }
        let leaf = fixture.Leaf(group, name, method, "stable", feature)
        leaf[part] = JsonNode.Parse("{\"$$ref\":\"#/definitions/Missing\"}")
        fixture.Reject("SG023", "$group/$name/$part/$$ref")
    }

    @Theory
    @InlineData("params", "other.json#/definitions/Options")
    @InlineData("result", "#/definitions/Loop")
    public func PartialSurfacesMustResolveMemberSchemas(part string, reference string) {
        using let fixture = SchemaFixture()
        let leaf = fixture.Leaf("server", "connect", "connect", "stable", "core")
        fixture.Api["definitions"]!!.AsObject()["Loop"] = JsonNode.Parse("{\"$$ref\":\"#/definitions/Loop\"}")
        leaf[part] = JsonNode.Parse("{\"allOf\":[{\"$$ref\":\"$reference\"}]}")
        fixture.Reject("SG023", "server/connect/$part/allOf/0")
    }

    @Fact
    public func ExperimentalCallbackChecksNestedReferences() {
        using let fixture = SchemaFixture()
        let leaf = fixture.Leaf("clientSession", "hooks.invoke", "hooks.invoke", "experimental", "hooks")
        leaf["params"]!!.AsObject()["properties"]!!.AsObject()["value"] = JsonNode.Parse("{\"$$ref\":\"#missing\"}")
        fixture.Reject("SG023", "clientSession/hooks.invoke/params/properties/value/$$ref")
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
        Assert.Empty(fixture.ProtocolErrors())
    }

    @Fact
    public func ForwardPointerCanTargetABooleanSchemaInALaterLeaf() {
        using let fixture = SchemaFixture()
        let leaf = fixture.Leaf("session", "abort", "session.abort", "stable", "core")
        leaf["params"]!!.AsObject()["$$ref"] = JsonNode.Parse("\"#/session/send/result\"")
        let later = fixture.Leaf("session", "send", "session.send", "stable", "core")
        later["result"] = JsonNode.Parse("true")
        fixture.Save()
        Assert.Empty(fixture.ProtocolErrors())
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
        Assert.Empty(fixture.ProtocolErrors())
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
        let status = fixture.Api["server"]!!["status"]!!["get"]!!
        Assert.Equal("engine", status["handling"]!!.GetValue[string]())
        Assert.Empty(fixture.ProtocolErrors())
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
        Assert.Empty(fixture.ProtocolErrors())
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
    @InlineData("connect", "params", "previewMode")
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
        Assert.Empty(fixture.ProtocolErrors())
    }

    @Theory
    @InlineData("connect", "params", "token")
    @InlineData("connect", "params", "clientInfo")
    @InlineData("connect", "params", "supportedTaskKinds")
    @InlineData("connect", "params", "encodings")
    @InlineData("connect", "params", "experimental")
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

    @Fact
    public func EmptyRefResolvesToEnclosingResource() {
        using let fixture = SchemaFixture()
        let definitions = fixture.Api["definitions"]!!.AsObject()
        definitions["SessionBox"] = JsonNode.Parse(
            "{\"$$id\":\"box\",\"properties\":{\"sessionId\":{}},\"$$defs\":{\"Self\":{\"$$ref\":\"\"}}}"
        )
        definitions["PreviewBox"] = JsonNode.Parse(
            "{\"$$id\":\"preview-box\",\"properties\":{\"preview\":{}},\"$$defs\":{\"Self\":{\"$$ref\":\"\"}}}"
        )
        let connect = fixture.Leaf("server", "connect", "connect", "stable", "core")
        connect["params"] = JsonNode.Parse("{\"$$ref\":\"\"}")
        let abort = fixture.Leaf("session", "abort", "session.abort", "stable", "core")
        abort["params"] = JsonNode.Parse("{\"$$ref\":\"#/definitions/SessionBox/$$defs/Self\"}")
        fixture.Save()
        Assert.Empty(fixture.ProtocolErrors())

        connect["params"] = JsonNode.Parse("{\"$$ref\":\"#/definitions/PreviewBox/$$defs/Self\"}")
        fixture.Reject("SG023", "properties/preview")
    }

    @Theory
    @InlineData("{\"$$ref\":\"#/definitions/Exp\"}")
    @InlineData("{\"allOf\":[{\"type\":\"string\"},{\"$$ref\":\"#/definitions/Exp\"}]}")
    @InlineData("{\"anyOf\":[{\"type\":\"string\"},{\"x-stability\":\"experimental\"}]}")
    @InlineData("{\"oneOf\":[{\"type\":\"string\"},{\"$$ref\":\"#/definitions/Exp\"}]}")
    @InlineData("{\"if\":{\"type\":\"string\"},\"then\":{\"$$ref\":\"#/definitions/Exp\"}}")
    @InlineData("{\"$$recursiveRef\":\"#/definitions/Exp\"}")
    public func StableMemberCannotBeExperimentalViaRefOrComposition(memberSchema string) {
        using let fixture = SchemaFixture()
        let leaf = fixture.Leaf("server", "connect", "connect", "stable", "core")
        fixture.Api["definitions"]!!.AsObject()["Exp"] = JsonNode.Parse("{\"type\":\"string\",\"x-stability\":\"experimental\"}")
        leaf["params"] = JsonNode.Parse("{\"properties\":{\"token\":$memberSchema}}")
        fixture.Reject("SG023", "connect/params/properties/token")
    }

    @Theory
    @InlineData("then")
    @InlineData("else")
    public func OrphanBranchesDoNotParticipateInRpcShapeOrMemberStability(branchKeyword string) {
        using let fixture = SchemaFixture()
        let abort = fixture.Leaf("session", "abort", "session.abort", "stable", "core")
        let parameters = abort["params"]!!.AsObject()
        parameters[branchKeyword] = JsonNode.Parse("{\"$$ref\":\"#/session/abort/params\"}")
        let connect = fixture.Leaf("server", "connect", "connect", "stable", "core")
        connect["params"] = JsonNode.Parse("{\"properties\":{\"token\":{\"$branchKeyword\":{\"x-stability\":\"experimental\"}}}}")
        let preview = fixture.Leaf("server", "preview", "preview", "experimental", "server")
        preview["result"] = JsonNode.Parse("{\"$branchKeyword\":{\"x-stability\":\"stable\"}}")
        fixture.Save()
        Assert.Empty(fixture.ProtocolErrors())

        parameters[branchKeyword] = JsonNode.Parse("17")
        fixture.Reject("SG003", "/session/abort/params/$branchKeyword")
    }

    @Fact
    public func MemberStabilityIgnoresChildPropertiesAndChecksComposedExperimentalMembers() {
        using let fixture = SchemaFixture()
        let leaf = fixture.Leaf("server", "connect", "connect", "stable", "core")
        let definitions = fixture.Api["definitions"]!!.AsObject()
        definitions["ClientInfo"] = JsonNode.Parse(
            "{\"type\":\"object\",\"properties\":{\"editorName\":{\"type\":\"string\"},\"beta\":{\"x-stability\":\"experimental\"}}}"
        )
        definitions["Exp"] = JsonNode.Parse("{\"type\":\"string\",\"x-stability\":\"experimental\"}")
        definitions["StableVal"] = JsonNode.Parse("{\"type\":\"string\",\"x-stability\":\"stable\"}")
        leaf["params"] = JsonNode.Parse(
            "{\"properties\":{\"clientInfo\":{\"$$ref\":\"#/definitions/ClientInfo\"}," +
            "\"purpose\":{\"allOf\":[{\"type\":\"string\"},{\"$$ref\":\"#/definitions/Exp\"}]}}}"
        )
        fixture.Save()
        Assert.Empty(fixture.ProtocolErrors())

        leaf["params"] = JsonNode.Parse(
            "{\"properties\":{\"purpose\":{\"anyOf\":[{\"type\":\"string\"},{\"x-stability\":\"experimental\"}]}}}"
        )
        fixture.Reject("SG023", "connect/params/properties/purpose")

        leaf["params"] = JsonNode.Parse("{\"properties\":{\"purpose\":{\"$$ref\":\"#/definitions/StableVal\"}}}")
        fixture.Reject("SG023", "connect/params/properties/purpose")
    }

    @Fact
    public func ExperimentalMemberRejectsCycleThroughReferencedAllOfChild() {
        using let fixture = SchemaFixture()
        let leaf = fixture.Leaf("server", "connect", "connect", "stable", "core")
        leaf["params"] = JsonNode.Parse("{\"properties\":{\"purpose\":{\"$$ref\":\"#/definitions/Purpose/allOf/0\"}}}")
        fixture.Api["definitions"]!!.AsObject()["Purpose"] = JsonNode.Parse(
            "{\"allOf\":[{\"$$ref\":\"#/definitions/Purpose\"}]}"
        )
        fixture.Save()
        let errors = fixture.ProtocolErrors()
        Assert.Single(errors)
        Assert.StartsWith("SG023 api.schema.json#/server/connect/params/properties/purpose", errors[0], StringComparison.Ordinal)
        Assert.Contains("cyclic reference", errors[0], StringComparison.Ordinal)
    }

    @Theory
    @InlineData("{\"$$recursiveRef\":\"#/definitions/Options\"}", "properties/preview")
    @InlineData("{\"$$recursiveRef\":\"other.json#\"}", "connect/params/$$recursiveRef")
    @InlineData("{\"$$recursiveRef\":\"#/definitions/NonRootAnchor\"}", "connect/params/$$recursiveRef")
    @InlineData("{\"$$recursiveRef\":\"#/definitions/RootAnchor\"}", "connect/params/$$recursiveRef")
    @InlineData("{\"properties\":{\"token\":{\"$$recursiveRef\":\"other.json#\"}}}", "connect/params/properties/token/$$recursiveRef")
    @InlineData("{\"$$id\":\"urn:outer\",\"$$recursiveAnchor\":true,\"properties\":{\"token\":{}},\"$$defs\":{\"Inner\":{\"$$id\":\"urn:inner\",\"$$recursiveAnchor\":true,\"$$recursiveRef\":\"#\"}},\"allOf\":[{\"$$ref\":\"#/$$defs/Inner\"}]}", "$$recursiveRef")
    public func PartialSurfaceChecksRecursiveRefs(paramsSchema string, expectedLocation string) {
        using let fixture = SchemaFixture()
        let leaf = fixture.Leaf("server", "connect", "connect", "stable", "core")
        let definitions = fixture.Api["definitions"]!!.AsObject()
        definitions["Options"] = JsonNode.Parse("{\"properties\":{\"preview\":{}}}")
        definitions["NonRootAnchor"] = JsonNode.Parse("{\"$$recursiveAnchor\":true}")
        definitions["RootAnchor"] = JsonNode.Parse("{\"$$id\":\"urn:root\",\"$$recursiveAnchor\":true,\"properties\":{\"preview\":{}}}")
        leaf["params"] = JsonNode.Parse(paramsSchema)
        fixture.Reject("SG023", expectedLocation)
    }

    @Theory
    @InlineData("{\"x-stability\":\"stable\"}")
    @InlineData("{\"properties\":{\"nested\":{\"items\":{\"x-stability\":\"stable\"}}}}")
    @InlineData("{\"$$ref\":\"#/definitions/Shared\"}")
    @InlineData("{\"$$ref\":\"#shared\"}")
    @InlineData("{\"$$id\":\"inner\",\"$$defs\":{\"Local\":{\"$$anchor\":\"local\",\"x-stability\":\"stable\"}},\"$$ref\":\"#local\"}")
    @InlineData("{\"$$recursiveRef\":\"#/definitions/Shared\"}")
    @InlineData("{\"$$recursiveRef\":\"other.json#\"}")
    @InlineData("{\"$$recursiveRef\":\"#/definitions/NonRootAnchor\"}")
    @InlineData("{\"$$ref\":\"#/definitions/Box/$$defs/Self\"}")
    public func ExperimentalLeavesCannotDeclareStableMembers(result string) {
        using let fixture = SchemaFixture()
        let leaf = fixture.Leaf("server", "preview", "preview", "experimental", "server")
        leaf["result"] = JsonNode.Parse(result)
        let definitions = fixture.Api["definitions"]!!.AsObject()
        definitions["Shared"] = JsonNode.Parse("{\"$$anchor\":\"shared\",\"x-stability\":\"stable\"}")
        definitions["NonRootAnchor"] = JsonNode.Parse("{\"$$recursiveAnchor\":true}")
        definitions["Box"] = JsonNode.Parse(
            "{\"$$id\":\"urn:box\",\"$$recursiveAnchor\":true,\"properties\":{\"ok\":{\"x-stability\":\"stable\"}}," +
            "\"$$defs\":{\"Self\":{\"$$recursiveRef\":\"#\"}}}"
        )
        fixture.Reject("SG023", "server/preview/result")
    }

    @Fact
    public func ExperimentalLeafRejectsUnverifiableNonFragmentRef() {
        using let fixture = SchemaFixture()
        let leaf = fixture.Leaf("server", "preview", "preview", "experimental", "server")
        leaf["result"] = JsonNode.Parse("{\"$$ref\":\"urn:shared\"}")
        fixture.Api["definitions"]!!.AsObject()["Shared"] = JsonNode.Parse(
            "{\"$$id\":\"urn:shared\",\"x-stability\":\"stable\"}"
        )
        fixture.Reject("SG023", "server/preview/result/$$ref")
    }

    @Fact
    public func ExperimentalLeafAcceptsCleanRecursiveAnchorSchema() {
        using let fixture = SchemaFixture()
        let leaf = fixture.Leaf("server", "preview", "preview", "experimental", "server")
        leaf["result"] = JsonNode.Parse(
            "{\"$$id\":\"urn:tree\",\"$$recursiveAnchor\":true,\"type\":\"object\"," +
            "\"properties\":{\"child\":{\"$$recursiveRef\":\"#\"}}}"
        )
        fixture.Save()
        Assert.Empty(fixture.ProtocolErrors())
    }

    @Fact
    public func NestedResourceMustDeclareDraft201909() {
        using let fixture = SchemaFixture()
        let definitions = fixture.Api["definitions"]!!.AsObject()
        definitions["Nested"] = JsonNode.Parse(
            "{\"$$id\":\"inner\",\"$$schema\":\"https://json-schema.org/draft/2020-12/schema\",\"prefixItems\":42}"
        )
        fixture.Reject("SG002", "definitions/Nested/$$schema")

        definitions["Nested"] = JsonNode.Parse(
            "{\"$$id\":\"inner\",\"$$schema\":\"https://json-schema.org/draft/2019-09/schema\"}"
        )
        fixture.Save()
        Assert.Empty(fixture.ProtocolErrors())
    }

    @Theory
    @InlineData("type", "\"invalid\"", "SG003")
    @InlineData("type", "[\"integer\",\"integer\"]", "SG003")
    @InlineData("required", "[\"x\",\"x\"]", "SG003")
    @InlineData("items", "123", "SG003")
    @InlineData("$$schema", "\"https://json-schema.org/draft/2020-12/schema\"", "SG002")
    @InlineData("$$id", "\"http://[\"", "SG003")
    @InlineData("$$id", "\"relative#fragment\"", "SG003")
    @InlineData("$$id", "\"relative%0G\"", "SG003")
    @InlineData("$$ref", "\"http://[not-ip]/x\"", "SG003")
    @InlineData("$$ref", "\"https://a@b@host/x\"", "SG003")
    @InlineData("$$ref", "\"//host:port/x\"", "SG003")
    @InlineData("$$ref", "\"1bad:scheme\"", "SG003")
    @InlineData("$$ref", "\"#/definitions/with space\"", "SG003")
    @InlineData("$$ref", "\"bad\\n\"", "SG003")
    @InlineData("$$ref", "\"bad%a\"", "SG003")
    @InlineData("$$ref", "\"foo[bar]\"", "SG003")
    @InlineData("$$ref", "\"other#bad#fragment\"", "SG003")
    @InlineData("$$recursiveRef", "\"bad reference\"", "SG003")
    @InlineData("$$recursiveRef", "\"http://[\"", "SG003")
    @InlineData("$$anchor", "\"item\\n\"", "SG003")
    @InlineData("$$vocabulary", "{\"relative\":true}", "SG003")
    @InlineData("$$vocabulary", "{\"//example.com/vocab\":true}", "SG003")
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
    public func AcceptsVocabularyKeysWithUriSchemes() {
        using let fixture = SchemaFixture()
        fixture.Api["definitions"]!!.AsObject()["Meta"] = JsonNode.Parse(
            "{\"$$vocabulary\":{\"https://json-schema.org/draft/2019-09/vocab/core\":true,\"urn:example:vocab\":false}}"
        )
        fixture.Save()
        Assert.Empty(fixture.ProtocolErrors())
    }

    @Theory
    @InlineData("urn:example:contract")
    @InlineData("../other/file%20name.json?x=1&y=a/b?#/definitions/X")
    @InlineData("//name:pass@[2001:db8::1]:8080/schema")
    @InlineData("https://[v1.ab:c]/schema")
    @InlineData("file:///path/to/schema")
    public func AcceptsUriReferencesWithoutFetchingThem(reference string) {
        using let fixture = SchemaFixture()
        fixture.Api["definitions"]!!.AsObject()["Foo"] = JsonNode.Parse("{\"$$id\":\"relative#\",\"$$ref\":\"$reference\"}")
        fixture.Save()
        Assert.Empty(fixture.ProtocolErrors())
    }

    @Fact
    public func ExactNumbersAcceptTinyPositiveMultiplesAndIntegralExponents() {
        using let fixture = SchemaFixture()
        fixture.Api["definitions"]!!.AsObject()["Exact"] = JsonNode.Parse(
            "{\"multipleOf\":1e-500,\"minLength\":-0.0,\"maxItems\":1200.00e-2,\"minItems\":1.23E+2,\"maxLength\":1e99999999999}"
        )
        fixture.Save()
        Assert.Empty(fixture.ProtocolErrors())
    }

    @Fact
    public func MethodNamesCanCoincideWithMetadataKeys() {
        using let fixture = SchemaFixture()
        fixture.Api["server"]!!.AsObject()["settings"] = JsonNode.Parse(
            "{\"access\":{\"rpcMethod\":\"settings.access\",\"description\":\"Access settings\"," +
            "\"stability\":\"experimental\",\"feature\":\"settings\",\"result\":{}}}"
        )
        fixture.Save()
        Assert.Empty(fixture.ProtocolErrors())
    }

    @Fact
    public func AcceptsDottedAndNestedMethodsAndValidAnnotations() {
        using let fixture = SchemaFixture()
        let cancel = fixture.Leaf("server", "$/cancelRequest", "$/cancelRequest", "stable", "core")
        cancel["notification"] = JsonNode.Parse("true")
        cancel["handling"] = JsonNode.Parse("\"engine\"")
        let _ = cancel.Remove("result")
        fixture.Api["clientGlobal"]!!.AsObject()["$/cancelRequest"] = cancel.DeepClone()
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
        Assert.Empty(fixture.ProtocolErrors())
    }
}
