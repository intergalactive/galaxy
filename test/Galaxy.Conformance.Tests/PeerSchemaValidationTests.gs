package Galaxy.Conformance.Tests

import Galaxy.Base.Processes
import Galaxy.Conformance
import Galaxy.Conformance.Peer
import Galaxy.Testing.Common
import System
import System.Collections.Generic
import System.IO
import System.Text.Json
import System.Threading
import System.Threading.Tasks
import Xunit

public class PeerSchemaValidationTests {
    @Theory
    @InlineData("session-events.schema.json", "sessionEvents", true)
    @InlineData("session-events.schema.json", "sessionEvents", false)
    @InlineData("lifecycle-diagnostics.schema.json", "lifecycleDiagnostics", false)
    public func CrossDocumentReferencesResolveAtTheirDefiningDocument(file string, key string, bundled bool) {
        using let directory = TestTempDirectory("peer-schema-refs")
        let api = "{\"server\":{\"probe\":{\"rpcMethod\":\"probe\",\"params\":{\"$$ref\":\"$file#/definitions/Probe\"}}}," +
            "\"session\":{},\"clientSession\":{},\"clientGlobal\":{}}"
        let sibling = "{\"definitions\":{\"Probe\":{\"type\":\"object\",\"required\":[\"count\"]," +
            "\"properties\":{\"count\":{\"$$ref\":\"#/definitions/Count\"}}},\"Count\":{\"type\":\"integer\"}}}"
        if bundled {
            File.WriteAllText(directory.ChildPath("bundle.json"), "{\"api\":$api,\"$key\":$sibling}")
            File.WriteAllText(directory.ChildPath("api.schema.json"), "not JSON")
        } else {
            File.WriteAllText(directory.ChildPath("api.schema.json"), api)
            File.WriteAllText(directory.ChildPath(file), sibling)
            File.WriteAllText(directory.ChildPath("remote.schema.json"), "not JSON")
        }
        let validator = ApiSchemaValidator.FromBundlePath(directory.Path)
        let pending = Dictionary[string, string](StringComparer.Ordinal)
        Assert.Equal(FrameKind.Request, validator.ValidateClientToPeer(
            PeerJson.Parse("{\"jsonrpc\":\"2.0\",\"id\":1,\"method\":\"probe\",\"params\":{\"count\":3}}"), pending))
        let ex = Assert.Throws[InvalidDataException](() -> validator.ValidateClientToPeer(
            PeerJson.Parse("{\"jsonrpc\":\"2.0\",\"id\":1,\"method\":\"probe\",\"params\":{\"count\":\"bad\"}}"), pending))
        Assert.Contains("failed schema validation", ex.Message, StringComparison.Ordinal)
    }

    @Theory
    @InlineData("1", "1.0")
    @InlineData("1e0", "1.0")
    @InlineData("1e30", "1000000000000000000000000000000")
    @InlineData("1e1000", "10e999")
    @InlineData("-0e-100", "0")
    public func RequestIds_AreValidatedAndCorrelatedAsExactIntegers(raw string, equivalent string) {
        let validator = FixtureValidator()
        let id = PeerJson.Parse(raw)
        let key = ApiSchemaValidator.RequestIdKey(id)
        Assert.Equal(ApiSchemaValidator.RequestIdKey(PeerJson.Parse(equivalent)), key)
        Assert.NotEqual(ApiSchemaValidator.RequestIdKey(PeerJson.Parse("\"$equivalent\"")), key)
        let pending = Dictionary[string, string](StringComparer.Ordinal)
        pending.Add(key, "callback.ask")
        Assert.Equal(FrameKind.Response, validator.ValidateClientToPeer(
            PeerJson.Parse("{\"jsonrpc\":\"2.0\",\"id\":$equivalent,\"error\":{\"code\":1,\"message\":\"test\"}}"), pending))
        Assert.Equal(FrameKind.Request, validator.ValidateClientToPeer(
            PeerJson.Parse("{\"jsonrpc\":\"2.0\",\"id\":$raw,\"method\":\"ping\"}"), pending))
    }

    private func FixtureBundlePath() string {
        return Path.Combine(RepoPaths.FindRepoRoot(), "conformance", "selftest", "schema", "bundle.json")
    }

    private func FixtureValidator() ApiSchemaValidator {
        return ApiSchemaValidator.FromBundlePath(FixtureBundlePath())
    }

