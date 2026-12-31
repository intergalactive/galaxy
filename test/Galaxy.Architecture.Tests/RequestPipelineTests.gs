package Galaxy.Architecture.Tests

import Galaxy.Base
import Galaxy.Base.Concurrency
import Galaxy.Base.Configuration
import Galaxy.Base.Protocol
import Galaxy.Base.Strings
import Galaxy.Base.Time
import Galaxy.Conformance.Peer
import Galaxy.Contracts
import Galaxy.Runtime
import Galaxy.Runtime.Core
import Galaxy.Testing.Common
import System
import System.Buffers
import System.Collections.Generic
import System.IO
import System.IO.Pipelines
import System.Linq
import System.Security.Cryptography
import System.Text
import System.Text.Json
import System.Threading
import System.Threading.Channels
import System.Threading.Tasks
import Xunit

public class RequestPipelineTests {
    @Fact
    public async func TcpTokenAdmissionRequiresASuccessfulConnect() Task {
        let notices = List[string]()
        let observed = Signal()
        let hooks = RequestPipelineHooks{OnNotification: (method, _, _) -> {
            notices.Add(method)
            if method == "fixture.after" { observed.SetResult() }
            return Task.CompletedTask
        }}
        await using let engine = RuntimeHost.Process.OpenEngine(LaunchConfiguration(dataDirectory: AppContext.BaseDirectory),
            requestHooks: hooks, connectionToken: ConnectionToken.From("t"))
        using let connection = engine.OpenConnection(authenticated: true)
        await using let host = WireHost(connection)
        Assert.Equal(ConnectionPhase.Unauthenticated, connection.Phase)
        await host.SendAsync("{\"jsonrpc\":\"2.0\",\"method\":\"fixture.before\"}")
        connection.EnqueueHostEvent(Encoding.UTF8.GetBytes("{\"jsonrpc\":\"2.0\",\"method\":\"fixture.outbound\"}"))
        await host.SendAsync(RequestBody("1", "ping"))
        Error(await host.ReadAsync(), "1", -32001, "AUTHENTICATION_REQUIRED")
        await host.SendAsync(RequestBody("2", "fixture.unknown"))
        Error(await host.ReadAsync(), "2", -32001, "AUTHENTICATION_REQUIRED")
        let authenticationFailed = InterfaceStrings.Format("S02-006")
        var id = 2
        for args in []string{"{\"token\":\"u\"}", "{}"} {
            id++
            await host.SendAsync(RequestBody("$id", "connect", args))
            Error(await host.ReadAsync(), "$id", -32002, authenticationFailed)
        }
        await host.SendAsync(RequestBody("6", "connect", "{\"token\":\"t\",\"experimental\":1}"))
        Error(await host.ReadAsync(), "6", -32602, "Invalid params")
        Assert.Equal(ConnectionPhase.Unauthenticated, connection.Phase)
        await host.SendAsync(RequestBody("7", "connect", "{\"token\":\"t\"}"))
        let accepted = await host.ReadAsync()
        Assert.True(accepted.TryGetProperty("result", out let negotiated), accepted.GetRawText())
        Assert.True(negotiated.GetProperty("ok").GetBoolean())
        Assert.Equal(ConnectionPhase.Active, connection.Phase)
        await host.SendAsync(RequestBody("8", "connect"))
        Error(await host.ReadAsync(), "8", -32002, authenticationFailed)
        await host.SendAsync(RequestBody("9", "ping"))
        Assert.Equal("pong", (await host.ReadAsync()).GetProperty("result").GetProperty("message").GetString())
        await host.SendAsync("{\"jsonrpc\":\"2.0\",\"method\":\"fixture.after\"}")
        await observed.Task.WaitAsync(HangLimit)
        Assert.Equal([]string{"fixture.after"}, notices.ToArray())
    }

    @Theory
    @InlineData(nil)
    @InlineData("")
    public async func TcpWithoutANonEmptyConfiguredTokenIsUngated(token string?) Task {
        await using let engine = RuntimeHost.Process.OpenEngine(LaunchConfiguration(), connectionToken: ConnectionToken.From(token))
        using let connection = engine.OpenConnection()
        await using let host = WireHost(connection)
        Assert.Equal(ConnectionPhase.Active, connection.Phase)
        await host.SendAsync(RequestBody("1", "ping"))
        Assert.Equal("pong", (await host.ReadAsync()).GetProperty("result").GetProperty("message").GetString())
    }

    @Theory
    @InlineData(false, -32602)
    @InlineData(true, -32002)
    public async func ConnectRejectsPresentNonStringTokens(gated bool, code int32) Task {
        let token = if gated { ConnectionToken.From("t") } else { nil }
        await using let engine = RuntimeHost.Process.OpenEngine(LaunchConfiguration(dataDirectory: AppContext.BaseDirectory),
            connectionToken: token)
        using let connection = engine.OpenConnection()
        await using let host = WireHost(connection)
        await host.SendAsync(RequestBody("1", "connect", "{\"token\":null}"))
        Error(await host.ReadAsync(), "1", code, gated ? InterfaceStrings.Format("S02-006") : "Invalid params")
    }

    @Theory
    @InlineData("t", true)
    @InlineData("u", false)
    @InlineData("tt", false)
    public func ConnectionTokenComparesFixedSizeDigests(candidate string, expected bool) {
        Assert.Equal(32, ConnectionToken.Hash("t").Length)
        Assert.Equal(32, ConnectionToken.Hash(candidate).Length)
        Assert.Equal(expected, ConnectionToken.From("t")!!.Matches(candidate))
    }

    @Fact
    public async func FramedConnectReportsLaunchConfigurationAndNegotiatesConnectionState() Task {
        let data = Path.Combine(AppContext.BaseDirectory, "handshake-data")
        let first = Path.Combine(data, "first")
        let second = Path.Combine(data, "second")
        let launch = LaunchConfiguration(dataDirectory: data, configSources: []string{first, second},
            proxyMode: ProxyMode.Ambient, logLevel: RuntimeLogLevel.Warn,
            offline: true, offlineAllowedHosts: []string{"example.test"}, keepOwnerlessSessions: TimeSpan.FromSeconds(7),
            automationsEnabled: true)
        await using let engine = RuntimeHost.Process.OpenEngine(launch)
        using let connection = engine.OpenConnection()
        await using let host = WireHost(connection)
        await host.SendAsync(RequestBody("1", "connect"))
        let result = (await host.ReadAsync()).GetProperty("result")
        Assert.True(result.GetProperty("ok").GetBoolean())
        Assert.Equal(1, result.GetProperty("protocolVersion").GetInt32())
        Assert.Equal(BuildIdentity.Version, result.GetProperty("version").GetString())
        Assert.Equal("[\"agent\",\"shell\"]", result.GetProperty("taskKinds").GetRawText())
        Assert.Equal("json", result.GetProperty("encoding").GetString())
        Assert.Equal("ndjson", result.GetProperty("framing").GetString())
        Assert.Equal("[\"sendAndWait\",\"sendResponseSchemaEnvelope\"]", result.GetProperty("features").GetRawText())
        let paths = JsonSerializer.Serialize([]string{first, second})
        let root = JsonSerializer.Serialize(data)
        let logs = JsonSerializer.Serialize(Path.Combine(data, "logs"))
        let version = JsonSerializer.Serialize(BuildIdentity.Version)
        let expected = JsonElement.Parse("{\"dataDirectory\":$root,\"configSources\":$paths,\"secretStore\":\"memory\"," +
            "\"proxyMode\":\"ambient\",\"logging\":{\"level\":\"warn\",\"directory\":$logs,\"fileLogging\":false}," +
            "\"managedPolicySources\":[],\"runtimeVersion\":$version,\"framing\":\"content-length\"," +
            "\"offline\":{\"enabled\":true,\"allowedHosts\":[\"example.test\"]},\"ownerlessSessionSeconds\":7,\"automations\":true}")
        Assert.True(JsonElement.DeepEquals(expected, result.GetProperty("runtimeConfiguration")))
        await host.SendAsync(RequestBody("2", "runtime.getSchema", "{\"name\":\"bundle\"}"))
        Assert.Equal((await host.ReadAsync()).GetProperty("result").GetProperty("digest").GetString(),
            result.GetProperty("contractDigest").GetString())

        await host.SendAsync(RequestBody("3", "connect", "{\"purpose\":\"mcp-server\"}"))
        let exactMessage = InterfaceStrings.Format("S02-013")
        Assert.Equal("EXPERIMENTAL_NOT_ENABLED", exactMessage)
        Error(await host.ReadAsync(), "3", -32020, exactMessage, "{\"method\":\"connect\",\"field\":\"purpose\"}")
        await host.SendAsync(RequestBody("10", "tools.list", "{}"))
        Error(await host.ReadAsync(), "10", -32020, exactMessage, "{\"method\":\"tools.list\"}")
        await host.SendAsync(RequestBody("9", "connect", "{\"purpose\":null}"))
        Error(await host.ReadAsync(), "9", -32020, exactMessage, "{\"method\":\"connect\",\"field\":\"purpose\"}")
        await host.SendAsync(RequestBody("4", "connect", "{\"experimental\":true,\"purpose\":\"x\"}"))
        Error(await host.ReadAsync(), "4", -32602, "Invalid params")
        await host.SendAsync(RequestBody("5", "connect", "{\"clientInfo\":{\"editorName\":1}}"))
        Error(await host.ReadAsync(), "5", -32602, "Invalid params")
        Assert.False(connection.HasExperimentalOptIn)

        await host.SendAsync(RequestBody("6", "connect", "{\"experimental\":true,\"purpose\":\"mcp-server\"," +
            "\"clientInfo\":{\"editorName\":\"ed\",\"editorVersion\":\"unreleased\",\"extensionVersion\":\"2.4.0-rc.1\"}," +
            "\"supportedTaskKinds\":[\"shell\",\"client\"],\"encodings\":[\"msgpack\"]}"))
        let upgraded = (await host.ReadAsync()).GetProperty("result")
        let experimentalFeatures = "[\"featureFlags\",\"host\",\"secrets\",\"sendAndWait\",\"sendResponseSchemaEnvelope\",\"session\",\"session.featureFlags\",\"session.metadata\",\"session.model\",\"session.options\",\"session.tools\",\"tools\"]"
        Assert.Equal(experimentalFeatures, upgraded.GetProperty("features").GetRawText())
        Assert.Equal("json", upgraded.GetProperty("encoding").GetString())
        Assert.Equal("[\"agent\",\"shell\"]", upgraded.GetProperty("taskKinds").GetRawText())
        let client = connection.Client!!
        Assert.Equal("mcp-server", client.Purpose)
        Assert.Equal[string]([]string{"shell", "client"}, client.SupportedTaskKinds!!)
        Assert.True(client.SupportsClientTasks)
        let identity = client.ClientInfo!!
        Assert.Equal("ed", identity.GetProperty("editorName").GetString())
        Assert.False(identity.TryGetProperty("editorVersion", out _))
        Assert.Equal("2.4.0-rc.1", identity.GetProperty("extensionVersion").GetString())
        await host.SendAsync(RequestBody("7", "connect", "{\"purpose\":\"mcp-server\"}"))
        Error(await host.ReadAsync(), "7", -32020, "EXPERIMENTAL_NOT_ENABLED", "{\"method\":\"connect\",\"field\":\"purpose\"}")
        await host.SendAsync(RequestBody("8", "connect", "{\"experimental\":false}"))
        Assert.Equal(experimentalFeatures, (await host.ReadAsync()).GetProperty("result").GetProperty("features").GetRawText())
    }

    @Theory
    @InlineData("null", nil)
    @InlineData("{\"editorName\":null,\"editorVersion\":null,\"extensionName\":null,\"extensionVersion\":null}", "{}")
    @InlineData("false", nil)
    public async func ConnectNullableIdentityTreatsNullAsAbsent(info string, expected string?) Task {
        await using let engine = RuntimeHost.Process.OpenEngine(LaunchConfiguration(dataDirectory: AppContext.BaseDirectory))
        using let connection = engine.OpenConnection()
        await using let host = WireHost(connection)
        await host.SendAsync(RequestBody("1", "connect", "{\"clientInfo\":$info}"))
        let reply = await host.ReadAsync()
        if info == "false" {
            Error(reply, "1", -32602, "Invalid params")
            return
        }
        Assert.True(reply.GetProperty("result").GetProperty("ok").GetBoolean())
        Assert.Equal(expected, connection.Client!!.ClientInfo?.GetRawText())
    }

    @Theory
    @InlineData("1.2", true)
    @InlineData("2024.06.01", true)
    @InlineData("2.4.0-rc.1+b.7", true)
    @InlineData("1", false)
    @InlineData("v1.2", false)
    @InlineData("1.2.", false)
    @InlineData("unreleased", false)
    @InlineData("", false)
    public async func ConnectKeepsOnlyDottedNumericVersions(version string, kept bool) Task {
        await using let engine = RuntimeHost.Process.OpenEngine(LaunchConfiguration(dataDirectory: AppContext.BaseDirectory))
        using let connection = engine.OpenConnection()
        await using let host = WireHost(connection)
        let json = JsonSerializer.Serialize(version)
        await host.SendAsync(RequestBody("1", "connect", "{\"clientInfo\":{\"editorVersion\":$json,\"extensionVersion\":$json}}"))
        Assert.True((await host.ReadAsync()).GetProperty("result").GetProperty("ok").GetBoolean())
        let identity = connection.Client!!.ClientInfo!!
        for field in []string{"editorVersion", "extensionVersion"} {
            Assert.Equal(kept, identity.TryGetProperty(field, out let actual))
            if kept { Assert.Equal(version, actual.GetString()) }
        }
    }

    @Fact
    public async func OverlappingHandshakeRepliesNeverShrinkFeaturesInWireOrder() Task {
        let staged = Signal()
        let release = Signal()
        let hooks = RequestPipelineHooks{BeforeHandshakeReply: (request, token) -> {
            if request.Message.Id.GetInt32() != 1 { return Task.CompletedTask }
            staged.SetResult()
            return release.Task.WaitAsync(token)
        }}
        let launch = LaunchConfiguration(dataDirectory: AppContext.BaseDirectory)
        await using let engine = RuntimeHost.Process.OpenEngine(launch, requestHooks: hooks)
        using let connection = engine.OpenConnection()
        await using let host = WireHost(connection)
        try {
            await host.SendAsync(RequestBody("1", "connect"))
            await staged.Task.WaitAsync(TimeSpan.FromSeconds(15))
            Assert.False(connection.HasExperimentalOptIn)
            await host.SendAsync(RequestBody("2", "connect", "{\"experimental\":true}"))
            let upgraded = await host.ReadAsync()
            Assert.Equal(2, upgraded.GetProperty("id").GetInt32())
            Assert.Equal("[\"featureFlags\",\"host\",\"secrets\",\"sendAndWait\",\"sendResponseSchemaEnvelope\",\"session\",\"session.featureFlags\",\"session.metadata\",\"session.model\",\"session.options\",\"session.tools\",\"tools\"]",
                upgraded.GetProperty("result").GetProperty("features").GetRawText())
        } finally {
            release.SetResult()
        }
        let older = await host.ReadAsync()
        Assert.Equal(1, older.GetProperty("id").GetInt32())
        Assert.Equal("[\"featureFlags\",\"host\",\"secrets\",\"sendAndWait\",\"sendResponseSchemaEnvelope\",\"session\",\"session.featureFlags\",\"session.metadata\",\"session.model\",\"session.options\",\"session.tools\",\"tools\"]",
            older.GetProperty("result").GetProperty("features").GetRawText())
    }

    @Fact
    public async func SecretsRpcIsGatedAndCommitsOnlyValidWholeBatchesForTheProcess() Task {
        let process = OpenProcess(_ -> {})
        await using let engine = process.OpenEngine(LaunchConfiguration(dataDirectory: AppContext.BaseDirectory))
        let filter = process.Redaction
        let method = "secrets.addFilterValues"
        let canary = "s3cr3t-canary"
        let batch = "{\"values\":[\"$canary\"]}"
        using let connection = engine.OpenConnection()
        await using let host = WireHost(connection)
        await host.SendAsync(RequestBody("1", method, batch))
        Error(await host.ReadAsync(), "1", -32020, "EXPERIMENTAL_NOT_ENABLED", "{\"method\":\"secrets.addFilterValues\"}")
        Assert.Equal(canary, filter.Redact(canary))
        await host.SendAsync(RequestBody("2", "connect", "{\"experimental\":true}"))
        Assert.True((await host.ReadAsync()).GetProperty("result").GetProperty("ok").GetBoolean())
        let oversized = String('x', 8193)
        let tooMany = JsonSerializer.Serialize(Enumerable.Repeat("x", 1025).ToArray())
        let cases = [](string, string){
            ("{\"values\":\"x\"}", "x"),
            ("{\"values\":[\"a\",1]}", "a"),
            ("{\"values\":[\"first\",\"$oversized\"]}", "first"),
            ("{\"values\":$tooMany}", "x")
        }
        var id = 2
        for (invalid, untouched) in cases {
            id++
            await host.SendAsync(RequestBody("$id", method, invalid))
            Error(await host.ReadAsync(), "$id", -32602, "Invalid params")
            Assert.Equal(untouched, filter.Redact(untouched))
        }
        await host.SendAsync(RequestBody("7", method, batch))
        Assert.Equal("{}", (await host.ReadAsync()).GetProperty("result").GetRawText())
        Assert.Equal("******", filter.Redact(canary))
        await host.FinishInputAsync()
        Assert.False(connection.IsOpen())
        Assert.Equal("******", filter.Redact(canary))
    }

