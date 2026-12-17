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
        leaf["params"] = JsonNode.Parse("{\"properties\":{\"value\":{\"type\":\"number\"}}}")
        fixture.Reject("SG011", "$group/$name/params/properties")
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

    @Theory
    @InlineData("type", "\"invalid\"", "SG003")
    @InlineData("type", "[\"integer\",\"integer\"]", "SG003")
    @InlineData("required", "[\"x\",\"x\"]", "SG003")
    @InlineData("items", "123", "SG003")
    @InlineData("minLength", "-1", "SG003")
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