    @Fact
    public func EmbeddedBundleLoadsByDefaultWithoutOverride() {
        let embedded = ApiSchemaValidator.FromEmbeddedBundle()
        Assert.True(embedded.HasClientToPeerMethod("connect"))
        Assert.Equal(FrameKind.Request, embedded.ValidateClientToPeer(
            PeerJson.Parse("{\"jsonrpc\":\"2.0\",\"id\":1,\"method\":\"connect\",\"params\":{}}"),
            Dictionary[string, string](StringComparer.Ordinal)
        ))
        let ex = Assert.Throws[InvalidDataException](() ->
            embedded.ValidateClientToPeer(
                PeerJson.Parse("{\"jsonrpc\":\"2.0\",\"id\":1,\"method\":\"connect\",\"params\":{\"supportedTaskKinds\":[\"invalid\"]}}"),
                Dictionary[string, string](StringComparer.Ordinal)
            )
        )
        Assert.Contains("failed schema validation", ex.Message, StringComparison.Ordinal)
    }

    @Fact
    public func EmbeddedShutdownSchemaAcceptsOptionalBooleanForceAndAnEmptyReply() {
        let embedded = ApiSchemaValidator.FromEmbeddedBundle()
        let pending = Dictionary[string, string](StringComparer.Ordinal)
        for args in []string{"{}", "{\"force\":true}"} {
            Assert.Equal(FrameKind.Request, embedded.ValidateClientToPeer(
                PeerJson.Parse("{\"jsonrpc\":\"2.0\",\"id\":1,\"method\":\"runtime.shutdown\",\"params\":$args}"), pending))
        }
        let _ = Assert.Throws[InvalidDataException](() -> embedded.ValidateClientToPeer(
            PeerJson.Parse("{\"jsonrpc\":\"2.0\",\"id\":1,\"method\":\"runtime.shutdown\",\"params\":{\"force\":\"true\"}}"), pending))
        Assert.Equal(FrameKind.Response, embedded.ValidatePeerToClient(
            PeerJson.Parse("{\"jsonrpc\":\"2.0\",\"id\":1,\"result\":{}}"), "runtime.shutdown"))
    }

    @Theory
    @InlineData("[]", "must be an object")
    @InlineData("{\"id\":1,\"method\":\"ping\"}", "jsonrpc '2.0'")
    @InlineData("{\"jsonrpc\":\"1.0\",\"id\":1,\"method\":\"ping\"}", "jsonrpc '2.0'")
    @InlineData("{\"jsonrpc\":\"2.0\",\"id\":1,\"method\":\"ping\",\"extra\":1}", "unknown JSON-RPC envelope property")
    @InlineData("{\"jsonrpc\":\"2.0\",\"id\":1,\"method\":\"unknown.method\",\"params\":{}}", "unknown method 'unknown.method'")
    @InlineData("{\"jsonrpc\":\"2.0\",\"id\":1,\"method\":\"session.event\",\"params\":{\"sessionId\":\"s\",\"event\":{}}}", "unknown method 'session.event'")
    @InlineData("{\"jsonrpc\":\"2.0\",\"method\":\"ping\",\"params\":{}}", "requires an id")
    @InlineData("{\"jsonrpc\":\"2.0\",\"id\":1,\"method\":\"clientNote\",\"params\":{\"note\":\"x\"}}", "must not include an id")
    @InlineData("{\"jsonrpc\":\"2.0\",\"id\":1.5,\"method\":\"ping\",\"params\":{}}", "must be an integer")
    @InlineData("{\"jsonrpc\":\"2.0\",\"id\":1,\"method\":\"connect\",\"params\":{\"protocolVersion\":\"one\"}}", "failed schema validation")
    @InlineData("{\"jsonrpc\":\"2.0\",\"id\":1,\"method\":\"connect\",\"params\":{}}", "failed schema validation")
    @InlineData("{\"jsonrpc\":\"2.0\",\"id\":1,\"method\":\"ping\",\"params\":{\"unexpected\":1}}", "failed schema validation")
    @InlineData("{\"jsonrpc\":\"2.0\",\"id\":1,\"method\":\"ping\",\"params\":[1]}", "must be an object")
    @InlineData("{\"jsonrpc\":\"2.0\",\"id\":1,\"method\":\"status.get\",\"params\":{\"a\":1}}", "declares no params")
    @InlineData("{\"jsonrpc\":\"2.0\",\"id\":1,\"method\":\"session.send\",\"params\":{\"prompt\":\"hi\"}}", "failed schema validation")
    @InlineData("{\"jsonrpc\":\"2.0\",\"id\":1,\"method\":\"$$/cancelRequest\",\"params\":{\"id\":1}}", "must be a notification")
    @InlineData("{\"jsonrpc\":\"2.0\",\"method\":\"$$/cancelRequest\",\"params\":{}}", "must contain 'id'")
    @InlineData("{\"jsonrpc\":\"2.0\",\"method\":\"$$/cancelRequest\",\"params\":{\"id\":1,\"extra\":2}}", "unexpected property")
    public func ClientToPeer_RejectsSchemaInvalidFrames(frameJson string, expectedDiagnostic string) {
        let validator = FixtureValidator()
        let ex = Assert.Throws[InvalidDataException](() ->
            validator.ValidateClientToPeer(PeerJson.Parse(frameJson), Dictionary[string, string](StringComparer.Ordinal)))
        Assert.Contains(expectedDiagnostic, ex.Message, StringComparison.Ordinal)
    }