    @Fact
    public async func AdmissionChecksTheFirstExperimentalMemberAndAbsentMemberFeatures() Task {
        var calls = 0
        let method = "fixture.control"
        let preview = "fixture.preview"
        let rules = []NativeParamRule{
            NativeParamRule("options", false, nil, nil, false, nil, []NativeParamRule{
                NativeParamRule("kind", false, "", "preview", true, nil),
                NativeParamRule("later", false, nil, nil, true, nil)
            }),
            NativeParamRule("nullablePreview", false, nil, nil, false, nil, []NativeParamRule{
                NativeParamRule(nil, false, nil, nil, false, nil, []NativeParamRule{
                    NativeParamRule(nil, false, nil, nil, true, nil)
                })
            }),
            NativeParamRule("optionalPreview", false, nil, nil, false, nil, []NativeParamRule{
                NativeParamRule(nil, false, nil, nil, false, nil, []NativeParamRule{
                    NativeParamRule(nil, false, nil, nil, true, nil)
                }, branchMatch: NativeParamBranchMatch.NonNull)
            }),
            NativeParamRule("requiresFeature", false, nil, nil, false, nil, []NativeParamRule{
                NativeParamRule(nil, false, nil, nil, false, "absent-test-feature")
            })
        }
        await using let engine = Open([]NativeContractRoute{
            NativeContractRoute(method, "server", method, true, nil, ContractAccess(false, false, false),
                "stable", "fixture", "public", false, rules),
            NativeContractRoute(preview, "server", preview, true, nil, ContractAccess(false, false, false),
                "experimental", "fixture-preview", "public", false),
            Route("connect", "server")
        }, registry -> {
            let handle Func[JsonElement, CancellationToken, Task[JsonElement]] = (_, _) -> {
                calls++
                return Task.FromResult(JsonElement.Parse("true"))
            }
            registry.RegisterServer(method, handle)
            registry.RegisterServer(preview, handle)
            registry.RegisterServer("connect", (_, _) -> Task.FromResult(JsonElement.Parse("{}")))
        })
        using let connection = engine.OpenConnection()
        await using let host = WireHost(connection)
        await host.SendAsync(RequestBody("1", method, "{\"options\":{\"kind\":\"preview\",\"later\":true}}"))
        Error(await host.ReadAsync(), "1", -32020, "EXPERIMENTAL_NOT_ENABLED", "{\"method\":\"fixture.control\",\"field\":\"options.kind\"}")
        await host.SendAsync(RequestBody("2", method, "{\"requiresFeature\":null}"))
        Error(await host.ReadAsync(), "2", -32602, "Invalid params: feature 'absent-test-feature' is unavailable.",
            "{\"feature\":\"absent-test-feature\"}")
        Assert.Equal(0, calls)
        await host.SendAsync(RequestBody("3", preview))
        Error(await host.ReadAsync(), "3", -32020, "EXPERIMENTAL_NOT_ENABLED", "{\"method\":\"fixture.preview\"}")
        await host.SendAsync(RequestBody("8", method, "{\"nullablePreview\":null}"))
        Error(await host.ReadAsync(), "8", -32020, "EXPERIMENTAL_NOT_ENABLED",
            "{\"method\":\"fixture.control\",\"field\":\"nullablePreview\"}")
        await host.SendAsync(RequestBody("9", method, "{\"optionalPreview\":\"preview\"}"))
        Error(await host.ReadAsync(), "9", -32020, "EXPERIMENTAL_NOT_ENABLED",
            "{\"method\":\"fixture.control\",\"field\":\"optionalPreview\"}")
        Assert.Equal(0, calls)
        await host.SendAsync(RequestBody("4", method, "{\"options\":{\"kind\":\"normal\"},\"optionalPreview\":null,\"future\":true}"))
        Assert.True((await host.ReadAsync()).GetProperty("result").GetBoolean())
        Assert.Equal(1, calls)
        await host.SendAsync(RequestBody("5", "connect", "{\"experimental\":true}"))
        Assert.Equal("{}", (await host.ReadAsync()).GetProperty("result").GetRawText())
        await host.SendAsync(RequestBody("6", preview))
        Assert.True((await host.ReadAsync()).GetProperty("result").GetBoolean())
        await host.SendAsync(RequestBody("7", method, "{\"options\":{\"kind\":\"preview\",\"later\":true},\"nullablePreview\":null}"))
        Assert.True((await host.ReadAsync()).GetProperty("result").GetBoolean())
        Assert.Equal(3, calls)
    }

    @Fact
    public async func RequestsPublishHostEventsInTheirEngineOrigin() Task {
        let method = "fixture.host"
        var bus HostEventBus? = nil
        let process = OpenProcess(registry -> {
            registry.RegisterServer(method, async (args, _) -> {
                await Task.Yield()
                let accepted = bus!!.TryPublish(HostEvent("file_watch", args.GetProperty("value")))
                return JsonElement.Parse(accepted ? "true" : "false")
            })
        })
        bus = process.HostEvents
        let routes = []NativeContractRoute{Route(method, "server"), Route("host.event", "clientGlobal", engineHandled: true)}
        await using let defaultEngine = process.OpenEngine(LaunchConfiguration(), contract: routes)
        await using let isolated = process.OpenEngine(LaunchConfiguration(), contract: routes)
        await using let other = process.OpenEngine(LaunchConfiguration(), contract: routes)

        for engine in []EngineScope{defaultEngine, isolated} {
            using let connection = engine.OpenConnection()
            await using let host = WireHost(connection)
            let value = engine == defaultEngine ? 1 : 2
            await host.SendAsync(RequestBody("1", method, "{\"value\":$value}"))
            let first = await host.ReadAsync()
            let second = await host.ReadAsync()
            let replyFirst = first.TryGetProperty("id", out _)
            let reply = replyFirst ? first : second
            let notice = replyFirst ? second : first
            Assert.True(reply.GetProperty("result").GetBoolean())
            Assert.Equal("host.event", notice.GetProperty("method").GetString())
            Assert.Equal(value, notice.GetProperty("params").GetProperty("payload").GetInt32())
        }
    }

    @Fact
    public async func ProductionPingAndStatusUseTheEngineClockAndBuildIdentity() Task {
        let clock = ManualTimeProvider(DateTimeOffset(2026, 12, 19, 3, 4, 5, TimeSpan.Zero).AddTicks(1234567L))
        await using let engine = RuntimeHost.Process.OpenEngine(LaunchConfiguration(), clock: clock)
        using let connection = engine.OpenConnection()
        await using let host = WireHost(connection, clock: clock)
        let cases = [](string, string){
            ("{}", "pong"),
            ("{\"message\":\"\"}", "pong"),
            ("{\"message\":\"hi\",\"future\":true}", "pong: hi")
        }
        var id = 0
        for item in cases {
            let (args, message) = item
            id++
            await host.SendAsync(RequestBody("$id", "ping", args))
            let result = (await host.ReadAsync()).GetProperty("result")
            Assert.Equal(message, result.GetProperty("message").GetString())
            Assert.Equal("2026-12-19T03:04:05.1234567Z", result.GetProperty("timestamp").GetString())
            Assert.Equal(1, result.GetProperty("protocolVersion").GetInt32())
        }
        await host.SendAsync(RequestBody("4", "status.get", "{\"future\":true}"))
        let status = (await host.ReadAsync()).GetProperty("result")
        Assert.Equal(BuildIdentity.Version, status.GetProperty("version").GetString())
        Assert.Equal(1, status.GetProperty("protocolVersion").GetInt32())
    }

    @Fact
    public async func ProductionSchemaRetrievalReturnsTheExactEmbeddedDocumentsAndRejectsOtherNames() Task {
        await using let engine = RuntimeHost.Process.OpenEngine(LaunchConfiguration(), contract: NativeRouterTable.All)
        using let connection = engine.OpenConnection()
        await using let host = WireHost(connection)
        var id = 0
        for name in []string{"api", "session-events", "lifecycle-diagnostics", "bundle"} {
            let embedded = if name == "bundle" { ContractSchemaBundle.GetBundleBytes() }
                else { ContractSchemaBundle.GetDocumentBytes(name) }
            let digest = "sha256:" + Convert.ToHexStringLower(SHA256.HashData(embedded))
            id++
            await host.SendAsync(RequestBody("$id", "runtime.getSchema", "{\"name\":\"$name\"}"))
            let result = (await host.ReadAsync()).GetProperty("result")
            Assert.Equal(name, result.GetProperty("name").GetString())
            Assert.Equal(digest, result.GetProperty("digest").GetString())
            Assert.Equal(embedded, Encoding.UTF8.GetBytes(result.GetProperty("schema").GetRawText()))
            if name == "bundle" {
                Assert.Equal(digest, engine.Queries!!.BundleDigest)
            }
        }
        for args in []string{"{\"name\":\"remote\"}", "{\"name\":\"api.schema.json\"}", "{}", "{\"name\":7}"} {
            id++
            await host.SendAsync(RequestBody("$id", "runtime.getSchema", args))
            Error(await host.ReadAsync(), "$id", -32602, "Invalid params")
        }
    }

    @Fact
    public async func SessionRequestsValidateAndStripTheirBindingBeforeInvocation() Task {
        let clock = ManualTimeProvider()
        var calls = 0
        let routes = []NativeContractRoute{
            Route("session.send", "session"), Route("session.sendAndWait", "session"), Route("session.sendMessages", "session")
        }
        await using let engine = Open(routes, registry -> {
            for route in routes {
                registry.RegisterSession(route.WireName, (state, args, _) -> {
                    calls++
                    Assert.Equal("native-state", state.GetString())
                    Assert.False(args.TryGetProperty("sessionId", out _))
                    Assert.Equal(JsonValueKind.Null, args.GetProperty("mode").ValueKind)
                    return Task.FromResult(JsonElement.Parse("true"))
                })
            }
        }, clock: clock)
        using let connection = engine.OpenConnection()
        using let session = engine.OpenSession(CancellationToken.None, publicId: "public", nativeId: "native",
            mirroredState: JsonElement.Parse("\"native-state\""), allowNativeAlias: true)
        clock.Advance(TimeSpan.FromSeconds(1))
        let initialActivity = session.LastActivity

        let replies = await PlayAsync(connection, []string{
            RequestBody("1", "session.send", "{\"mode\":\"Enqueue\"}"),
            RequestBody("2", "session.sendMessages", "{\"sessionId\":\"absent\",\"mode\":{ \"label\": \"two words\" }}"),
            RequestBody("3", "session.send", "{\"sessionId\":\"absent\"}"),
            RequestBody("4", "session.send", "{\"sessionId\":\"public\",\"mode\":\"Enqueue\"}"),
            RequestBody("5", "session.sendAndWait", "{\"sessionId\":\"public\",\"mode\":5}")
        })
        let missing = InterfaceStrings.Format("SX-006", []StringSlot{StringSlot("method", "session.send")})
        Assert.Equal("Missing sessionId in session.send request", missing)
        Error(replies[0], "1", -32603, "Request session.send failed with message: $missing")
        let invalid = InterfaceStrings.Format("SX-005", []StringSlot{
            StringSlot("label", "send mode"), StringSlot("value", "{\"label\":\"two words\"}"),
            StringSlot("values", "enqueue, immediate, interrupt")
        })
        Assert.Equal("Invalid send mode '{\"label\":\"two words\"}'. Supported values are: enqueue, immediate, interrupt.", invalid)
        Error(replies[1], "2", -32602, invalid)
        let unknown = InterfaceStrings.Format("S02-004", []StringSlot{StringSlot("id", "absent")})
        Assert.Equal("Session not found for sessionId: absent", unknown)
        Error(replies[2], "3", -32603, "Request session.send failed with message: $unknown")
        Error(replies[3], "4", -32602, "Invalid send mode 'Enqueue'. Supported values are: enqueue, immediate, interrupt.")
        Error(replies[4], "5", -32602, "Invalid send mode '5'. Supported values are: enqueue, immediate, interrupt.")
        Assert.Equal(0, calls)
        Assert.Equal(initialActivity, session.LastActivity)

        let success = await PlayAsync(connection, []string{
            RequestBody("6", "session.send", "{\"sessionId\":\"ignored\",\"session\\u0049d\":\"public\",\"mode\":null}")
        })
        Assert.True(Assert.Single[JsonElement](success).GetProperty("result").GetBoolean())
        Assert.Equal(1, calls)
        Assert.True(session.LastActivity > initialActivity)
    }

    @Fact
    public async func SessionBindingErrorsPrecedeLookupAndQuoteMalformedIds() Task {
        let method = "session.send"
        let registered = []NativeContractRoute{Route(method, "session")}
        await using let engine = Open(registered, registry -> {
            registry.RegisterSession(method, (_, _, _) -> throw InvalidOperationException("Unexpected dispatch."))
        })
        using let connection = engine.OpenConnection()
        let prefix = "a/" + String('x', 60)
        let fullPrefix = prefix + "x"
        let missing = "Request session.send failed with message: Missing sessionId in session.send request"
        let malformed = InterfaceStrings.Format("SX-076",
            []StringSlot{StringSlot("method", method), StringSlot("id", "\"a/b\"")})
        Assert.Equal("Invalid sessionId in session.send request: \"a/b\"", malformed)
        let cases = [](string, int32, string){
            ("{\"mode\":\"bad\"}", -32603, missing),
            ("{\"sessionId\":4}", -32603, missing),
            ("{\"sessionId\":\"absent\"}", -32603, "Request session.send failed with message: Session not found for sessionId: absent"),
            ("{\"sessionId\":\"a\\u002fb\",\"mode\":\"bad\"}", -32602, malformed),
            ("{\"sessionId\":\"\"}", -32602, "Invalid sessionId in session.send request: \"\""),
            ("{\"sessionId\":\"a/\\\"\\\\\\n\"}", -32602, "Invalid sessionId in session.send request: \"a/\\\"\\\\\\n\""),
            ("{\"sessionId\":\"$prefix\"}", -32602, "Invalid sessionId in session.send request: \"$prefix\""),
            ("{\"sessionId\":\"${fullPrefix}tail\"}", -32602, "Invalid sessionId in session.send request: \"$fullPrefix…\""),
            ("{\"sessionId\":\"$prefix\\ntail\"}", -32602, "Invalid sessionId in session.send request: \"$prefix…\"")
        }
        let requests = [cases.Length]string
        for i in 0 ... cases.Length { requests[i] = RequestBody(i.ToString(), method, cases[i].Item1) }
        let replies = await PlayAsync(connection, requests)
        for i in 0 ... cases.Length { Error(replies[i], i.ToString(), cases[i].Item2, cases[i].Item3) }
    }

    @Theory
    @InlineData(true, "{\"sessionId\":\"public\",\"mode\":\"x\"}", -32602,
        "Invalid send mode 'x'. Supported values are: enqueue, immediate, interrupt.")
    @InlineData(false, "{\"sessionId\":\"public\",\"mode\":\"x\"}", -32601, "Unhandled method session.send")
    @InlineData(true, "{\"mode\":\"x\"}", -32603, "Request session.send failed with message: Missing sessionId in session.send request")
    @InlineData(false, "{\"sessionId\":\"a/b\"}", -32602, "Invalid sessionId in session.send request: \"a/b\"")
    @InlineData(false, "{\"sessionId\":\"public\"}", -32601, "Unhandled method session.send")
    @InlineData(false, "{\"sessionId\":\"absent\"}", -32601, "Unhandled method session.send")
    public async func OwnerOnlyBindingValidationPrecedesOwnershipButModeValidationDoesNot(isOwner bool, args string, code int32, message string) Task {
        var calls = 0
        var preparations = 0
        let hooks = RequestPipelineHooks{OnSessionPreparation: () -> { preparations++ }}
        let clock = ManualTimeProvider()
        await using let engine = Open([]NativeContractRoute{Route("session.send", "session", ownerOnly: true)}, registry -> {
            registry.RegisterSession("session.send", (_, _, _) -> {
                calls++
                return Task.FromResult(JsonElement.Parse("true"))
            })
        }, clock: clock, hooks: hooks)
        using let owner = engine.OpenConnection(authenticated: true)
        using let other = engine.OpenConnection(authenticated: true)
        using let session = engine.OpenSession(CancellationToken.None, owner: owner, publicId: "public")
        using let borrowed = other.AttachSession(session, borrowed: true)
        let initialActivity = session.LastActivity
        clock.Advance(TimeSpan.FromSeconds(1))

        let caller = if isOwner { owner } else { other }
        let replies = await PlayAsync(caller, []string{RequestBody("1", "session.send", args)})
        Error(Assert.Single[JsonElement](replies), "1", code, message)
        Assert.Equal(if isOwner && code == -32602 { 1 } else { 0 }, preparations)
        Assert.Equal(0, calls)
        Assert.Equal(initialActivity, session.LastActivity)
    }

    @Fact
    public async func UnknownMethodAndRemovedConnectionPreserveTheWireId() Task {
        let diagnostics = List[RequestRejection]()
        let hooks = RequestPipelineHooks{OnRejected: diagnostics.Add}
        await using let engine = Open([]NativeContractRoute{}, _ -> {}, hooks: hooks)
        using let connection = engine.OpenConnection()
        let escaped = "\"fixture\\u002did\""
        let unknown = await PlayAsync(connection, []string{RequestBody(escaped, "fixture.unknown")})
        let methodText = InterfaceStrings.Format("S02-003", []StringSlot{StringSlot("method", "fixture.unknown")})
        Assert.Equal("Unhandled method fixture.unknown", methodText)
        Error(Assert.Single[JsonElement](unknown), escaped, -32601, methodText)

        connection.Dispose()
        let numeric = "92233720368547758080e0"
        let removed = await PlayAsync(connection, []string{RequestBody(numeric, "fixture.unknown")})
        let number = connection.ConnectionId.ToString(System.Globalization.CultureInfo.InvariantCulture)
        let connectionText = InterfaceStrings.Format("SX-002", []StringSlot{StringSlot("n", number)})
        Assert.Equal("no live connection $number", connectionText)
        Error(Assert.Single[JsonElement](removed), numeric, -32096, connectionText)
        Assert.Equal[RequestRejection]([]RequestRejection{
            RequestRejection(RequestStage.Routing, -32601), RequestRejection(RequestStage.Admission, -32096)
        }, diagnostics)
    }