    @Theory
    @InlineData("{\"jsonrpc\":\"2.0\",\"id\":1,\"result\":{\"wrong\":true}}", "callback.ask", "failed schema validation")
    @InlineData("{\"jsonrpc\":\"2.0\",\"id\":1,\"error\":{\"code\":\"bad\",\"message\":\"err\"}}", "callback.ask", "failed schema validation")
    @InlineData("{\"jsonrpc\":\"2.0\",\"id\":1,\"error\":{\"code\":-32603}}", "callback.ask", "failed schema validation")
    @InlineData("{\"jsonrpc\":\"2.0\",\"id\":1,\"error\":{\"code\":-32603,\"message\":\"err\",\"extra\":1}}", "callback.ask", "unknown property 'extra'")
    public func ClientToPeerResponse_RejectsSchemaInvalidResultOrError(frameJson string, method string, expectedDiagnostic string) {
        let validator = FixtureValidator()
        let pending = Dictionary[string, string](StringComparer.Ordinal)
        pending[ApiSchemaValidator.RequestIdKey(PeerJson.Parse("1"))] = method
        let ex = Assert.Throws[InvalidDataException](() -> validator.ValidateClientToPeer(PeerJson.Parse(frameJson), pending))
        Assert.Contains(expectedDiagnostic, ex.Message, StringComparison.Ordinal)
    }

    @Theory
    @InlineData("{\"jsonrpc\":\"2.0\",\"id\":1,\"result\":{\"ok\":\"not-bool\",\"message\":\"hi\"}}", "ping", "failed schema validation")
    @InlineData("{\"jsonrpc\":\"2.0\",\"id\":1,\"result\":{\"ok\":true}}", "ping", "failed schema validation")
    @InlineData("{\"jsonrpc\":\"2.0\",\"id\":1,\"error\":{\"code\":1.5,\"message\":\"err\"}}", "ping", "failed schema validation")
    @InlineData("{\"jsonrpc\":\"2.0\",\"id\":1,\"error\":{\"code\":-32603}}", "ping", "failed schema validation")
    @InlineData("{\"jsonrpc\":\"2.0\",\"id\":1,\"method\":\"ping\",\"params\":{}}", nil, "unknown method 'ping'")
    @InlineData("{\"jsonrpc\":\"2.0\",\"id\":1,\"method\":\"session.event\",\"params\":{\"sessionId\":\"s\",\"event\":{}}}", nil, "must not include an id")
    @InlineData("{\"jsonrpc\":\"2.0\",\"method\":\"callback.ask\",\"params\":{\"sessionId\":\"s\",\"prompt\":\"p\"}}", nil, "requires an id")
    @InlineData("{\"jsonrpc\":\"2.0\",\"method\":\"session.event\",\"params\":{\"sessionId\":\"\"}}", nil, "failed schema validation")
    public func PeerToClient_RejectsSchemaInvalidFrames(frameJson string, replyMethod string?, expectedDiagnostic string) {
        let validator = FixtureValidator()
        let ex = Assert.Throws[InvalidDataException](() -> validator.ValidatePeerToClient(PeerJson.Parse(frameJson), replyMethod))
        Assert.Contains(expectedDiagnostic, ex.Message, StringComparison.Ordinal)
    }

    @Fact
    public async func PeerEngine_RejectsSchemaInvalidClientFrameAndInvalidScriptedReply() Task {
        // 1. Client sends schema-invalid params -> peer rejects before matching.
        using let h1 = InMemoryPeerHarness()
        await h1.SendClientFrameAsync("{\"jsonrpc\":\"2.0\",\"id\":1,\"method\":\"connect\",\"params\":{\"protocolVersion\":\"bad\"}}")
        let ex1 = await Assert.ThrowsAsync[InvalidDataException](() ->
            PeerEngine(FixtureValidator(), h1.Transport, nil, TimeProvider.System, false)
                .RunAsync(PeerJson.Parse("[{\"expect\":{\"method\":\"connect\",\"as\":\"c\"}}]"), CancellationToken.None))
        Assert.Contains("failed schema validation", ex1.Message, StringComparison.Ordinal)

        // 2. Peer script has schema-invalid reply -> peer fails BEFORE writing invalid frame.
        using let h2 = InMemoryPeerHarness()
        await h2.SendClientFrameAsync("{\"jsonrpc\":\"2.0\",\"id\":1,\"method\":\"ping\",\"params\":{}}")
        let badReplyScript = PeerJson.Parse(
            "[{\"expect\":{\"method\":\"ping\",\"as\":\"p\"}}," +
            "{\"reply\":{\"to\":\"p\",\"result\":{\"ok\":\"wrong-type\",\"message\":\"x\"}}}]"
        )
        let ex2 = await Assert.ThrowsAsync[InvalidDataException](() ->
            PeerEngine(FixtureValidator(), h2.Transport, nil, TimeProvider.System, false)
                .RunAsync(badReplyScript, CancellationToken.None))
        Assert.Contains("peer->client: method 'ping' result failed schema validation", ex2.Message, StringComparison.Ordinal)
    }

    @Fact
    public async func RunnerFailsScenarioWhenClientSendsInvalidFrameOrPeerScriptsInvalidReply() Task {
        let driverPath = Path.Combine(
            AppContext.BaseDirectory,
            if OperatingSystem.IsWindows() { "galaxy-conformance-selftest-driver.exe" } else { "galaxy-conformance-selftest-driver" }
        )
        let peerPath = Path.Combine(
            AppContext.BaseDirectory,
            if OperatingSystem.IsWindows() { "galaxy-conformance-peer.exe" } else { "galaxy-conformance-peer" }
        )
        let peerOpts = PeerLaunchOptions(peerPath, FixtureBundlePath())
        let supervisor = ContainmentLaunch(RepoPaths.ResolveDotnetPath(), []string{Path.Combine(AppContext.BaseDirectory, "Galaxy.Conformance.Runner.dll")})

        // 1. Client sends schema-invalid params (protocolVersion is string instead of integer).
        using let dir1 = TestTempDirectory("schema-invalid-client")
        let invalidClientScenario = SuiteJson.Parse(
            "{\"id\":\"selftest-901\",\"title\":\"invalid client frame\",\"tier\":\"wire\",\"covers\":[\"16 §12.6\"]," +
            "\"steps\":[" +
            "{\"op\":\"client.new\"},{\"op\":\"client.start\"}," +
            "{\"op\":\"rpc\",\"args\":{\"method\":\"connect\",\"params\":{\"protocolVersion\":\"bad\"}}}," +
            "{\"op\":\"client.stop\"}" +
            "]," +
            "\"peer\":[{\"expect\":{\"method\":\"connect\",\"as\":\"c\"}},{\"reply\":{\"to\":\"c\",\"result\":{\"protocolVersion\":1,\"serverName\":\"peer\"}}}]}"
        )
        let res1 = await ScenarioRunner("selftest", TimeProvider.System, peerOpts)
            .RunDriverAsync(driverPath, supervisor, invalidClientScenario, dir1.ChildPath("data"))
        Assert.Null(res1.Error)
        Assert.NotNull(res1.Failure)
        Assert.Contains("peer incarnation 0: script failed", res1.Failure!!, StringComparison.Ordinal)

        // 2. Peer script attempts to send schema-invalid reply result.
        using let dir2 = TestTempDirectory("schema-invalid-reply")
        let invalidReplyScenario = SuiteJson.Parse(
            "{\"id\":\"selftest-902\",\"title\":\"invalid scripted reply\",\"tier\":\"wire\",\"covers\":[\"16 §12.6\"]," +
            "\"steps\":[" +
            "{\"op\":\"client.new\"},{\"op\":\"client.start\"}," +
            "{\"op\":\"rpc\",\"args\":{\"method\":\"ping\",\"params\":{\"message\":\"hi\"}}}," +
            "{\"op\":\"client.stop\"}" +
            "]," +
            "\"peer\":[{\"expect\":{\"method\":\"ping\",\"as\":\"p\"}},{\"reply\":{\"to\":\"p\",\"result\":{\"ok\":\"not-a-bool\",\"message\":\"hi\"}}}]}"
        )
        let res2 = await ScenarioRunner("selftest", TimeProvider.System, peerOpts)
            .RunDriverAsync(driverPath, supervisor, invalidReplyScenario, dir2.ChildPath("data"))
        Assert.Null(res2.Error)
        Assert.NotNull(res2.Failure)
        Assert.Contains("peer incarnation 0: script failed", res2.Failure!!, StringComparison.Ordinal)
    }
}