    @Fact
    public async func UnencodableRetainedReplyBecomesAnInternalErrorAndTheConnectionContinues() Task {
        let diagnostics = List[RequestRejection]()
        let release = Signal()
        var ranPostWork = false
        let hooks = RequestPipelineHooks{OnRejected: diagnostics.Add}
        await using let engine = Open([]NativeContractRoute{Route("fixture.unencodable", "server"), Route("fixture.echo", "server")},
            registry -> {
                registry.RegisterServer("fixture.unencodable", async (args, _) -> {
                    let dispatch = RuntimeContext.Dispatch.Current!!
                    dispatch.NotifyAfterResponse("fixture.notice", args)
                    dispatch.RunAfterResponse(_ -> {
                        ranPostWork = true
                        return Task.CompletedTask
                    })
                    await release.Task
                    // Utf8JsonWriter cannot re-encode an escaped lone surrogate.
                    return JsonElement.Parse("{\"text\":\"\\ud800\"}")
                })
                registry.RegisterServer("fixture.echo", (args, _) -> Task.FromResult(args))
            }, hooks: hooks)
        using let connection = engine.OpenConnection()
        await using let host = WireHost(connection, timeout: HangLimit)
        await host.SendAsync(RequestBody("1", "fixture.unencodable", "{\"origin\":\"staged\"}"))
        release.SetResult()
        let text = InterfaceStrings.Format("SX-009", []StringSlot{StringSlot("method", "fixture.unencodable")})
        Error(await host.ReadAsync("internal error reply"), "1", -32603, text)

        // Reusing the wire ID proves the failed request left the in-flight table.
        await host.SendAsync(RequestBody("1", "fixture.echo", "{\"origin\":\"next\"}"))
        let next = await host.ReadAsync("next reply")
        Assert.Equal("1", next.GetProperty("id").GetRawText())
        Assert.Equal("next", next.GetProperty("result").GetProperty("origin").GetString())
        Assert.False(host.HasFrame())
        Assert.False(ranPostWork)
        Assert.Equal[RequestRejection]([]RequestRejection{RequestRejection(RequestStage.Finalization, -32603)}, diagnostics)
    }

    @Fact
    public async func UnencodableDirectReplyBecomesAnInternalError() Task {
        await using let engine = Open([]NativeContractRoute{Route("fixture.unencodable", "server"), Route("fixture.echo", "server")},
            registry -> {
                registry.RegisterServer("fixture.unencodable", (_, _) -> Task.FromResult(JsonElement.Parse("[\"\\udc00\"]")))
                registry.RegisterServer("fixture.echo", (args, _) -> Task.FromResult(args))
            })
        using let connection = engine.OpenConnection()
        let replies = await PlayAsync(connection, []string{
            RequestBody("\"a\"", "fixture.unencodable"), RequestBody("\"a\"", "fixture.echo", "{\"origin\":\"next\"}")
        }).WaitAsync(HangLimit)
        Assert.Equal(2, replies.Count)
        let text = InterfaceStrings.Format("SX-009", []StringSlot{StringSlot("method", "fixture.unencodable")})
        Error(replies[0], "\"a\"", -32603, text)
        Assert.Equal("next", replies[1].GetProperty("result").GetProperty("origin").GetString())
    }

    @Fact
    public func ErrorMessageAboveTheWriterStringLimitKeepsItsFullReply() {
        // WriteString rejects more than 166,666,666 characters; an echoed request value can exceed that.
        let length = 166_666_667
        let error = RequestErrorEnvelope(RequestErrorCode.InvalidParams, String('x', length), nil)
        using let message = ReplyTarget()
        var failures = 0
        let dispatch = RequestDispatch() { OnReplyFailure = () -> failures++ }
        let (body, encoded) = dispatch.WriteReply(message, default(JsonElement), error)
        Assert.True(encoded)
        Assert.Equal(0, failures)
        // Check the bytes in place; decoding the message again would hold another large copy.
        let prefix = Encoding.UTF8.GetBytes("{\"jsonrpc\":\"2.0\",\"id\":7,\"error\":{\"code\":-32602,\"message\":\"")
        let suffix = Encoding.UTF8.GetBytes("\"}}")
        Assert.Equal(prefix.Length + length + suffix.Length, body.Length)
        Assert.True(body.Span.StartsWith(ReadOnlySpan[uint8](prefix)))
        Assert.True(body.Span.EndsWith(ReadOnlySpan[uint8](suffix)))
        Assert.Equal(-1, body.Span.Slice(prefix.Length, length).IndexOfAnyExcept(uint8('x')))
    }

    @Theory
    @InlineData(0)
    @InlineData(-1)
    public func NonPositiveMessageSegmentCharsAreRejected(segmentChars int32) {
        Assert.Throws[ArgumentOutOfRangeException](() -> {
            let _ = RequestDispatch() { MessageSegmentChars = segmentChars }
        })
    }

    @Theory
    @InlineData(1)
    @InlineData(3)
    public func SegmentedErrorMessagesMatchASingleWrite(segmentChars int32) {
        let high = String(Convert.ToChar(0xD83D), 1)
        let low = String(Convert.ToChar(0xDE00), 1)
        let texts = []string{
            "say \"hi\" \\ back\\",
            String(Convert.ToChar(0), 1) + "\u0001\b\t\n\u001f\u007f",
            "caf\u00e9 \u2028 line",
            // With three-character segments the pair starts at offset 2, so both sizes split it.
            "ab" + high + low + "\u00e9",
            "a" + high + "b",
            "a" + low + "b",
            "end" + high,
            low
        }
        using let message = ReplyTarget()
        let dispatch = RequestDispatch() { MessageSegmentChars = segmentChars }
        for text in texts {
            let error = RequestErrorEnvelope(RequestErrorCode.InvalidParams, text, nil)
            Assert.Equal(Outcome(() -> SingleWrite(text)), Outcome(() -> dispatch.WriteResponse(message, default(JsonElement), error)))
        }
    }

    private func ReplyTarget() JsonRpcMessage ->
        Assert.IsType[Request](JsonRpcClassifier.Classify(
            ReadOnlyMemory[uint8](Encoding.UTF8.GetBytes(RequestBody("7", "fixture.reply"))))).Message

    private func SingleWrite(text string) ReadOnlyMemory[uint8] {
        let buffer = ArrayBufferWriter[uint8]()
        using let writer = Utf8JsonWriter(buffer)
        writer.WriteStartObject()
        writer.WriteString("jsonrpc", "2.0")
        writer.WriteNumber("id", 7)
        writer.WriteStartObject("error")
        writer.WriteNumber("code", RequestErrorCode.InvalidParams)
        writer.WriteString("message", text)
        writer.WriteEndObject()
        writer.WriteEndObject()
        writer.Flush()
        return buffer.WrittenMemory
    }

    // Any encoding failure takes the same internal-error fallback, so only success bytes must match.
    private func Outcome(write Func[ReadOnlyMemory[uint8]]) string {
        try { return Convert.ToHexString(write().Span) } catch (Exception) { return "throws" }
    }

    @Theory
    @InlineData("inactive", "", -32096)
    @InlineData("token", "token", -32002)
    @InlineData("access", "token", -32022)
    @InlineData("experimental", "token,experimental", -32020)
    @InlineData("shutdown", "token,experimental", -32000)
    public async func AdmissionRejectsAtTheFirstFailingStage(first string, expectedHooks string, code int32) Task {
        let method = "fixture.admitted"
        let tokenError = RequestErrorEnvelope(-32002, "fixture token rejection", JsonElement.Parse("{\"proof\": [1, null]}"))
        let experimentalError = RequestErrorEnvelope(-32020, "fixture experimental rejection", JsonElement.Parse("{\"field\": \"\\u0078\"}"))
        let observed = List[string]()
        let hooks = RequestPipelineHooks{
            TokenGate: (_, _) -> {
                observed.Add("token")
                return if first == "inactive" || first == "token" { tokenError } else { nil }
            },
            ExperimentalGate: (_, _, _) -> {
                observed.Add("experimental")
                return if first == "shutdown" { nil } else { experimentalError }
            }
        }
        let clock = ManualTimeProvider()
        var calls = 0
        await using let engine = Open([]NativeContractRoute{Route(method, "session", local: true)}, registry -> {
            registry.RegisterSession(method, (_, _, _) -> {
                calls++
                return Task.FromResult(JsonElement.Parse("true"))
            })
        }, clock: clock, hooks: hooks)
        let transport = if first is "experimental" or "shutdown" { ConnectionTransport.Stdio } else { ConnectionTransport.Tcp }
        using let connection = engine.OpenConnection(transport: transport)
        using let session = engine.OpenSession(CancellationToken.None, publicId: "public")
        let initialActivity = session.LastActivity
        clock.Advance(TimeSpan.FromSeconds(1))
        engine.BeginShutdownPreparation()
        if first == "inactive" { connection.Dispose() }

        let replies = await PlayAsync(connection, []string{RequestBody("1", method, "{\"sessionId\":\"public\"}")})
        let reply = Assert.Single[JsonElement](replies)
        let number = connection.ConnectionId.ToString(System.Globalization.CultureInfo.InvariantCulture)
        switch first {
            case "inactive":
                Error(reply, "1", code, "no live connection $number")
            case "token":
                Error(reply, "1", code, tokenError.Message, "{\"proof\": [1, null]}")
            case "access":
                Error(reply, "1", code, "fixture.admitted needs a local connection: stdio, the user-only local socket, or the connection that started the runtime.",
                    "{\"method\":\"fixture.admitted\"}")
            case "experimental":
                Error(reply, "1", code, experimentalError.Message, "{\"field\": \"\\u0078\"}")
            default:
                Error(reply, "1", code, "SERVER_SHUTTING_DOWN")
        }
        Assert.Equal(expectedHooks, string.Join(",", observed))
        Assert.Equal(0, calls)
        Assert.Equal(initialActivity, session.LastActivity)
        Assert.Null(connection.Client)
    }

    @Fact
    public async func ConnectStripsAllTokenMembersAndPublishesClientContextOnlyOnSuccess() Task {
        let admitted = List[string]()
        let invoked = List[string]()
        let contexts = List[ConnectedClient]()
        let entered = TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously)
        let negotiate = TaskCompletionSource[JsonElement](TaskCreationOptions.RunContinuationsAsynchronously)
        let info = "{\"name\":\"client\\u002d1\", \"version\":\"1\"}"
        let replacement = "{\"name\":\"replacement\"}"
        let extra = "\"tr\\u0061ce\" : {\"token\":\"nested\", \"n\":1.0e+02},\"duplicate\":1,\"duplicate\":2"
        let hooks = RequestPipelineHooks{TokenGate: (_, request) -> {
            if request.Method == "connect" { admitted.Add(request.Message.Parameters!!.GetRawText()) }
            return nil
        }}
        await using let engine = Open([]NativeContractRoute{Route("connect", "server"), Route("fixture.context", "server")}, registry -> {
            registry.RegisterServer("connect", (args, _) -> {
                invoked.Add(args.GetRawText())
                if args.GetProperty("clientInfo").GetProperty("name").GetString() == "replacement" {
                    return Task.FromException[JsonElement](InvalidOperationException("fixture connect failed"))
                }
                entered.SetResult()
                return negotiate.Task
            })
            registry.RegisterServer("fixture.context", (_, _) -> {
                contexts.Add(Assert.IsType[ConnectedClient](RuntimeContext.CurrentClientRequest.Current))
                return Task.FromResult(JsonElement.Parse("true"))
            })
        }, hooks: hooks)
        using let connection = engine.OpenConnection()
        await using let host = DuplexTestHost(connection)
        let original = "{\"token\":\"first\",\"clientInfo\":$info,\"to\\u006ben\":\"escaped\",$extra,\"token\":\"\"}"
        let failed = "{\"clientInfo\":$replacement,\"token\":\"\"}"
        let pending = await host.StartRawAsync(RequestBody("1", "connect", original), CancellationToken.None)
        try {
            Assert.Same(entered.Task, await Task.WhenAny(entered.Task, pending.Completion))
            Assert.Null(connection.Client)
        } finally {
            negotiate.SetResult(JsonElement.Parse("{\"taskKinds\":[\"server\",\"client\"]}"))
        }
        await pending.Completion
        await host.CaptureAsync(CancellationToken.None)
        Assert.True(host.TryReadQueuedFrame(out let connected))
        Assert.Equal("client", connected.GetProperty("result").GetProperty("taskKinds")[1].GetString())

        await host.SendRawAsync(RequestBody("2", "fixture.context"), CancellationToken.None)
        Assert.True(host.TryReadQueuedFrame(out let firstContext))
        Assert.True(firstContext.GetProperty("result").GetBoolean())
        await host.SendRawAsync(RequestBody("3", "connect", failed), CancellationToken.None)
        Assert.True(host.TryReadQueuedFrame(out let failure))
        Error(failure, "3", -32603, "Request connect failed with message: fixture connect failed")
        await host.SendRawAsync(RequestBody("4", "fixture.context"), CancellationToken.None)
        Assert.True(host.TryReadQueuedFrame(out let secondContext))
        Assert.True(secondContext.GetProperty("result").GetBoolean())

        Assert.Equal[string]([]string{original, failed}, admitted)
        Assert.Equal[string]([]string{"{\"clientInfo\":$info,$extra}", "{\"clientInfo\":$replacement}"}, invoked)
        Assert.Equal(2, contexts.Count)
        Assert.Equal(info, contexts[0].ClientInfo!!.GetRawText())
        Assert.True(contexts[0].SupportsClientTasks)
        Assert.Same(contexts[0], contexts[1])
        Assert.Same(contexts[0], connection.Client)
    }

    @Fact
    public async func HandlerFailuresUseCatalogTextAndOnlyOfflineCarriesData() Task {
        await using let engine = Open([]NativeContractRoute{
            Route("fixture.failure", "server"), Route("fixture.offline", "server")
        }, registry -> {
            registry.RegisterServer("fixture.failure", (args, _) -> {
                throw InvalidOperationException(args.GetProperty("detail").GetString())
            })
            registry.RegisterServerWithConnection("fixture.offline", async (connection, _, token) -> {
                let _ = await connection.Engine.Fetch.SendAsync(FetchRequest(Uri("https://fixture.invalid/")), token)
                return JsonElement.Parse("{}")
            })
        }, launch: LaunchConfiguration(offline: true))
        using let connection = engine.OpenConnection()
        let replies = await PlayAsync(connection, []string{
            RequestBody("1", "fixture.failure", "{\"detail\":\"boom\"}"),
            RequestBody("2", "fixture.failure", "{\"detail\":\"\"}"),
            RequestBody("3", "fixture.offline")
        })
        let method = StringSlot("method", "fixture.failure")
        let boom = InterfaceStrings.Format("SX-001", []StringSlot{method, StringSlot("msg", "boom")})
        Assert.Equal("Request fixture.failure failed with message: boom", boom)
        Error(replies[0], "1", -32603, boom)
        let empty = InterfaceStrings.Format("SX-009", []StringSlot{method})
        Assert.Equal("Request fixture.failure failed unexpectedly without providing any details.", empty)
        Error(replies[1], "2", -32603, empty)
        let offline = InterfaceStrings.Format("S02-014")
        Assert.Equal("OFFLINE", offline)
        Error(replies[2], "3", -32021, offline, "{\"target\":\"fixture.invalid\"}")
    }

    @Fact
    public async func ApplicationFailureIsReturnedAsAnUnsuccessfulResult() Task {
        let method = "fixture.applicationFailure"
        let detail = "Could not save \"draft\".\nTry again."
        await using let engine = Open([]NativeContractRoute{Route(method, "server")}, registry -> {
            registry.RegisterServer(method, (_, _) -> Task.FromResult(NativeHandlerErrors.ApplicationFailure(detail)))
        })
        using let connection = engine.OpenConnection()
        let replies = await PlayAsync(connection, []string{RequestBody("1", method)})
        let reply = Assert.Single[JsonElement](replies)
        Assert.False(reply.TryGetProperty("error", out _))
        let result = reply.GetProperty("result")
        Assert.False(result.GetProperty("success").GetBoolean())
        Assert.Equal(detail, result.GetProperty("error").GetString())
    }

    @Theory
    @InlineData(nil)
    @InlineData("null")
    @InlineData("{\"detail\": [1, \"\\u0061\"]}")
    public async func StructuredFailuresPreserveOptionalDataFromDisposedDocuments(data string?) Task {
        let method = "fixture.structured"
        await using let engine = Open([]NativeContractRoute{Route(method, "server")}, registry -> {
            registry.RegisterServer(method, (_, _) -> {
                if data == nil { throw NativeHandlerErrors.Structured(-32042, "fixture detail") }
                using let document = JsonDocument.Parse(data)
                throw NativeHandlerErrors.Structured(-32042, "fixture detail", document.RootElement)
            })
        })
        using let connection = engine.OpenConnection()
        let replies = await PlayAsync(connection, []string{RequestBody("1", method)})
        Error(Assert.Single[JsonElement](replies), "1", -32042, "fixture detail", data)
    }

    @Fact
    public async func SettlementBypassesAnExclusiveResumeButOrdinaryDispatchWaits() Task {
        let answer = "session.tools.handlePendingToolCall"
        let ordinary = "fixture.guarded"
        let routes = []NativeContractRoute{Route(answer, "session"), Route(ordinary, "session")}
        let resumed = Signal()
        let release = Signal()
        await using let engine = Open(routes, registry -> {
            for route in routes {
                registry.RegisterSession(route.WireName, (_, _, _) -> Task.FromResult(JsonElement.Parse("true")))
            }
        })
        using let session = engine.OpenSession(CancellationToken.None, publicId: "public")
        using let connection = engine.OpenConnection()
        using let direct = engine.OpenDirectConnection()
        await using let host = WireHost(connection)
        let resume = engine.Routes.Lifecycle.RunSessionAsync[bool]("public", true, false, async (_) -> {
            resumed.SetResult()
            await release.Task
            return true
        }, CancellationToken.None)
        await resumed.Task.WaitAsync(HangLimit)
        let pending = Assert.IsType[NativeResult](direct.Dispatch(
            ordinary, default(JsonElement), session, CancellationToken.None)).Response
        try {
            Assert.False(pending.IsCompleted)
            await host.SendAsync(RequestBody("2", answer, "{\"sessionId\":\"public\"}"))
            let reply = await host.ReadAsync()
            Assert.Equal(2, reply.GetProperty("id").GetInt32())
            Assert.True(reply.GetProperty("result").GetBoolean())
        } finally {
            release.SetResult()
            let _ = await resume.WaitAsync(HangLimit)
        }
        Assert.True((await pending.WaitAsync(HangLimit)).GetBoolean())
    }

    @Fact
    public async func ResolvedOwnerOnlyDispatchRechecksAttachmentAfterBarrier() Task {
        let method = "fixture.owner"
        var invoked = false
        let entered = Signal()
        let release = Signal()
        await using let engine = Open([]NativeContractRoute{Route(method, "session", ownerOnly: true)}, registry -> {
            registry.RegisterSession(method, (_, _, _) -> {
                invoked = true
                return Task.FromResult(default(JsonElement))
            })
        })
        using let owner = engine.OpenConnection(authenticated: true)
        using let otherOwner = engine.OpenConnection(authenticated: true)
        using let session = engine.OpenSession(CancellationToken.None, owner: otherOwner)
        using let attachment = owner.AttachSession(session)
        let resume = engine.Routes.Lifecycle.RunSessionAsync[bool](session.PublicId, true, false, async (_) -> {
            entered.SetResult()
            await release.Task
            return true
        }, CancellationToken.None)
        try {
            await entered.Task.WaitAsync(HangLimit)
            let pending = Assert.IsType[NativeResult](owner.Dispatch(
                method, default(JsonElement), session, CancellationToken.None)).Response
            Assert.False(pending.IsCompleted)
            attachment.Dispose()
            Assert.Same(session, engine.FindSession(session.PublicId))
            let _ = release.TrySetResult()
            let error = await Assert.ThrowsAsync[StructuredRequestException](() -> pending.WaitAsync(HangLimit))
            Assert.Equal(-32601, error.Error.Code)
            Assert.False(invoked)
        } finally {
            let _ = release.TrySetResult()
            let _ = await resume.WaitAsync(HangLimit)
        }
    }

    @Theory
    @InlineData(false)
    @InlineData(true)
    public async func SessionDispatchHoldsRouteUntilRequestCompletion(wire bool) Task {
        let method = "fixture.admitted"
        let entered = Signal()
        let releaseHandler = Signal()
        let postStarted = Signal()
        let releasePost = Signal()
        await using let engine = Open([]NativeContractRoute{Route(method, "session")}, registry -> {
            registry.RegisterSession(method, async (_, _, _) -> {
                if wire {
                    RuntimeContext.Dispatch.Current!!.RunAfterResponse(_ -> {
                        postStarted.SetResult()
                        return releasePost.Task
                    })
                }
                entered.SetResult()
                await releaseHandler.Task
                return JsonElement.Parse("true")
            })
        })
        using let session = engine.OpenSession(CancellationToken.None, publicId: "public", nativeId: "native", allowNativeAlias: true)
        using let connection = if wire { engine.OpenConnection() } else { engine.OpenDirectConnection() }
        await using let host = if wire { DuplexTestHost(connection) } else { nil }
        let pending Task = if wire {
            (await host!!.StartRawAsync(RequestBody("1", method, "{\"sessionId\":\"public\"}"), CancellationToken.None)).Completion
        } else {
            Assert.IsType[NativeResult](connection.Dispatch(
                method, default(JsonElement), session, CancellationToken.None)).Response
        }
        let key = session.Route!!.Key
        try {
            await entered.Task.WaitAsync(HangLimit)
            Assert.Equal(SessionRetirement.AdmissionBusy, engine.Routes.TryBeginRetirement(key, out _))
            if wire {
                releaseHandler.SetResult()
                await postStarted.Task.WaitAsync(HangLimit)
                Assert.Equal(SessionRetirement.AdmissionBusy, engine.Routes.TryBeginRetirement(key, out _))
            }
            session.Dispose()
            let _ = Assert.Throws[InvalidOperationException](() -> engine.Routes.RequireAvailable("public", "other"))
            let _ = Assert.Throws[InvalidOperationException](() -> engine.Routes.RequireAvailable("other", "native"))
        } finally {
            let _ = releaseHandler.TrySetResult()
            releasePost.SetResult()
        }
        await pending.WaitAsync(HangLimit)
        await session.DisposeAsync().AsTask().WaitAsync(HangLimit)
        engine.Routes.RequireAvailable("public", "native")
    }

    @Theory
    @InlineData("session.extensions.reload", "lifecycle", "shutdown")
    @InlineData("session.extensions.reload", "lifecycle", "success")
    @InlineData("fixture.guarded", "barrier", "detach")
    @InlineData("fixture.guarded", "barrier", "failure")
    @InlineData("session.eventLog.read", "", "success")
    public async func SessionGuardsRecheckAdmissionAndDisposeLeases(method string, expectedGuard string, outcome string) Task {
        let clock = ManualTimeProvider()
        let entered = TaskCompletionSource[string](TaskCreationOptions.RunContinuationsAsynchronously)
        let release = TaskCompletionSource[IDisposable?](TaskCreationOptions.RunContinuationsAsynchronously)
        let enter Func[string, ValueTask[IDisposable?]] = kind -> {
            entered.SetResult(kind)
            return ValueTask[IDisposable?](release.Task)
        }
        let hooks = RequestPipelineHooks{
            EnterLifecycleLock: (_, _) -> enter("lifecycle"),
            EnterSessionBarrier: (_, _) -> enter("barrier")
        }
        let lease = FixtureLease()
        var calls = 0
        await using let engine = Open([]NativeContractRoute{Route(method, "session", ownerOnly: outcome == "detach")}, registry -> {
            registry.RegisterSession(method, (_, _, _) -> {
                calls++
                Assert.Equal(0, lease.Disposals)
                if outcome == "failure" { throw InvalidOperationException("fixture failure") }
                return Task.FromResult(JsonElement.Parse("true"))
            })
        }, clock: clock, hooks: hooks)
        using let connection = engine.OpenConnection(authenticated: true)
        using let session = engine.OpenSession(CancellationToken.None, publicId: "public")
        using let attachment = connection.AttachSession(session)
        let initialActivity = session.LastActivity
        clock.Advance(TimeSpan.FromSeconds(1))

        await using let host = DuplexTestHost(connection)
        let pending = await host.StartRawAsync(RequestBody("1", method, "{\"sessionId\":\"public\",\"waitMs\":1}"), CancellationToken.None)
        try {
            if expectedGuard != "" {
                let first = await Task.WhenAny(entered.Task, pending.Completion)
                Assert.Same(entered.Task, first)
                Assert.Equal(expectedGuard, await entered.Task)
                Assert.Equal(0, calls)
                Assert.Equal(initialActivity, session.LastActivity)
                if outcome == "shutdown" { engine.BeginShutdownPreparation() }
                if outcome == "detach" { attachment.Dispose() }
            }
        } finally {
            release.SetResult(lease)
        }
        await pending.Completion
        await host.CaptureAsync(CancellationToken.None)
        Assert.True(host.TryReadQueuedFrame(out let reply))
        Assert.Equal(expectedGuard != "", entered.Task.IsCompleted)
        Assert.Equal(if expectedGuard == "" { 0 } else { 1 }, lease.Disposals)
        if outcome == "shutdown" || outcome == "detach" {
            if outcome == "shutdown" {
                Error(reply, "1", -32000, "SERVER_SHUTTING_DOWN")
            } else {
                Error(reply, "1", -32601, "Unhandled method $method")
            }
            Assert.Equal(0, calls)
            Assert.Equal(initialActivity, session.LastActivity)
        } else {
            if outcome == "failure" {
                Error(reply, "1", -32603, "Request $method failed with message: fixture failure")
            } else {
                Assert.True(reply.GetProperty("result").GetBoolean())
            }
            Assert.Equal(1, calls)
            Assert.True(session.LastActivity > initialActivity)
        }
    }

    @Fact
    public async func GeneratedLocalAuthorityDoesNotGrantNetworkCallersAccess() Task {
        var calls = 0
        await using let engine = Open([]NativeContractRoute{Route("fixture.local", "server", local: true)}, registry -> {
            registry.RegisterServer("fixture.local", (_, _) -> {
                calls++
                return Task.FromResult(JsonElement.Parse("true"))
            })
        })
        using let tcp = engine.OpenConnection(transport: ConnectionTransport.Tcp)
        let request = []string{RequestBody("1", "fixture.local")}
        let denied = await PlayAsync(tcp, request)
        let text = InterfaceStrings.Format("S02-018", []StringSlot{StringSlot("method", "fixture.local")})
        Assert.Equal("fixture.local needs a local connection: stdio, the user-only local socket, or the connection that started the runtime.", text)
        Error(Assert.Single[JsonElement](denied), "1", -32022, text, "{\"method\":\"fixture.local\"}")
        Assert.Equal(0, calls)

        using let stdio = engine.OpenConnection(transport: ConnectionTransport.Stdio)
        let allowed = await PlayAsync(stdio, request)
        Assert.True(Assert.Single[JsonElement](allowed).GetProperty("result").GetBoolean())
        Assert.Equal(1, calls)
    }

    @Fact
    public async func ShutdownGatesRequestsButStillAcceptsResponsesAndCancellation() Task {
        let waiting = Signal()
        let callbackMethod = "fixture.callback"
        let bypassMethod = "session.permissions.handlePendingPermissionRequest"
        let lifecycle = RequestPipelineHooks{DispatchLifecycle: (_, method, _, _) ->
            if method == "status.get" { NativeResult(Task.FromResult(JsonElement.Parse("{}"))) } else { nil }}
        await using let engine = Open([]NativeContractRoute{
            Route("status.get", "server", engineHandled: true), Route("session.detach", "server", engineHandled: true),
            Route("fixture.wait", "server"), Route(callbackMethod, "clientSession"), Route(bypassMethod, "session")
        }, registry -> {
            registry.RegisterOutbound("clientSession", callbackMethod)
            registry.RegisterSession(bypassMethod, (_, _, _) -> Task.FromResult(JsonElement.Parse("true")))
            registry.RegisterServer("fixture.wait", async (_, token) -> {
                waiting.SetResult()
                await Task.Delay(Timeout.InfiniteTimeSpan, token)
                return JsonElement.Parse("true")
            })
        }, hooks: lifecycle)
        using let standard = engine.OpenConnection()
        using let supervised = engine.OpenConnection(transport: ConnectionTransport.InProcess, supervisedHost: true)
        using let session = engine.OpenSession(CancellationToken.None, publicId: "public")
        await using let host = WireHost(standard)
        await host.SendAsync(RequestBody("4", "fixture.wait"))
        await waiting.Task.WaitAsync(HangLimit)
        let callback = Call(standard, callbackMethod)
        let callbackId = (await host.ReadAsync()).GetProperty("id").GetRawText()

        engine.BeginShutdownPreparation()
        await host.SendAsync(RequestBody("1", "status.get"))
        Assert.Equal(JsonValueKind.Object, (await host.ReadAsync()).GetProperty("result").ValueKind)
        await host.SendAsync(RequestBody("2", "fixture.other"))
        Error(await host.ReadAsync(), "2", -32000, "SERVER_SHUTTING_DOWN")

        engine.FinishShutdownPreparation()
        let detach = []string{RequestBody("3", "session.detach")}
        Error(Assert.Single[JsonElement](await PlayAsync(supervised, detach)), "3", -32601, "Unhandled method session.detach")
        await host.SendAsync(detach[0])
        Error(await host.ReadAsync(), "3", -32000, "SERVER_SHUTTING_DOWN")
        await host.SendAsync(RequestBody("5", bypassMethod, "{\"sessionId\":\"public\"}"))
        Error(await host.ReadAsync(), "5", -32000, "SERVER_SHUTTING_DOWN")

        await host.SendAsync("{\"jsonrpc\":\"2.0\",\"id\":$callbackId,\"result\":42}")
        Assert.Equal(42L, await callback.WaitAsync(HangLimit))
        await host.SendAsync(Notice("$/cancelRequest", "{\"id\":4}"))
        Error(await host.ReadAsync(), "4", -32800, InterfaceStrings.Format("SX-004", 2))
        await host.FinishInputAsync()
        Assert.False(host.HasFrame())
    }

    @Fact
    public async func ShutdownAllowsOnlyOutstandingCorrelatedSettlements() Task {
        let method = "fixture.settle"
        var calls = 0
        await using let engine = Open([]NativeContractRoute{Route(method, "session")}, registry -> {
            registry.RegisterSession(method, (_, _, _) -> {
                calls++
                return Task.FromResult(JsonElement.Parse("true"))
            })
        })
        using let connection = engine.OpenConnection()
        using let otherConnection = engine.OpenConnection()
        using let session = engine.OpenSession(CancellationToken.None, publicId: "public")
        let args = "{\"sessionId\":\"public\"}"
        let matching = []string{RequestBody("1", method, args)}
        engine.BeginShutdownPreparation()
        Error(Assert.Single[JsonElement](await PlayAsync(connection, matching)), "1", -32000, "SERVER_SHUTTING_DOWN")

        using let registration = connection.RegisterSettlement(method, session.PublicId, JsonElement.Parse("1"))
        engine.FinishShutdownPreparation()
        let replies = await PlayAsync(connection, []string{
            RequestBody("1", "fixture.other", args),
            RequestBody("2", method, args),
            RequestBody("1", method, "{\"sessionId\":\"other\"}"),
            RequestBody("\"1\"", method, args),
            matching[0]
        })
        Error(replies[0], "1", -32000, "SERVER_SHUTTING_DOWN")
        Error(replies[1], "2", -32000, "SERVER_SHUTTING_DOWN")
        Error(replies[2], "1", -32000, "SERVER_SHUTTING_DOWN")
        Error(replies[3], "\"1\"", -32000, "SERVER_SHUTTING_DOWN")
        Assert.True(replies[4].GetProperty("result").GetBoolean())
        Error(Assert.Single[JsonElement](await PlayAsync(otherConnection, matching)), "1", -32000, "SERVER_SHUTTING_DOWN")

        registration.Dispose()
        Error(Assert.Single[JsonElement](await PlayAsync(connection, matching)), "1", -32000, "SERVER_SHUTTING_DOWN")
        Assert.Equal(1, calls)
    }

    @Fact
    public async func SettlementAdmissionCanFinishWhileOwnerDisposesTheRegistration() Task {
        await using let engine = Open([]NativeContractRoute{}, _ -> {})
        using let connection = engine.OpenConnection()
        engine.BeginShutdownPreparation()
        let method = "fixture.settle"
        let body = RequestBody("\"reply\\u002d1\"", method, "{\"sessionId\":\"public\"}")
        let request = Assert.IsType[Request](JsonRpcClassifier.Classify(ReadOnlyMemory[uint8](Encoding.UTF8.GetBytes(body))))
        using let message = request.Message
        using let registration = connection.RegisterSettlement(method, "public", JsonElement.Parse("\"reply-1\""))
        let ownerGate = Object()
        let ownerLocked = TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously)
        var disposal Task
        lock engine.SessionGate {
            disposal = Task.Factory.StartNew(() -> {
                lock ownerGate {
                    ownerLocked.SetResult()
                    registration.Dispose()
                }
            }, CancellationToken.None, TaskCreationOptions.LongRunning | TaskCreationOptions.DenyChildAttach, TaskScheduler.Default)
            ownerLocked.Task.WaitAsync(HangLimit).GetAwaiter().GetResult()
            // The owner cannot finish disposal until admission releases SessionGate.
            Assert.Null(RequestAdmission.CheckShutdown(engine.ShutdownPhase, connection, request))
            Assert.False(disposal.IsCompleted)
        }
        await disposal
        Assert.Equal(-32000, RequestAdmission.CheckShutdown(engine.ShutdownPhase, connection, request)!!.Code)
    }

    @Fact
    public async func PostResponseNotificationFollowsItsResponseOnTheSameWriter() Task {
        await using let engine = Open([]NativeContractRoute{Route("fixture.notify", "server")}, registry -> {
            registry.RegisterServer("fixture.notify", (args, _) -> {
                RuntimeContext.Dispatch.Current!!.NotifyAfterResponse("fixture.notice", args)
                return Task.FromResult(args)
            })
        })
        using let connection = engine.OpenConnection()
        await using let transport = DuplexTestHost(connection)
        // The script's send direction is the runtime's inbound direction in this fixture.
        let schema = ApiSchemaValidator(JsonElement.Parse("{" +
            "\"server\":{\"fixture\":{\"notice\":{\"notification\":true,\"params\":{\"type\":\"object\"}}}}," +
            "\"clientGlobal\":{\"fixture\":{\"notify\":{\"rpcMethod\":\"fixture.notify\"," +
            "\"params\":{\"type\":\"object\"},\"result\":{\"type\":\"object\"}}}}}"))
        let script = JsonElement.Parse("[" +
            "{\"send\":{\"method\":\"fixture.notify\",\"as\":\"first\",\"params\":{\"origin\":\"one\"}}}," +
            "{\"expectResponse\":{\"to\":\"first\",\"result\":{\"origin\":\"one\"}}}," +
            "{\"expect\":{\"method\":\"fixture.notice\",\"params\":{\"origin\":\"one\"}}}," +
            "{\"send\":{\"method\":\"fixture.notify\",\"as\":\"second\",\"params\":{\"origin\":\"two\"}}}," +
            "{\"expectResponse\":{\"to\":\"second\",\"result\":{\"origin\":\"two\"}}}," +
            "{\"expect\":{\"method\":\"fixture.notice\",\"params\":{\"origin\":\"two\"}}}," +
            "{\"exit\":{\"code\":0}}" +
            "]")
        let peer = PeerEngine(schema, transport, nil, ManualTimeProvider(), waitForEof: false)
        let outcome = await peer.RunAsync(script, CancellationToken.None)
        Assert.Equal(0, outcome.ExitCode)
        Assert.True(outcome.ExplicitExit)
    }

    @Fact
    @Trait("Scenario", "p03-a")
    public async func ScriptedCreatesAlwaysReplyBeforeAnnouncingTheirSession() Task {
        await using let engine = RuntimeHost.Process.OpenEngine(LaunchConfiguration(), clock: ManualTimeProvider())
        using let connection = engine.OpenConnection(authenticated: true)
        await using let transport = DuplexTestHost(connection, installWriter: true)
        let schema = ApiSchemaValidator(JsonElement.Parse("{" +
            "\"server\":{\"session\":{\"event\":{\"notification\":true,\"params\":{\"type\":\"object\"}}," +
            "\"lifecycle\":{\"notification\":true,\"params\":{\"type\":\"object\"}}}}," +
            "\"clientGlobal\":{\"session\":{\"create\":{\"rpcMethod\":\"session.create\"," +
            "\"params\":{\"type\":\"object\"},\"result\":{\"type\":\"object\"}}}}}"))
        let steps = List[string]()
        for i in 0 ... 100 {
            let name = "scripted-create-$i"
            steps.Add("{\"send\":{\"method\":\"session.create\",\"as\":\"$name\",\"params\":{\"sessionId\":\"$name\",\"availableTools\":[]}}}")
            steps.Add("{\"expectResponse\":{\"to\":\"$name\",\"result\":{\"sessionId\":\"$name\"}}}")
            steps.Add("{\"expect\":{\"method\":\"session.lifecycle\",\"params\":{\"sessionId\":\"$name\",\"type\":\"session.created\"}}}")
            steps.Add("{\"expect\":{\"method\":\"session.event\",\"params\":{\"sessionId\":\"$name\",\"event\":{\"type\":\"session.start\"}}}}")
            steps.Add("{\"expect\":{\"method\":\"session.lifecycle\",\"params\":{\"sessionId\":\"$name\",\"type\":\"session.updated\"}}}")
            steps.Add("{\"expect\":{\"method\":\"session.event\",\"params\":{\"sessionId\":\"$name\",\"event\":" +
                "{\"type\":\"session.info\",\"ephemeral\":true,\"data\":{\"infoType\":\"configuration\"}}}}}")
        }
        steps.Add("{\"exit\":{\"code\":0}}")
        let peer = PeerEngine(schema, transport, nil, engine.Clock, waitForEof: false)
        using let timeout = CancellationTokenSource(HangLimit)
        let outcome = await peer.RunAsync(JsonElement.Parse("[" + string.Join(",", steps) + "]"), timeout.Token)
        Assert.Equal(0, outcome.ExitCode)
        Assert.True(outcome.ExplicitExit)
        Assert.False(transport.TryReadQueuedFrame(out _))
    }

    @Theory
    @InlineData(false)
    @InlineData(true)
    public async func OverlappingRequestsKeepTheirStagedActionsSeparate(firstFails bool) Task {
        let staged = TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously)
        let release = TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously)
        let postWork = List[string]()
        let method = "fixture.notify"
        await using let engine = Open([]NativeContractRoute{Route(method, "server")}, registry -> {
            registry.RegisterServer(method, async (args, _) -> {
                let origin = args.GetProperty("origin").GetString()!!
                let dispatch = RuntimeContext.Dispatch.Current!!
                dispatch.NotifyAfterResponse("fixture.notice", args)
                dispatch.RunAfterResponse(_ -> {
                    postWork.Add(origin)
                    return Task.CompletedTask
                })
                if origin == "first" {
                    staged.SetResult()
                    await release.Task
                    if firstFails { throw InvalidOperationException("fixture failure") }
                }
                return args
            })
        })
        using let connection = engine.OpenConnection()
        await using let host = DuplexTestHost(connection)
        let first = await host.StartRawAsync(RequestBody("1", method, "{\"origin\":\"first\"}"), CancellationToken.None)
        try {
            let ready = await Task.WhenAny(staged.Task, first.Completion)
            Assert.Same(staged.Task, ready)
            await host.SendRawAsync(RequestBody("2", method, "{\"origin\":\"second\"}"), CancellationToken.None)
            AssertCompletionPair(host, "second", 2)
            Assert.Equal("second", Assert.Single[string](postWork))
        } finally {
            release.SetResult()
        }
        await first.Completion
        await host.CaptureAsync(CancellationToken.None)
        if firstFails {
            Assert.True(host.TryReadQueuedFrame(out let error))
            Error(error, "1", -32603, "Request $method failed with message: fixture failure")
            Assert.False(host.TryReadQueuedFrame(out _))
            Assert.Equal("second", Assert.Single[string](postWork))
        } else {
            AssertCompletionPair(host, "first")
            Assert.Equal[string]([]string{"second", "first"}, postWork)
        }
    }

    @Fact
    public async func WirePrefersDuplicateRefusalAndLeavesBudgetRefusedIdReusable() Task {
        let started = Signal()
        let release = Signal()
        let method = "fixture.wait"
        await using let engine = Open([]NativeContractRoute{Route(method, "server")}, registry -> {
            registry.RegisterServer(method, async (args, token) -> {
                if args.GetProperty("hold").GetBoolean() {
                    started.SetResult()
                    await release.Task.WaitAsync(token)
                }
                return args
            })
        })
        using let connection = engine.OpenConnection()
        // A reply can reach the peer before its request's byte lease is returned.
        // Allow all four small frames to overlap, but not a large frame plus the held request.
        let smallCharge = int64(Limits.RetainedRequestOverheadBytes + 128)
        await using let host = WireHost(connection, budget: RetainedBytesBudget(4L * smallCharge))
        await host.SendAsync(RequestBody("10", method, "{\"hold\":true}"))
        await started.Task.WaitAsync(HangLimit)
        await host.SendAsync(RequestBody("1e1", method, "{\"hold\":false}"))
        Error(await host.ReadAsync(), "1e1", -32600, "Duplicate in-flight request id")
        let padding = String('x', 3 * Limits.RetainedRequestOverheadBytes)
        let oversized = "{\"hold\":false,\"padding\":\"$padding\"}"
        await host.SendAsync(RequestBody("\"10\"", method, oversized))
        Error(await host.ReadAsync(), "\"10\"", -32603, "over its retained-request byte budget")
        await host.SendAsync(RequestBody("10.0", method, oversized))
        Error(await host.ReadAsync(), "10.0", -32600, "Duplicate in-flight request id")
        await host.SendAsync(RequestBody("\"10\"", method, "{\"hold\":false}"))
        let reused = await host.ReadAsync()
        Assert.Equal("\"10\"", reused.GetProperty("id").GetRawText())
        Assert.True(reused.TryGetProperty("result", out let reusedResult), reused.GetRawText())
        Assert.False(reusedResult.GetProperty("hold").GetBoolean())
        release.SetResult()
        Assert.Equal(10, (await host.ReadAsync()).GetProperty("id").GetInt32())
        await host.SendAsync(RequestBody("10", method, "{\"hold\":false}"))
        let numericReuse = await host.ReadAsync()
        Assert.Equal("10", numericReuse.GetProperty("id").GetRawText())
        Assert.True(numericReuse.TryGetProperty("result", out let numericResult), numericReuse.GetRawText())
        Assert.False(numericResult.GetProperty("hold").GetBoolean())
    }

    @Theory
    @InlineData("waiting")
    @InlineData("linked")
    @InlineData("committed")
    @InlineData("admission")
    @InlineData("admission-fault")
    public async func WireCancellationRespectsAdmissionAndCommit(stage string) Task {
        let cancelledText = InterfaceStrings.Format("SX-004", 2)
        Assert.Equal("Request cancelled", cancelledText)
        let entered = Signal()
        let release = Signal()
        let observed = Signal()
        let dispatched = Signal()
        let postResponse = TaskCompletionSource[CancellationToken](TaskCreationOptions.RunContinuationsAsynchronously)
        let cancelMethod = "$/cancelRequest"
        let method = "fixture.wait"
        let atAdmission = stage is "admission" or "admission-fault"
        let hooks = RequestPipelineHooks{
            EnterSessionBarrier: async (_, token) -> {
                if atAdmission {
                    entered.SetResult()
                    await release.Task.WaitAsync(token)
                    if stage == "admission-fault" {
                        throw OperationCanceledException("Unrelated admission failure")
                    }
                }
                return nil
            },
            OnNotification: (name, _, _) -> {
                if name == cancelMethod { observed.SetResult() }
                return Task.CompletedTask
            }
        }
        await using let engine = Open([]NativeContractRoute{Route(method, "session")}, registry -> {
            registry.RegisterSession(method, async (_, _, token) -> {
                using let child = stage == "linked" ? CancellationTokenSource.CreateLinkedTokenSource(token) : nil
                if stage == "committed" {
                    RuntimeContext.Dispatch.Current!!.RunAfterResponse(ownerToken -> {
                        ownerToken.ThrowIfCancellationRequested()
                        postResponse.SetResult(ownerToken)
                        return Task.CompletedTask
                    })
                }
                dispatched.SetResult()
                entered.SetResult()
                try {
                    await release.Task.WaitAsync(child?.Token ?? token)
                } catch (OperationCanceledException) when (stage == "committed") {
                    // This test method committed before it began waiting.
                }
                return JsonElement.Parse("true")
            })
        }, hooks: hooks)
        using let connection = engine.OpenConnection()
        using let session = engine.OpenSession(CancellationToken.None, publicId: "fixture")
        await using let host = WireHost(connection)
        await host.SendAsync(RequestBody("\"req\"", method, "{\"sessionId\":\"fixture\"}"))
        await entered.Task.WaitAsync(HangLimit)
        await host.SendAsync(Notice(cancelMethod, "{\"id\":\"re\\u0071\"}"))
        await observed.Task.WaitAsync(HangLimit)
        if atAdmission {
            Assert.False(dispatched.Task.IsCompleted)
            Assert.False(host.HasFrame())
            release.SetResult()
        }
        let reply = await host.ReadAsync()
        if stage == "committed" {
            Assert.True(reply.GetProperty("result").GetBoolean())
            Assert.Equal(connection.LifetimeToken, await postResponse.Task.WaitAsync(HangLimit))
        } else if stage == "admission-fault" {
            Error(reply, "\"req\"", -32603, "Request $method failed with message: Unrelated admission failure")
        } else {
            Error(reply, "\"req\"", -32800, cancelledText)
        }
        Assert.Equal(!atAdmission, dispatched.Task.IsCompleted)
    }

    @Fact
    public async func DelayedCancellationCannotReachAReusedId() Task {
        let blocked = Signal()
        let unblock = Signal()
        let cancelled = Signal()
        let entered = Signal()
        let finish = Signal()
        let hooks = RequestPipelineHooks{OnNotification: (name, _, token) -> {
            if name == "fixture.block" {
                blocked.SetResult()
                return unblock.Task.WaitAsync(token)
            }
            cancelled.SetResult()
            return Task.CompletedTask
        }}
        let method = "fixture.wait"
        await using let engine = Open([]NativeContractRoute{Route(method, "server")}, registry -> {
            registry.RegisterServer(method, async (args, token) -> {
                if args.GetProperty("hold").GetBoolean() {
                    entered.SetResult()
                    await finish.Task.WaitAsync(token)
                }
                return args
            })
        }, hooks: hooks)
        using let connection = engine.OpenConnection()
        await using let host = WireHost(connection)
        await host.SendAsync(RequestBody("1", method, "{\"hold\":false}"))
        let _ = await host.ReadAsync()
        await host.SendAsync(Notice("fixture.block", "{}"))
        await blocked.Task.WaitAsync(HangLimit)
        await host.SendAsync(Notice("$/cancelRequest", "{\"id\":1}"))
        await host.SendAsync(RequestBody("1", method, "{\"hold\":true}"))
        await entered.Task.WaitAsync(HangLimit)
        unblock.SetResult()
        await cancelled.Task.WaitAsync(HangLimit)
        finish.SetResult()
        Assert.True((await host.ReadAsync()).GetProperty("result").GetProperty("hold").GetBoolean())
        await host.FinishInputAsync()
        Assert.False(host.HasFrame())
    }

    @Fact
    public async func WireProcessesOneThousandNotificationsInOrderWhileRequestsInterleave() Task {
        let first = Signal()
        let release = Signal()
        let seen = List[int32]()
        let method = "fixture.wait"
        let noticed = Signal()
        let hooks = RequestPipelineHooks{OnNotification: (name, args, _) -> {
            if name == "fixture.notice" {
                seen.Add(args.GetValueOrDefault().GetProperty("index").GetInt32())
                if seen.Count == 1000 { noticed.SetResult() }
            }
            return Task.CompletedTask
        }}
        await using let engine = Open([]NativeContractRoute{Route(method, "server")}, registry -> {
            registry.RegisterServer(method, async (args, token) -> {
                if args.GetProperty("hold").GetBoolean() {
                    first.SetResult()
                    await release.Task.WaitAsync(token)
                }
                return args
            })
        }, hooks: hooks)
        using let connection = engine.OpenConnection()
        await using let host = WireHost(connection)
        await host.SendAsync(RequestBody("1", method, "{\"hold\":true}"))
        await first.Task.WaitAsync(HangLimit)
        for i in 0 ... 1000 {
            if i == 500 { await host.SendAsync(RequestBody("2", method, "{\"hold\":false}")) }
            await host.SendAsync(Notice("fixture.notice", "{\"index\":$i}"))
        }
        await noticed.Task.WaitAsync(HangLimit)
        for i in 0 ... 1000 { Assert.Equal(i, seen[i]) }
        Assert.Equal(2, (await host.ReadAsync()).GetProperty("id").GetInt32())
        release.SetResult()
        Assert.Equal(1, (await host.ReadAsync()).GetProperty("id").GetInt32())
        await host.FinishInputAsync()
        Assert.False(host.HasFrame())
    }

    @Fact
    public async func WireMatchesTenThousandImmediateCallbackRepliesAndPreservesIssueOrder() Task {
        var next = 1L
        let method = "fixture.callback"
        await using let engine = OpenCallbacks(method)
        using let connection = engine.OpenConnection()
        await using let host = WireHost(connection, frame -> {
            let id = frame.GetProperty("id").GetInt64()
            Assert.Equal(next, id)
            next += 1L
            Assert.Equal("session", frame.GetProperty("params").GetProperty("sessionId").GetString())
            Assert.Equal(method, frame.GetProperty("method").GetString())
            return "{\"jsonrpc\":\"2.0\",\"id\":$id,\"result\":$id}"
        })
        // A loop with multiple outstanding calls exercises issue order; the
        // sink replies from the write itself, without a test-side read step.
        let pending = List[Task[int64]]()
        for i in 0 ... 10000 {
            pending.Add(Call(connection, method))
            if pending.Count == 25 {
                let results = await Task.WhenAll(pending).WaitAsync(HangLimit)
                for j in 0 ... results.Length { Assert.Equal(int64(i - 23 + j), results[j]) }
                pending.Clear()
            }
        }
        Assert.Equal(10001L, next)
        Assert.Equal(0, connection.PendingCallbacks)
    }

    @Fact
    public async func CallbackFailuresUseFallbackAndCancellationSuppressesLateReplies() Task {
        let method = "fixture.callback"
        await using let engine = OpenCallbacks(method)
        using let connection = engine.OpenConnection()
        await using let host = WireHost(connection)
        for id in 1 ... 3 {
            let pending = engine.Requests.InvokeCallbackAsync(connection.ConnectionId, method, default(JsonElement), "s",
                Decode, failure -> {
                    Assert.Equal("callback failed", failure.Message)
                    Assert.NotNull(failure.Error)
                    let error = failure.Error.GetValueOrDefault()
                    Assert.Equal(-42, error.GetProperty("code").GetInt32())
                    Assert.Equal("remote", error.GetProperty("message").GetString())
                    Assert.Equal(id == 2, error.TryGetProperty("data", out let data))
                    if id == 2 { Assert.Equal(JsonValueKind.Null, data.ValueKind) }
                    return 99L
                }, CancellationToken.None)
            Assert.Equal(id, (await host.ReadAsync()).GetProperty("id").GetInt32())
            let dataText = id == 2 ? ",\"data\":null" : ""
            await host.SendAsync("{\"jsonrpc\":\"2.0\",\"id\":$id,\"error\":{\"code\":-42,\"message\":\"remote\"$dataText}}")
            Assert.Equal(99L, await pending.WaitAsync(HangLimit))
        }
        using let settledToken = CancellationTokenSource()
        let invalid = engine.Requests.InvokeCallbackAsync(connection.ConnectionId, method, default(JsonElement), "s",
            Decode, failure -> {
                Assert.NotNull(failure.DecodeError)
                return -1L
            }, settledToken.Token)
        Assert.Equal(3, (await host.ReadAsync()).GetProperty("id").GetInt32())
        await host.SendAsync("{\"jsonrpc\":\"2.0\",\"id\":3,\"result\":false}")
        Assert.Equal(-1L, await invalid.WaitAsync(HangLimit))
        settledToken.Cancel()
        using let stop = CancellationTokenSource()
        let cancelled = Call(connection, method, stop.Token)
        Assert.Equal(4, (await host.ReadAsync()).GetProperty("id").GetInt32())
        stop.Cancel()
        let cancel = await host.ReadAsync()
        Assert.Equal("$/cancelRequest", cancel.GetProperty("method").GetString())
        Assert.Equal(4, cancel.GetProperty("params").GetProperty("id").GetInt32())
        Assert.False(cancel.TryGetProperty("id", out _))
        let _ = await Assert.ThrowsAnyAsync[OperationCanceledException](() -> cancelled.WaitAsync(HangLimit))
        await host.SendAsync("{\"jsonrpc\":\"2.0\",\"id\":4,\"result\":99}")
        let next = Call(connection, method)
        Assert.Equal(5, (await host.ReadAsync()).GetProperty("id").GetInt32())
        await host.SendAsync("{\"jsonrpc\":\"2.0\",\"id\":5,\"result\":5}")
        Assert.Equal(5L, await next.WaitAsync(HangLimit))
        Assert.Equal(0, connection.PendingCallbacks)
    }

    @Fact
    public async func ClosingCancelsInboundAndCallbackAndRefusesFutureCalls() Task {
        let started = Signal()
        let stopped = Signal()
        let method = "fixture.callback"
        await using let engine = Open([]NativeContractRoute{Route(method, "clientSession"), Route("fixture.wait", "server")}, registry -> {
            registry.RegisterOutbound("clientSession", method)
            registry.RegisterServer("fixture.wait", async (_, token) -> {
                started.SetResult()
                try { await Signal().Task.WaitAsync(token) }
                finally { stopped.SetResult() }
                return default(JsonElement)
            })
        })
        using let connection = engine.OpenConnection()
        await using let host = WireHost(connection)
        await host.SendAsync(RequestBody("1", "fixture.wait"))
        await started.Task.WaitAsync(HangLimit)
        let pending = Call(connection, method)
        Assert.Equal(1, (await host.ReadAsync()).GetProperty("id").GetInt32())
        connection.Dispose()
        Assert.True(connection.LifetimeToken.IsCancellationRequested)
        await stopped.Task.WaitAsync(HangLimit)
        await CallbackError(pending, -32096, "connection closed")
        await CallbackError(Call(connection, method), -32096, "no live connection ${connection.ConnectionId}")
        Assert.Equal(0, connection.PendingCallbacks)
    }

    @Fact
    public async func UnauthenticatedTcpRejectsRuntimeCallbacksWithoutWriting() Task {
        let method = "fixture.callback"
        await using let engine = OpenProcess(registry -> registry.RegisterOutbound("clientSession", method)).OpenEngine(
            LaunchConfiguration(), contract: []NativeContractRoute{Route(method, "clientSession")}, connectionToken: ConnectionToken.From("t"))
        using let gated = engine.OpenConnection()
        await using let gatedHost = WireHost(gated)
        await CallbackError(Call(gated, method), -32001, "AUTHENTICATION_REQUIRED")
        await gatedHost.FinishInputAsync()
        Assert.False(gatedHost.HasFrame())
    }

    @Fact
    public async func SealedWriterClosesOwnerAndRacesPreserveTheFirstDecision() Task {
        let method = "fixture.callback"
        await using let engine = OpenCallbacks(method)
        let random = Random(2305)
        for i in 0 ... 12 {
            using let connection = engine.OpenConnection()
            await using let host = WireHost(connection)
            Assert.True(connection.RequestOutput.Complete())
            let raceStart = Signal()
            let issue Func[Task[int64]] = async () -> {
                await raceStart.Task
                return await Call(connection, method)
            }
            let close Func[Task] = async () -> {
                await raceStart.Task
                connection.Dispose()
            }
            let ownerFirst = random.Next(2) == 0
            let concurrent = i > 0
            var result Task[int64]
            var closing = Task.CompletedTask
            if concurrent && ownerFirst {
                closing = close()
                result = issue()
            } else {
                result = issue()
                if concurrent { closing = close() }
            }
            raceStart.SetResult()
            await closing.WaitAsync(HangLimit)
            let error = await Assert.ThrowsAsync[StructuredRequestException](() -> result.WaitAsync(HangLimit))
            let expected = connection.CloseReason == ConnectionCloseReason.WriterRefused ? "connection closed" :
                "no live connection ${connection.ConnectionId}"
            Assert.Equal(-32096, error.Error.Code)
            Assert.Equal(expected, error.Error.Message)
            if !concurrent { Assert.Equal(ConnectionCloseReason.WriterRefused, connection.CloseReason.GetValueOrDefault()) }
            let decision = connection.CloseReason
            connection.Dispose()
            Assert.Equal(decision, connection.CloseReason)
            Assert.Equal(0, connection.PendingCallbacks)
            Assert.False(host.HasFrame())
        }
    }

    @Fact
    public async func FatalDrainWritesEarlierReplyBeforeFinalFrameAndRefusesCallbacks() Task {
        let flushStarted = TaskCompletionSource[CancellationToken](TaskCreationOptions.RunContinuationsAsynchronously)
        let releaseFlush = Signal()
        let flushed = Signal()
        let admissionStarted = Signal()
        let releaseAdmission = Signal()
        let releasePostWork = Signal()
        let dispatched = TaskCompletionSource[bool](TaskCreationOptions.RunContinuationsAsynchronously)
        let callbackAtDeadline = TaskCompletionSource[Task[int64]](TaskCreationOptions.RunContinuationsAsynchronously)
        let callback = "fixture.callback"
        let inbound = "fixture.inbound"
        let hooks = RequestPipelineHooks{
            EnterSessionBarrier: async (_, token) -> {
                admissionStarted.SetResult()
                await releaseAdmission.Task.WaitAsync(token)
                return nil
            },
            OnRejected: _ -> { let _ = dispatched.TrySetResult(false) }
        }
        await using let engine = Open([]NativeContractRoute{Route(callback, "clientSession"), Route(inbound, "session")}, registry -> {
            registry.RegisterOutbound("clientSession", callback)
            registry.RegisterSession(inbound, (_, _, token) -> {
                token.ThrowIfCancellationRequested()
                RuntimeContext.Dispatch.Current!!.RunAfterResponse(stop -> releasePostWork.Task.WaitAsync(stop))
                dispatched.SetResult(true)
                return Task.FromResult(JsonElement.Parse("true"))
            })
        }, hooks: hooks)
        using let connection = engine.OpenConnection()
        using let session = engine.OpenSession(CancellationToken.None, publicId: "fixture")
        let clock = FatalDeadlineClock(() -> callbackAtDeadline.SetResult(Call(connection, callback)))
        let flushOnSignal Func[CancellationToken, Task] = async (token) -> {
            let _ = flushStarted.TrySetResult(token)
            await releaseFlush.Task.WaitAsync(token)
            let _ = flushed.TrySetResult()
        }
        await using let host = WireHost(connection, flush: flushOnSignal, flushAfterFrames: 2, clock: clock)
        let oversizedId = String('x', Limits.MaxRawRequestIdBytes)
        try {
            await host.SendAsync(RequestBody("1", inbound, "{\"sessionId\":\"fixture\"}"))
            await admissionStarted.Task.WaitAsync(HangLimit)
            await host.SendAsync(RequestBody("\"$oversizedId\"", "unused"))
            await CallbackError(await callbackAtDeadline.Task.WaitAsync(HangLimit), -32096,
                "no live connection ${connection.ConnectionId}")
            connection.Dispose()
            Assert.Equal(ConnectionCloseReason.FatalFrame, connection.CloseReason.GetValueOrDefault())
            Assert.Equal(0, connection.PendingCallbacks)
            releaseAdmission.SetResult()
            Assert.True(await dispatched.Task.WaitAsync(HangLimit))
            Assert.Equal("{\"jsonrpc\":\"2.0\",\"id\":1,\"result\":true}", (await host.ReadAsync()).GetRawText())
            Error(await host.ReadAsync(), "null", -32600, "Message id exceeds 4096 bytes",
                "{\"limit\":\"id\",\"max\":4096}")
            let writerToken = await flushStarted.Task.WaitAsync(HangLimit)
            Assert.True(connection.IsOpen())
            Assert.False(writerToken.IsCancellationRequested)
            Assert.False(flushed.Task.IsCompleted)
        } finally {
            let _ = releaseAdmission.TrySetResult()
            releasePostWork.SetResult()
            releaseFlush.SetResult()
        }
        await flushed.Task.WaitAsync(HangLimit)
        await host.FinishInputAsync()
        Assert.False(connection.IsOpen())
        Assert.False(host.HasFrame())
    }

    @Fact
    public async func FatalDrainSettlesPendingCallbackAndStartsCleanupBeforeWaitingForReply() Task {
        let clock = FatalDeadlineClock()
        let cleaned = Signal()
        let callback = "fixture.callback"
        let inbound = "fixture.inbound"
        var cleanupCalls = 0
        let hooks = RequestPipelineHooks{
            OnConnectionClose: (_, _) -> {
                let _ = Interlocked.Increment(ref cleanupCalls)
                let _ = cleaned.TrySetResult()
                return Task.CompletedTask
            }
        }
        var connection ConnectionScope? = nil
        await using let engine = Open([]NativeContractRoute{Route(callback, "clientSession"), Route(inbound, "server")},
            registry -> {
                registry.RegisterOutbound("clientSession", callback)
                registry.RegisterServer(inbound, async (_, token) -> {
                    await CallbackError(Call(connection!!, callback, token), -32096, "connection closed")
                    await cleaned.Task.WaitAsync(token)
                    return JsonElement.Parse("true")
                })
            }, hooks: hooks)
        using let owner = engine.OpenConnection()
        connection = owner
        await using let host = WireHost(owner, clock: clock)
        try {
            await host.SendAsync(RequestBody("1", inbound))
            Assert.Equal(callback, (await host.ReadAsync()).GetProperty("method").GetString())
            Assert.Equal(1, owner.PendingCallbacks)
            let oversizedId = String('x', Limits.MaxRawRequestIdBytes)
            await host.SendAsync(RequestBody("\"$oversizedId\"", "unused"))
            await clock.Armed.Task.WaitAsync(HangLimit)
            clock.Advance(Limits.FatalLimitFlushTimeout - TimeSpan.FromTicks(1))

            Assert.Equal("{\"jsonrpc\":\"2.0\",\"id\":1,\"result\":true}", (await host.ReadAsync()).GetRawText())
            Error(await host.ReadAsync(), "null", -32600, "Message id exceeds 4096 bytes",
                "{\"limit\":\"id\",\"max\":4096}")
            await host.FinishInputAsync()
            Assert.Equal(ConnectionCloseReason.FatalFrame, owner.CloseReason.GetValueOrDefault())
            Assert.Equal(0, owner.PendingCallbacks)
            Assert.Equal(1, cleanupCalls)
            Assert.False(host.HasFrame())
        } finally {
            clock.Advance(Limits.FatalLimitFlushTimeout)
        }
    }

    @Fact
    public async func FatalCloseRefusesSessionOpenAfterEarlyCleanup() Task {
        let clock = FatalDeadlineClock()
        let entered = Signal()
        let cleaned = Signal()
        let release = Signal()
        let inbound = "fixture.open"
        let lateSession = "late-session"
        var connection ConnectionScope? = nil
        let hooks = RequestPipelineHooks{
            OnConnectionClose: (_, _) -> {
                cleaned.SetResult()
                return Task.CompletedTask
            }
        }
        await using let engine = Open([]NativeContractRoute{Route(inbound, "server")}, registry -> {
            registry.RegisterServer(inbound, async (_, token) -> {
                entered.SetResult()
                await release.Task.WaitAsync(token)
                let owner = connection!!
                let _ = owner.Engine.OpenSession(token, owner: owner, publicId: lateSession)
                return JsonElement.Parse("true")
            })
        }, hooks: hooks)
        using let owner = engine.OpenConnection()
        connection = owner
        await using let host = WireHost(owner, clock: clock)
        try {
            await host.SendAsync(RequestBody("1", inbound))
            await entered.Task.WaitAsync(HangLimit)
            let oversizedId = String('x', Limits.MaxRawRequestIdBytes)
            await host.SendAsync(RequestBody("\"$oversizedId\"", "unused"))
            await cleaned.Task.WaitAsync(HangLimit)
            Assert.True(owner.IsOpen())
            Assert.Equal(ConnectionCloseReason.FatalFrame, owner.CloseReason.GetValueOrDefault())
            release.SetResult()

            Error(await host.ReadAsync(), "1", -32096, "no live connection ${owner.ConnectionId}")
            Error(await host.ReadAsync(), "null", -32600, "Message id exceeds 4096 bytes",
                "{\"limit\":\"id\",\"max\":4096}")
            await host.FinishInputAsync()
            Assert.Null(engine.FindSession(lateSession))
        } finally {
            let _ = release.TrySetResult()
            clock.Advance(Limits.FatalLimitFlushTimeout)
        }
    }

    @Fact
    public async func FatalDrainDeadlineClosesAndCancelsUnansweredRequest() Task {
        let started = Signal()
        let finished = TaskCompletionSource[bool](TaskCreationOptions.RunContinuationsAsynchronously)
        let release = Signal()
        let clock = FatalDeadlineClock()
        let inbound = "fixture.inbound"
        await using let engine = Open([]NativeContractRoute{Route(inbound, "server")}, registry -> {
            registry.RegisterServer(inbound, async (_, token) -> {
                started.SetResult()
                try { await release.Task.WaitAsync(token) }
                finally { finished.SetResult(token.IsCancellationRequested) }
                return JsonElement.Parse("true")
            })
        })
        using let connection = engine.OpenConnection()
        await using let host = WireHost(connection, clock: clock)
        try {
            await host.SendAsync(RequestBody("1", inbound))
            await started.Task.WaitAsync(HangLimit)
            let oversizedId = String('x', Limits.MaxRawRequestIdBytes)
            await host.SendAsync(RequestBody("\"$oversizedId\"", "unused"))
            await clock.Armed.Task.WaitAsync(HangLimit)
            clock.Advance(Limits.FatalLimitFlushTimeout - TimeSpan.FromTicks(1))
            Assert.True(connection.IsOpen())
            Assert.False(finished.Task.IsCompleted)
            Assert.False(host.HasFrame())

            clock.Advance(TimeSpan.FromTicks(1))
            await host.FinishInputAsync()
            Assert.True(await finished.Task.WaitAsync(HangLimit))
            Assert.False(connection.IsOpen())
            Assert.False(host.HasFrame())
        } finally {
            release.SetResult()
        }
    }

    @Theory
    @InlineData(false, false)
    @InlineData(true, false)
    @InlineData(false, true)
    @InlineData(true, true)
    public async func FatalDrainTimerArmingConsumesTheFlushBudget(entireBudget bool, delayInChange bool) Task {
        let budget = Limits.FatalLimitFlushTimeout
        let armingTime = entireBudget ? budget : TimeSpan.FromSeconds(2)
        let clock = FatalDeadlineClock(advanceOnRegistration: delayInChange ? TimeSpan.Zero : armingTime,
            advanceOnChange: delayInChange ? armingTime : TimeSpan.Zero)
        let flushStarted = Signal()
        let releaseFlush = Signal()
        await using let engine = Open([]NativeContractRoute{}, _ -> {})
        using let connection = engine.OpenConnection()
        await using let host = WireHost(connection, clock: clock, flush: token -> {
            if entireBudget { return Task.CompletedTask }
            flushStarted.SetResult()
            return releaseFlush.Task.WaitAsync(token)
        })
        try {
            let oversizedId = String('x', Limits.MaxRawRequestIdBytes)
            await host.SendAsync(RequestBody("\"$oversizedId\"", "unused"))
            if !entireBudget {
                await flushStarted.Task.WaitAsync(HangLimit)
                Error(await host.ReadAsync(), "null", -32600, "Message id exceeds 4096 bytes",
                    "{\"limit\":\"id\",\"max\":4096}")
                clock.Advance(budget - armingTime - TimeSpan.FromTicks(1))
                Assert.True(connection.IsOpen())
                clock.Advance(TimeSpan.FromTicks(1))
            }
            await host.Completion.WaitAsync(HangLimit)
            Assert.False(connection.IsOpen())
            Assert.False(host.HasFrame())
        } finally {
            releaseFlush.SetResult()
        }
    }

    private let HangLimit TimeSpan = TimeSpan.FromSeconds(15)

    shared {
        private async func AwaitBarrier(pending Task, timeout TimeSpan, expected string) Task {
            try { await pending.WaitAsync(timeout).ConfigureAwait(false) }
            catch (ex TimeoutException) { throw TimeoutException("Timed out waiting for $expected.", ex) }
        }

        private async func AwaitBarrier[T](pending Task[T], timeout TimeSpan, expected string) Task[T] {
            try { return await pending.WaitAsync(timeout).ConfigureAwait(false) }
            catch (ex TimeoutException) { throw TimeoutException("Timed out waiting for $expected.", ex) }
        }
    }

    private func Signal() TaskCompletionSource -> TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously)

    private func Notice(method string, args string) string ->
        "{\"jsonrpc\":\"2.0\",\"method\":\"$method\",\"params\":$args}"

    private func OpenCallbacks(method string) EngineScope ->
        Open([]NativeContractRoute{Route(method, "clientSession")}, registry -> registry.RegisterOutbound("clientSession", method))

    private func Decode(result JsonElement) int64 {
        if result.ValueKind == JsonValueKind.Number && result.TryGetInt64(out let value) { return value }
        throw JsonException("Invalid fixture result.")
    }

    private func Call(connection ConnectionScope, method string, token CancellationToken = default(CancellationToken)) Task[int64] ->
        connection.Engine.Requests.InvokeCallbackAsync(connection.ConnectionId, method,
            JsonElement.Parse("{\"sessionId\":\"not-the-binding\"}"), "session", Decode,
            _ -> throw InvalidOperationException("Unexpected fallback."), token)

    @Theory
    @InlineData("complete", false)
    @InlineData("complete", true)
    @InlineData("failed", false)
    @InlineData("timed_out", false)
    public async func EofTeardownCleansUpBeforeDrainingRequests(cleanupOutcome string, slowRequest bool) Task {
        let timeout = TestWatchdog.Timeout
        let started = TaskCompletionSource[CancellationToken](TaskCreationOptions.RunContinuationsAsynchronously)
        let cancelled = Signal()
        let releaseRequest = Signal()
        let releaseCleanup = Signal()
        let notificationStarted = Signal()
        let releaseNotification = Signal()
        let notificationFinished = Signal()
        let cleanupStarted = Signal()
        let clock = TeardownClock()
        let diagnostics = Channel.CreateUnbounded[TeardownDiagnostic]()
        let phases = List[string]()
        let phase Func[string, Task[TeardownDiagnostic]] = expected -> Phase(diagnostics, phases, expected, timeout)
        var calls = 0
        let method = "fixture.callback"
        let inbound = "fixture.inbound"
        let hooks = RequestPipelineHooks{
            OnNotification: async (_, _, _) -> {
                notificationStarted.SetResult()
                await releaseNotification.Task.ConfigureAwait(false)
                notificationFinished.SetResult()
            },
            OnConnectionClose: async (closing, _) -> {
                calls++
                Assert.True(notificationFinished.Task.IsCompletedSuccessfully)
                Assert.True(started.Task.IsCompletedSuccessfully)
                Assert.True((await started.Task.ConfigureAwait(false)).IsCancellationRequested)
                Assert.True(closing.LifetimeToken.IsCancellationRequested)
                if !slowRequest && cleanupOutcome == "complete" { let _ = releaseRequest.TrySetResult() }
                if cleanupOutcome == "failed" { throw InvalidOperationException("cleanup fixture") }
                if cleanupOutcome == "timed_out" {
                    cleanupStarted.SetResult()
                    await releaseCleanup.Task.ConfigureAwait(false)
                }
            }
        }
        using let engine = Open([]NativeContractRoute{Route(method, "clientSession"), Route(inbound, "server")},
            registry -> {
                registry.RegisterOutbound("clientSession", method)
                registry.RegisterServer(inbound, async (_, token) -> {
                    using let registration = NonblockingCancellationRegistration(token.UnsafeRegister(_ -> cancelled.SetResult(), nil))
                    started.SetResult(token)
                    await releaseRequest.Task.ConfigureAwait(false)
                    token.ThrowIfCancellationRequested()
                    return JsonElement.Parse("true")
                })
            }, clock: clock, hooks: hooks)
        using let connection = engine.OpenConnection()
        let host = WireHost(connection, clock: clock,
            report: diagnostic -> {
                clock.ObservePhase(diagnostic.Phase)
                let _ = diagnostics.Writer.TryWrite(diagnostic)
            }, timeout: timeout)
        let writer = connection.RequestOutput
        var verified = false
        try {
            await host.SendAsync("{\"jsonrpc\":\"2.0\",\"method\":\"fixture.notification\"}", "notification send")
            await AwaitBarrier(notificationStarted.Task, timeout, "notification handler entry")
            await host.SendAsync(RequestBody("1", inbound), "request send")
            let requestToken = await AwaitBarrier(started.Task, timeout, "request handler entry")
            let pending = Call(connection, method, requestToken)
            Assert.Equal(1, (await host.ReadAsync("outbound callback frame")).GetProperty("id").GetInt32())
            await AwaitBarrier(host.CompleteInputAsync(), timeout, "EOF submission")
            let running = host.Completion
            await phase("peer_eof")
            Assert.Equal(ConnectionPhase.Closing, connection.Phase)
            await phase("notification_worker")
            await clock.ExpectTimer(Limits.NotificationDrainTimeout, timeout, "notification_worker")
            Assert.False(requestToken.IsCancellationRequested)
            releaseNotification.SetResult()
            await phase("notification_worker_complete")
            await phase("active_request_grace")
            await clock.ExpectTimer(Limits.RequestCloseGrace, timeout, "active_request_grace")
            await AwaitBarrier(cancelled.Task, timeout, "request cancellation")
            Assert.False(pending.IsCompleted)
            clock.Advance(Limits.RequestCloseGrace)
            await phase("handle_close")
            if cleanupOutcome == "timed_out" {
                await AwaitBarrier(cleanupStarted.Task, timeout, "cleanup hook entry")
                await clock.ExpectTimer(Limits.ConnectionCloseCleanupTimeout, timeout, "handle_close")
                clock.Advance(Limits.ConnectionCloseCleanupTimeout - TimeSpan.FromTicks(1))
                Assert.False(pending.IsCompleted)
                Assert.False(running.IsCompleted)
                clock.Advance(TimeSpan.FromTicks(1))
            }
            let cleanup = await phase("handle_close_" + cleanupOutcome)
            Assert.Equal(cleanupOutcome != "complete", cleanup.Warning)
            if cleanupOutcome == "failed" { Assert.Equal("cleanup fixture", cleanup.Failure?.Message) }
            await AwaitBarrier(CallbackError(pending, -32096, "connection closed"), timeout, "pending callback rejection")
            await phase("active_requests")
            if slowRequest {
                await clock.ExpectTimer(Limits.RequestDrainTimeout, timeout, "active_requests")
                clock.Advance(Limits.RequestDrainTimeout - TimeSpan.FromTicks(1))
                Assert.False(running.IsCompleted)
                clock.Advance(TimeSpan.FromTicks(1))
                Assert.True((await phase("active_requests_timed_out")).Warning)
            } else {
                if cleanupOutcome != "complete" { releaseRequest.SetResult() }
                await phase("active_requests_complete")
            }
            for name in []string{"flush", "flush_complete", "writer_join", "writer_join_complete", "writer_shutdown_complete", "complete"} {
                await phase(name)
            }
            await AwaitBarrier(running, timeout, "transport completion")
            if cleanupOutcome == "complete" && !slowRequest {
                Assert.Equal(Limits.RequestCloseGrace, clock.GetElapsedTime(0L, clock.GetTimestamp()))
            }
            Assert.Equal(1, calls)
            Assert.Equal(0, connection.PendingCallbacks)
            await AwaitBarrier(writer.Completion, timeout, "owned writer completion")
            Assert.Equal(ConnectionPhase.Closed, connection.Phase)
            Assert.Null(engine.Process.FindConnection(connection.ConnectionId))
            await AwaitBarrier(CallbackError(Call(connection, method), -32096, "no live connection ${connection.ConnectionId}"),
                timeout, "callback rejection after close")
            if !slowRequest {
                Assert.Equal(-32800, (await host.ReadAsync("cancelled request reply")).GetProperty("error").GetProperty("code").GetInt32())
            }
            if cleanupOutcome == "timed_out" {
                releaseCleanup.SetResult()
                await phase("handle_close_complete")
            }
            Assert.False(diagnostics.Reader.TryPeek(out _))
            verified = true
        } finally {
            let _ = releaseNotification.TrySetResult()
            let _ = releaseRequest.TrySetResult()
            let _ = releaseCleanup.TrySetResult()
            // After a failed assertion the driver is no longer advancing the transport clock.
            try {
                try { await AwaitBarrier(host.DisposeAsync().AsTask(), timeout, "wire host disposal") }
                finally { await AwaitBarrier(engine.DisposeAsync().AsTask(), timeout, "engine disposal") }
            } catch (TimeoutException) when (!verified) { }
        }
    }

    @Fact
    public async func ShutdownDoesNotJoinBlockedLifetimeTimeoutReporter() Task {
        let clock = ManualTimeProvider()
        let callbackEntered = Signal()
        let releaseCallback = Signal()
        let warningEntered = Signal()
        let releaseWarning = Signal()
        await using let engine = Open([]NativeContractRoute{}, _ -> {}, clock: clock)
        using let connection = engine.OpenConnection()
        await using let host = WireHost(connection, clock: clock, report: diagnostic -> {
            if diagnostic.Phase == "lifetime_callbacks_timed_out" && diagnostic.Warning {
                warningEntered.SetResult()
                releaseWarning.Task.GetAwaiter().GetResult()
            }
        })
        using let registration = connection.LifetimeToken.Register(() -> {
            callbackEntered.SetResult()
            releaseCallback.Task.GetAwaiter().GetResult()
        })
        var advance Task = Task.CompletedTask
        try {
            connection.Dispose()
            let shutdown = engine.DisposeAsync(clock).AsTask()
            await callbackEntered.Task.WaitAsync(HangLimit)
            Assert.False(shutdown.IsCompleted)
            advance = Task.Factory.StartNew(() -> {
                clock.Advance(Limits.ConnectionCloseCleanupTimeout)
                // The blocked reporter must not take the last worker along with the lifetime callback.
                let _ = releaseCallback.TrySetResult()
            }, CancellationToken.None, TaskCreationOptions.LongRunning | TaskCreationOptions.DenyChildAttach, TaskScheduler.Default)
            await warningEntered.Task.WaitAsync(HangLimit)
            await shutdown.WaitAsync(HangLimit)
        } finally {
            let _ = releaseCallback.TrySetResult()
            releaseWarning.SetResult()
            await advance.WaitAsync(HangLimit)
        }
    }

    private async func Phase(diagnostics Channel[TeardownDiagnostic], phases List[string], expected string,
                             timeout TimeSpan? = nil) Task[TeardownDiagnostic] {
        let seen = await AwaitBarrier(diagnostics.Reader.ReadAsync().AsTask(), timeout ?? HangLimit, "teardown phase '$expected'")
        phases.Add(seen.Phase)
        Assert.True(seen.Phase == expected, "Expected $expected; sequence: ${string.Join(", ", phases)}")
        return seen
    }

    @Fact
    public async func RequestDrainTimerBarrierIgnoresEarlierCleanupArm() Task {
        let clock = TeardownClock()
        clock.ObservePhase("handle_close")
        let duration = Limits.RequestDrainTimeout
        let cleanup = clock.CreateTimer(_ -> {}, nil, Limits.ConnectionCloseCleanupTimeout, Timeout.InfiniteTimeSpan)
        cleanup.Dispose()

        clock.ObservePhase("active_requests")
        let armed = clock.ExpectTimer(duration, HangLimit, "active_requests")
        let passedBeforeArm = armed.IsCompleted
        let expired = Signal()
        using let drain = clock.CreateTimer(_ -> expired.SetResult(), nil, duration, Timeout.InfiniteTimeSpan)
        await armed
        Assert.False(passedBeforeArm)
        clock.Advance(duration)
        Assert.True(expired.Task.IsCompletedSuccessfully)
    }

    @Fact
    public async func ExpiredNotificationWorkerDoesNotDelayRequestDrain() Task {
        let clock = TeardownClock()
        let started = Signal()
        let release = Signal()
        let expired = TaskCompletionSource[bool](TaskCreationOptions.RunContinuationsAsynchronously)
        let hooks = RequestPipelineHooks{OnNotification: (_, _, _) -> {
            started.SetResult()
            return release.Task
        }}
        await using let engine = Open([]NativeContractRoute{}, _ -> {}, hooks: hooks)
        using let connection = engine.OpenConnection()
        await using let host = WireHost(connection, clock: clock, report: diagnostic -> {
            if diagnostic.Phase == "notification_worker_timed_out" { expired.SetResult(diagnostic.Warning) }
        })
        try {
            await host.SendAsync("{\"jsonrpc\":\"2.0\",\"method\":\"fixture.notification\"}")
            await started.Task.WaitAsync(HangLimit)
            let running = host.FinishInputAsync()
            await clock.ExpectTimer(Limits.NotificationDrainTimeout)
            clock.Advance(Limits.NotificationDrainTimeout)
            Assert.True(await expired.Task.WaitAsync(HangLimit))
            await running.WaitAsync(HangLimit)
        } finally {
            release.SetResult()
        }
    }

    @Theory
    @InlineData(false, false)
    @InlineData(false, true)
    @InlineData(true, false)
    @InlineData(true, true)
    public async func ManagedCloseUsesOpenKindAndWaitsForWriterQuiescence(tracked bool, waitFirst bool) Task {
        let clock = TeardownClock()
        await using let engine = Open([]NativeContractRoute{}, _ -> {}, clock: clock)
        let process = engine.Process
        let first = Signal()
        let releaseFirst = Signal()
        let allowFlush = Signal()
        let allowWriterDiagnostics = Signal()
        let second = Signal()
        let transportFinished = Signal()
        let selfClose = TaskCompletionSource[bool](TaskCreationOptions.RunContinuationsAsynchronously)
        let phases = Channel.CreateUnbounded[TeardownDiagnostic]()
        let report Action[TeardownDiagnostic] = diagnostic -> {
            if diagnostic.Phase == "flush" { allowFlush.Task.GetAwaiter().GetResult() }
            clock.ObservePhase(diagnostic.Phase)
            if diagnostic.Phase.StartsWith("writer_", StringComparison.Ordinal) || diagnostic.Phase == "complete" ||
               diagnostic.Phase == "flush_timed_out" {
                let _ = phases.Writer.TryWrite(diagnostic)
            }
            if diagnostic.Phase == "writer_join_timed_out" { allowWriterDiagnostics.Task.GetAwaiter().GetResult() }
        }
        var id = 0U
        let deliver Action[ReadOnlyMemory[uint8]] = frame -> {
            let text = Encoding.UTF8.GetString(frame.Span)
            if text.EndsWith("{\"id\":1}", StringComparison.Ordinal) {
                Assert.Equal(0U, process.ConnectionOpenTracked(engine.ServerId, _ -> {}))
                first.SetResult()
                releaseFirst.Task.GetAwaiter().GetResult()
                let reportSelfClose = process.ConnectionCloseAsync(id)
                Assert.True(reportSelfClose.IsCompletedSuccessfully)
                selfClose.SetResult(reportSelfClose.GetAwaiter().GetResult())
            } else {
                Assert.True(text.EndsWith("{\"id\":2}", StringComparison.Ordinal))
                second.SetResult()
            }
        }
        let completed Action = transportFinished.SetResult
        id = if tracked { process.ConnectionOpenTracked(engine.ServerId, deliver, completed: completed, report: report) }
             else { process.ConnectionOpen(engine.ServerId, deliver, completed, report) }
        let writer = process.FindConnection(id)!!.RequestOutput
        let frame = Encoding.UTF8.GetBytes("{\"id\":1}")
        let poll Func[Task[bool]] = () -> process.ConnectionCloseAndWaitAsync(id, 0U)
        try {
            Assert.True(writer.TryEnqueue(frame))
            await first.Task.WaitAsync(HangLimit)
            Assert.True(writer.TryEnqueue(Encoding.UTF8.GetBytes("{\"id\":2}")))
            let bounded = waitFirst ? process.ConnectionCloseAndWaitAsync(id, 13U) : nil
            let ordinary = process.ConnectionCloseAsync(id)
            let other = bounded ?? process.ConnectionCloseAndWaitAsync(id, 13U)
            Assert.False(other.IsCompleted)
            Assert.False(ordinary.IsCompleted)
            Assert.False(await process.ConnectionWriteAsync(id, frame))
            Assert.False(writer.TryEnqueue(frame))

            allowFlush.SetResult()
            await clock.ExpectTimer(Limits.ConnectionFlushTimeout, HangLimit, "flush")
            clock.Advance(TimeSpan.FromMilliseconds(13))
            Assert.False(await other.WaitAsync(HangLimit))
            Assert.False(ordinary.IsCompleted)
            clock.Advance(Limits.ConnectionFlushTimeout - TimeSpan.FromMilliseconds(13))
            Assert.False(await ordinary.WaitAsync(HangLimit))
            Assert.Equal("flush_timed_out", (await phases.Reader.ReadAsync().AsTask().WaitAsync(HangLimit)).Phase)
            Assert.Equal("writer_join", (await phases.Reader.ReadAsync().AsTask().WaitAsync(HangLimit)).Phase)
            await clock.ExpectTimer(Limits.WriterJoinAfterSealTimeout, HangLimit)
            clock.Advance(Limits.WriterJoinAfterSealTimeout - TimeSpan.FromTicks(1))
            Assert.False(transportFinished.Task.IsCompleted)
            clock.Advance(TimeSpan.FromTicks(1))
            let expired = await phases.Reader.ReadAsync().AsTask().WaitAsync(HangLimit)
            Assert.Equal("writer_join_timed_out", expired.Phase)
            Assert.True(expired.Warning)
            await transportFinished.Task.WaitAsync(HangLimit)
            Assert.Null(process.FindConnection(id))
            Assert.False(writer.Completion.IsCompleted)
            Assert.False(phases.Reader.TryRead(out _))
            Assert.False(await poll())
            releaseFirst.SetResult()
            Assert.False(await selfClose.Task.WaitAsync(HangLimit))
            let retry = waitFirst ? process.ConnectionCloseAsync(id) : process.ConnectionCloseAndWaitAsync(id, 1_000U)
            Assert.True(await retry.WaitAsync(HangLimit))
            Assert.False(phases.Reader.TryRead(out _))
        } finally {
            let _ = allowFlush.TrySetResult()
            let _ = releaseFirst.TrySetResult()
            let _ = allowWriterDiagnostics.TrySetResult()
        }
        Assert.Equal("writer_shutdown_complete", (await phases.Reader.ReadAsync().AsTask().WaitAsync(HangLimit)).Phase)
        Assert.Equal("complete", (await phases.Reader.ReadAsync().AsTask().WaitAsync(HangLimit)).Phase)
        await writer.Completion.WaitAsync(HangLimit)
        Assert.Equal(tracked, second.Task.IsCompletedSuccessfully)
        Assert.False(await poll())
        Assert.False(await process.ConnectionCloseAsync(id))
    }

    @Fact
    public async func OnlyOneConcurrentManagedCloseReportsQuiescence() Task {
        await using let engine = Open([]NativeContractRoute{}, _ -> {}, clock: ManualTimeProvider())
        let process = engine.Process
        let entered = Signal()
        let release = Signal()
        let id = process.ConnectionOpenTracked(engine.ServerId, _ -> {
            entered.SetResult()
            release.Task.GetAwaiter().GetResult()
        })
        try {
            Assert.True(process.FindConnection(id)!!.RequestOutput.TryEnqueue(Encoding.UTF8.GetBytes("{}")))
            await entered.Task.WaitAsync(HangLimit)
            let first = process.ConnectionCloseAndWaitAsync(id, 1_000U)
            let second = process.ConnectionCloseAndWaitAsync(id, 1_000U)
            Assert.False(first.IsCompleted)
            Assert.False(second.IsCompleted)
            release.SetResult()
            Assert.NotEqual(await first.WaitAsync(HangLimit), await second.WaitAsync(HangLimit))
        } finally {
            let _ = release.TrySetResult()
        }
    }

    @Fact
    public async func ManagedZeroBudgetCloseDoesNotReportQuiescenceAfterItsCutoff() Task {
        let clock = ClosePollClock()
        await using let engine = Open([]NativeContractRoute{}, _ -> {}, clock: clock)
        let process = engine.Process
        let finished = Signal()
        let deliver Action[ReadOnlyMemory[uint8]] = _ -> Assert.Fail("Unexpected callback.")
        let completed Action = finished.SetResult
        let id = process.ConnectionOpenTracked(engine.ServerId, deliver, completed: completed)
        clock.AfterNextTimestamp(() -> {
            clock.Advance(TimeSpan.FromMilliseconds(1))
            process.ConnectionCompleteInput(id)
            finished.Task.WaitAsync(HangLimit).GetAwaiter().GetResult()
        })

        Assert.False(await process.ConnectionCloseAndWaitAsync(id, 0U).WaitAsync(HangLimit))
        Assert.True(await process.ConnectionCloseAndWaitAsync(id, 0U).WaitAsync(HangLimit))
    }

    @Fact
    public async func ManagedLateCloseReportsAfterRuntimeRemovesConnection() Task {
        let engine = Open([]NativeContractRoute{}, _ -> {}, clock: ManualTimeProvider())
        let process = engine.Process
        let id = process.ConnectionOpenTracked(engine.ServerId, _ -> Assert.Fail("Unexpected callback."))
        await engine.DisposeAsync().AsTask().WaitAsync(HangLimit)
        Assert.Null(process.FindConnection(id))
        Assert.Equal(0U, process.ConnectionOpenTracked(engine.ServerId, _ -> {}))
        Assert.True(await process.ConnectionCloseAndWaitAsync(id, 0U))
        Assert.False(await process.ConnectionCloseAsync(id))
    }

    @Fact
    public func LifecycleStateTablesAcceptOnlySpecifiedEdges() {
        let expected = [](ConnectionPhase, ConnectionPhase){
            (ConnectionPhase.Open, ConnectionPhase.Unauthenticated),
            (ConnectionPhase.Open, ConnectionPhase.Active),
            (ConnectionPhase.Unauthenticated, ConnectionPhase.Unauthenticated),
            (ConnectionPhase.Unauthenticated, ConnectionPhase.Active),
            (ConnectionPhase.Unauthenticated, ConnectionPhase.Closing),
            (ConnectionPhase.Active, ConnectionPhase.Active),
            (ConnectionPhase.Active, ConnectionPhase.Closing),
            (ConnectionPhase.Closing, ConnectionPhase.Closed)
        }
        for from in Enum.GetValues[ConnectionPhase]() {
            for to in Enum.GetValues[ConnectionPhase]() {
                Assert.Equal(expected.Contains((from, to)), ConnectionLifecycle.Allows(from, to))
            }
        }
        let attachmentEdges = [](AttachmentPhase, AttachmentPhase){
            (AttachmentPhase.None, AttachmentPhase.Provisional),
            (AttachmentPhase.Provisional, AttachmentPhase.Subscribed),
            (AttachmentPhase.Subscribed, AttachmentPhase.Detaching),
            (AttachmentPhase.Detaching, AttachmentPhase.None)
        }
        for from in Enum.GetValues[AttachmentPhase]() {
            for to in Enum.GetValues[AttachmentPhase]() {
                Assert.Equal(attachmentEdges.Contains((from, to)), ConnectionLifecycle.Allows(from, to))
            }
        }
        using let engine = OpenProcess(_ -> {}).OpenEngine(LaunchConfiguration(), connectionToken: ConnectionToken.From("t"))
        using let tcp = engine.OpenConnection()
        using let ws = engine.OpenConnection(authenticated: true, transport: ConnectionTransport.WebSocket)
        using let stdio = engine.OpenConnection(transport: ConnectionTransport.Stdio)
        Assert.Equal(ConnectionPhase.Active, stdio.Phase)
        Assert.Equal(ConnectionPhase.Unauthenticated, ws.Phase)
        Assert.Equal(ConnectionPhase.Unauthenticated, tcp.Phase)
        tcp.MarkAuthenticated()
        Assert.Equal(ConnectionPhase.Active, tcp.Phase)
        tcp.Dispose()
        Assert.Equal(ConnectionPhase.Closed, tcp.Phase)
    }

    private class ClosePollClock : TimeProvider {
        private let clock ManualTimeProvider = ManualTimeProvider()
        private var afterTimestamp Action?
        private var pollThread int32

        internal func Advance(delta TimeSpan) -> clock.Advance(delta)
        public override prop TimestampFrequency int64 { get -> clock.TimestampFrequency }
        public override func GetUtcNow() DateTimeOffset -> clock.GetUtcNow()
        public override func CreateTimer(callback TimerCallback, state object?, dueTime TimeSpan, period TimeSpan) ITimer ->
            clock.CreateTimer(callback, state, dueTime, period)

        internal func AfterNextTimestamp(action Action) {
            pollThread = Environment.CurrentManagedThreadId
            afterTimestamp = action
        }

        public override func GetTimestamp() int64 {
            let sampled = clock.GetTimestamp()
            if Environment.CurrentManagedThreadId == pollThread {
                let action = afterTimestamp
                afterTimestamp = nil
                action?.Invoke()
            }
            return sampled
        }
    }

    private class TeardownClock : TimeProvider {
        private let clock ManualTimeProvider = ManualTimeProvider(DateTimeOffset.MinValue)
        private let armed Channel[(string, TimeSpan)] = Channel.CreateUnbounded[(string, TimeSpan)]()
        private var phase string = ""

        internal func Advance(delta TimeSpan) -> clock.Advance(delta)
        internal func ObservePhase(name string) -> Volatile.Write(ref phase, name)
        public override func GetTimestamp() int64 -> clock.GetTimestamp()
        public override prop TimestampFrequency int64 { get -> clock.TimestampFrequency }
        public override func GetUtcNow() DateTimeOffset -> clock.GetUtcNow()
        internal async func ExpectTimer(duration TimeSpan, timeout TimeSpan? = nil, expectedPhase string? = nil) Task {
            using let cancellation = CancellationTokenSource(timeout ?? TestWatchdog.Timeout)
            try {
                for {
                    let (armedPhase, dueTime) = await armed.Reader.ReadAsync(cancellation.Token).ConfigureAwait(false)
                    // Cleanup can arm a timer even on success, and its duration matches the request drain's.
                    if expectedPhase != nil && armedPhase != expectedPhase { continue }
                    Assert.Equal(duration, dueTime)
                    return
                }
            } catch (failure OperationCanceledException) when (cancellation.IsCancellationRequested) {
                throw TimeoutException("Timed out waiting for the ${expectedPhase ?? "teardown"} timer to arm.", failure)
            }
        }
        public override func CreateTimer(callback TimerCallback, state object?, dueTime TimeSpan, period TimeSpan) ITimer {
            let armedPhase = Volatile.Read(in phase)
            let timer = clock.CreateTimer(callback, state, dueTime, period)
            let _ = armed.Writer.TryWrite((armedPhase, dueTime))
            return timer
        }
    }

    private async func CallbackError(call Task[int64], code int32, message string) Task {
        let error = await Assert.ThrowsAsync[StructuredRequestException](() -> call.WaitAsync(HangLimit))
        Assert.Equal(code, error.Error.Code)
        Assert.Equal(message, error.Error.Message)
    }

    private class FatalDeadlineClock(onRegistration Action? = nil, advanceOnRegistration TimeSpan = default(TimeSpan),
                                     advanceOnChange TimeSpan = default(TimeSpan)) : TimeProvider {
        private let clock ManualTimeProvider = ManualTimeProvider()
        private var deadlineRegistered int32
        internal let Armed TaskCompletionSource = TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously)

        internal func Advance(delta TimeSpan) -> clock.Advance(delta)
        public override func GetUtcNow() DateTimeOffset -> clock.GetUtcNow()
        public override func GetTimestamp() int64 -> clock.GetTimestamp()
        public override prop TimestampFrequency int64 { get -> clock.TimestampFrequency }

        public override func CreateTimer(callback TimerCallback, state object?, dueTime TimeSpan, period TimeSpan) ITimer {
            if (dueTime == Timeout.InfiniteTimeSpan || dueTime == Limits.FatalLimitFlushTimeout) &&
                Interlocked.Exchange(ref deadlineRegistered, 1) == 0 {
                if advanceOnRegistration != TimeSpan.Zero { clock.Advance(advanceOnRegistration) }
                let timer = clock.CreateTimer(callback, state, dueTime, period)
                onRegistration?.Invoke()
                if dueTime == Timeout.InfiniteTimeSpan {
                    return FatalDeadlineTimer(timer, Armed, () -> {
                        if advanceOnChange != TimeSpan.Zero { clock.Advance(advanceOnChange) }
                    })
                }
                let _ = Armed.TrySetResult()
                return timer
            }
            return clock.CreateTimer(callback, state, dueTime, period)
        }
    }

    private class FatalDeadlineTimer(inner ITimer, armed TaskCompletionSource, onFirstChange Action) : ITimer {
        private var changedOnce int32

        public func Change(dueTime TimeSpan, period TimeSpan) bool {
            if Interlocked.Exchange(ref changedOnce, 1) == 0 { onFirstChange() }
            let changed = inner.Change(dueTime, period)
            let _ = armed.TrySetResult()
            return changed
        }

        public func Dispose() { inner.Dispose() }
        public func DisposeAsync() ValueTask -> inner.DisposeAsync()
    }

    private class WireHost : IOutboundFrameSink, IAsyncDisposable {
        private let pipe Pipe = Pipe()
        private let frames Channel[JsonElement] = Channel.CreateUnbounded[JsonElement]()
        private let connection ConnectionScope
        private let reply Func[JsonElement, string?]?
        private let flush Func[CancellationToken, Task]?
        private let flushAfterFrames int32
        private var written int32
        private let running Task
        private let hangLimit TimeSpan
        private var inputCompleted bool

        internal init(connection ConnectionScope, reply Func[JsonElement, string?]? = nil, budget RetainedBytesBudget? = nil,
            flush Func[CancellationToken, Task]? = nil, flushAfterFrames int32 = 1, clock TimeProvider? = nil,
            report Action[TeardownDiagnostic]? = nil, timeout TimeSpan? = nil) {
            this.connection = connection
            this.reply = reply
            this.flush = flush
            this.flushAfterFrames = flushAfterFrames
            hangLimit = timeout ?? TimeSpan.FromSeconds(15)
            running = connection.RunFramedAsync(pipe.Reader, FramingKind.Ndjson, this, clock ?? ManualTimeProvider(), () -> {},
                CancellationToken.None, budget, report)
        }

        internal func SendAsync(body string, expected string = "input send") Task ->
            AwaitBarrier(pipe.Writer.WriteAsync(Encoding.UTF8.GetBytes(body + "\n")).AsTask(), hangLimit, expected)

        internal func ReadAsync(expected string = "outbound frame") Task[JsonElement] ->
            AwaitBarrier(frames.Reader.ReadAsync().AsTask(), hangLimit, expected)
        internal func HasFrame() bool -> frames.Reader.TryPeek(out _)
        internal prop Completion Task -> running

        public async func WriteFrameAsync(frame ReadOnlyMemory[uint8], token CancellationToken) ValueTask {
            let value = JsonElement.Parse(frame.Span)
            written += 1
            if let answer = reply?.Invoke(value) { await SendAsync(answer) }
            else { Assert.True(frames.Writer.TryWrite(value)) }
        }

        public func FlushAsync(token CancellationToken) ValueTask {
            if written >= flushAfterFrames {
                if let run = flush { return ValueTask(run.Invoke(token)) }
            }
            return ValueTask.CompletedTask
        }

        internal func CompleteInputAsync() Task {
            if inputCompleted { return Task.CompletedTask }
            inputCompleted = true
            return pipe.Writer.CompleteAsync().AsTask()
        }

        internal async func FinishInputAsync() Task {
            await AwaitBarrier(CompleteInputAsync(), hangLimit, "EOF submission")
            await AwaitBarrier(running, hangLimit, "transport completion")
        }

        public async func DisposeAsync() ValueTask {
            connection.Dispose()
            try { await FinishInputAsync() } catch (OperationCanceledException) {}
        }
    }

    private func AssertCompletionPair(host DuplexTestHost, origin string, id int32 = 1) {
        Assert.True(host.TryReadQueuedFrame(out let reply))
        Assert.Equal(id, reply.GetProperty("id").GetInt32())
        Assert.Equal(origin, reply.GetProperty("result").GetProperty("origin").GetString())
        Assert.True(host.TryReadQueuedFrame(out let notice))
        Assert.Equal("fixture.notice", notice.GetProperty("method").GetString())
        Assert.Equal(origin, notice.GetProperty("params").GetProperty("origin").GetString())
        Assert.False(host.TryReadQueuedFrame(out _))
    }

    private func Route(method string, methodScope string, local bool = false, engineHandled bool = false,
                       ownerOnly bool = false) NativeContractRoute ->
        NativeContractRoute(method, methodScope, method, true, nil, ContractAccess(local, false, ownerOnly),
            "stable", "fixture", "public", engineHandled)

    private func Open(routes []NativeContractRoute, register Action[NativeHandlerRegistry], clock TimeProvider? = nil,
                      hooks RequestPipelineHooks? = nil, launch LaunchConfiguration? = nil) EngineScope {
        return OpenProcess(register).OpenEngine(launch ?? LaunchConfiguration(), contract: routes, clock: clock, requestHooks: hooks)
    }

    private func OpenProcess(register Action[NativeHandlerRegistry]) ProcessScope {
        let registry = SeamRegistry()
        let fixture = Fixtures(register)
        registry.SessionConstruction.Register(fixture)
        registry.SessionControl.Register(fixture)
        registry.NativeSessionExecution.Register(fixture)
        registry.MethodInvocation.Register(fixture)
        registry.LifecycleProvider.Register(fixture)
        registry.NativeHandlerRegistrars.Register(fixture)
        registry.Build()
        return ProcessScope(registry)
    }

    private func RequestBody(id string, method string, args string = "{}") string ->
        "{\"jsonrpc\":\"2.0\",\"id\":$id,\"method\":\"$method\",\"params\":$args}"

    private func Error(response JsonElement, id string, code int32, message string, data string? = nil) {
        Assert.Equal("2.0", response.GetProperty("jsonrpc").GetString())
        Assert.Equal(id, response.GetProperty("id").GetRawText())
        Assert.False(response.TryGetProperty("result", out _))
        let error = response.GetProperty("error")
        Assert.Equal(code, error.GetProperty("code").GetInt32())
        Assert.Equal(message, error.GetProperty("message").GetString())
        Assert.Equal(data != nil, error.TryGetProperty("data", out let actual))
        if data != nil { Assert.Equal(data, actual.GetRawText()) }
    }

    private async func PlayAsync(connection ConnectionScope, requests []string) Task[List[JsonElement]] {
        await using let host = DuplexTestHost(connection)
        for body in requests {
            await host.SendRawAsync(body, CancellationToken.None)
        }
        let frames = List[JsonElement]()
        while host.TryReadQueuedFrame(out let frame) { frames.Add(frame) }
        return frames
    }

    private class DuplexTestHost : IPeerTransport {
        private let connection ConnectionScope
        private let tasks OwnedTaskScope = OwnedTaskScope()
        private let toRuntime InProcessFrameSink
        private let inbound Channel[ReadOnlyMemory[uint8]] = Channel.CreateUnbounded[ReadOnlyMemory[uint8]]()
        private let outbound Channel[ReadOnlyMemory[uint8]] = Channel.CreateUnbounded[ReadOnlyMemory[uint8]]()
        private let peerFrames Queue[JsonElement] = Queue[JsonElement]()
        private let writer OutboundFrameWriter
        private var closed bool

        internal init(connection ConnectionScope, installWriter bool = false) {
            this.connection = connection
            toRuntime = InProcessFrameSink(frame -> { Assert.True(inbound.Writer.TryWrite(frame)) })
            let toPeer = InProcessFrameSink(frame -> { Assert.True(outbound.Writer.TryWrite(frame)) })
            let onFatal Action[Exception] = error -> { let _ = outbound.Writer.TryComplete(error) }
            writer = if installWriter { connection.StartWriter(IdentityEncoder(), toPeer, onFatal) }
                else { OutboundFrameWriter(tasks, IdentityEncoder(), toPeer, onFatal) }
        }

        internal async func StartRawAsync(body string, token CancellationToken) Task[OwnedTaskHandle] {
            await toRuntime.WriteFrameAsync(ReadOnlyMemory[uint8](Encoding.UTF8.GetBytes(body)), token)
            let bytes = await inbound.Reader.ReadAsync(token)
            let request = Assert.IsType[Request](JsonRpcClassifier.Classify(bytes))
            return connection.Engine.Requests.Start(connection, request, writer, token)
        }

        internal async func SendRawAsync(body string, token CancellationToken) Task {
            let pending = await StartRawAsync(body, token)
            await pending.Completion
            await CaptureAsync(token)
        }

        internal async func CaptureAsync(token CancellationToken) Task {
            // An empty body marks the writer reaching this fixture's read boundary.
            // This makes a missing frame fail the script without waiting on a wall clock.
            Assert.True(writer.TryEnqueue(default(ReadOnlyMemory[uint8])))
            while true {
                let frame = await outbound.Reader.ReadAsync(token)
                if frame.IsEmpty { return }
                peerFrames.Enqueue(JsonElement.Parse(frame.Span))
            }
        }

        public func IsClosed() bool -> closed
        public func GetDisconnectToken() CancellationToken -> tasks.Token
        public func TryReadQueuedFrame(out frame JsonElement) bool -> peerFrames.TryDequeue(out frame)
        public func WriteFrameAsync(frame JsonElement, token CancellationToken) Task -> SendRawAsync(frame.GetRawText(), token)

        public func ReadFrameAsync(token CancellationToken) Task[JsonElement] {
            token.ThrowIfCancellationRequested()
            let _ = TryReadQueuedFrame(out let frame)
            return Task.FromResult(frame)
        }

        public func CheckQuietAsync(duration TimeSpan, clock TimeProvider, token CancellationToken) Task { throw NotSupportedException() }
        public func WriteStdoutLineAsync(text string, token CancellationToken) Task { throw NotSupportedException() }
        public func WriteStderrLineAsync(text string, token CancellationToken) Task { throw NotSupportedException() }

        public async func CloseTransportAsync(token CancellationToken) Task {
            if closed { return }
            closed = true
            let _ = writer.Complete()
            await writer.Completion.WaitAsync(token)
        }

        public async func DisposeAsync() ValueTask {
            try {
                await CloseTransportAsync(CancellationToken.None)
            } finally {
                await tasks.DisposeAsync()
            }
        }
    }

    private class Fixtures : ISessionConstruction, ISessionControl, INativeSessionExecution, IMethodInvocation,
                             ILifecycleProvider, INativeHandlerRegistrar {
        private let register Action[NativeHandlerRegistry]
        internal init(register Action[NativeHandlerRegistry]) { this.register = register }
        public prop FeatureId string -> "fixture"
        public func RegisterNativeHandlers(registry NativeHandlerRegistry) -> register(registry)
    }

    private class IdentityEncoder : IFrameEncoder {
        public func Encode(body ReadOnlyMemory[uint8]) ReadOnlyMemory[uint8] -> body
    }

    private class FixtureLease : IDisposable {
        internal prop Disposals int32 { get; private set; }
        public func Dispose() { Disposals++ }
    }
}
