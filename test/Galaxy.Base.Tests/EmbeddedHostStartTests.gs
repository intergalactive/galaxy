package Galaxy.Base.Tests

import Galaxy.Base
import Galaxy.Base.Concurrency
import Galaxy.Base.Configuration
import Galaxy.Base.IO
import Galaxy.Base.Processes
import Galaxy.Base.Protocol
import Galaxy.Base.Strings
import Galaxy.Base.Tests.Protocol
import Galaxy.Base.Time
import Galaxy.ProcessSupport
import Galaxy.Runtime
import Galaxy.Runtime.Core
import Galaxy.Runtime.Core.Providers
import Galaxy.Runtime.Host
import Galaxy.Testing.Common
import Microsoft.Win32.SafeHandles
import System
import System.Collections.Concurrent
import System.Collections.Generic
import System.Diagnostics
import System.IO
import System.IO.MemoryMappedFiles
import System.IO.Pipes
import System.Linq
import System.Net.Http
import System.Runtime.InteropServices
import System.Security.Cryptography
import System.Text
import System.Text.Json
import System.Threading
import System.Threading.Tasks
import Xunit

@Collection("Process environment")
public class EmbeddedHostStartTests {
    private let limit TimeSpan = TestLiveness.Watchdog

    @Theory
    @InlineData(true, false, 0, "stdio", true)
    @InlineData(true, false, 0, "stdio-no-connect", true)
    @InlineData(true, false, 0, "tcp", true)
    @InlineData(true, false, 0, "unready", false)
    @InlineData(true, true, 0, "stdio", false)
    @InlineData(true, false, 2, "tcp", false)
    @InlineData(false, false, 0, "stdio", false)
    public async func HostPrewarmIsOptionalLocalAndJoinedAtShutdown(windows bool, optOut bool, options int32,
                                                                  ready string, expected bool) Task {
        using let temp = TestTempDirectory("shell-prewarm")
        let data = WrapperArgumentTests.PrivateDataDirectory(temp)
        let path = temp.ChildPath(if OperatingSystem.IsWindows() { "pwsh.exe" } else { "pwsh" })
        File.WriteAllText(path, "")
        if !OperatingSystem.IsWindows() { File.SetUnixFileMode(path, UnixFileMode.UserRead | UnixFileMode.UserExecute) }
        let args = if optOut { []string{"--data-dir=$data", "--no-eager-powershell-resolution"} }
            else { []string{"--data-dir=$data"} }
        let (_, diagnostic, launch) = WrapperArguments.ParseWithConfiguration(args)
        Assert.Null(diagnostic)
        let cleanup = TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously)
        let probe = ShellTestProcess(nil, cleanup: cleanup.Task)
        let target = RecordingExecutionTarget(spawn: (_ ExecutionSpawn) -> probe, kind: "local")
        let process = ProcessScope(HostScopeFixture.CreateRegistry(executionTarget: target))
        let knobs = EnvironmentKnobRegistry(LogEnvironment(Dictionary[string, string?]{
            ["PATH"] = Path.GetDirectoryName(path), ["OTHER"] = "excluded"}), TimeProvider.System)
        using let stderr = StringWriter()
        let id = EmbeddedHostStart.StartParsed(process, launch!!, Dictionary[string, string](), uint32(options), stderr,
            knobs, TimeProvider.System, windows, standalone: true, connectionToken: nil, executionLaunchers: nil)
        Assert.NotEqual(0U, id)
        try {
            let runtime = StandaloneRuntime(process, TimeProvider.System, stderr)
            if ready is "stdio" or "stdio-no-connect" { await OpenPrewarmStdioAsync(runtime, id, ready == "stdio") }
            if ready == "tcp" { runtime.NotifyTcpReady(id) }
            if expected {
                await probe.Waiting.Task.WaitAsync(limit)
                Assert.Equal(ExecutionTargetDescriptor.Local, Assert.Single(target.Descriptors))
                let request = Assert.Single(target.Requests)
                Assert.Equal(path, request.Argv[0])
                Assert.Equal(AppContext.BaseDirectory, request.Cwd)
                Assert.Contains(request.Environment, entry -> entry.Key == "PATH" && entry.Value == temp.Path)
                Assert.All(request.Environment, entry -> Assert.True(entry.Key is "PATH" or "SystemRoot"))
            }
            let shutdown = process.HostShutdownAsync(id)
            if expected {
                await probe.Disposing.Task.WaitAsync(limit)
                Assert.False(shutdown.IsCompleted)
            }
            cleanup.SetResult()
            Assert.True(await shutdown.WaitAsync(limit))
            Assert.Equal(if expected { 1 } else { 0 }, target.Requests.Count)
        } finally {
            let _ = cleanup.TrySetResult()
            let _ = await process.HostShutdownAsync(id).WaitAsync(limit)
        }
    }

    private async func OpenPrewarmStdioAsync(runtime StandaloneRuntime, server uint32, connect bool) Task {
        let replying = TaskCompletionSource[string](TaskCreationOptions.RunContinuationsAsynchronously)
        let connection = runtime.ConnectionOpenTracked(server, FramingKind.ContentLength, frame -> {
            let _ = replying.TrySetResult(Encoding.UTF8.GetString(frame.Span))
        }, (_ int64) -> {}, () -> {}, () -> {})
        Assert.NotEqual(0U, connection)
        try {
            if connect {
                let body = "{\"jsonrpc\":\"2.0\",\"id\":1,\"method\":\"connect\",\"params\":{}}"
                let request = Encoding.ASCII.GetBytes("Content-Length: ${body.Length}\r\n\r\n$body")
                Assert.True(await runtime.ConnectionWriteAsync(connection, request).WaitAsync(limit))
                Assert.Contains("\"result\"", await replying.Task.WaitAsync(limit), StringComparison.Ordinal)
            }
        } finally {
            Assert.True(await runtime.ConnectionCloseAndWaitAsync(connection, 1000U).WaitAsync(limit))
        }
    }

    @Fact
    public async func InheritedDisplayUpdatesDoesNotReachFlagResolution() Task {
        using let temp = TestTempDirectory("thinking-display")
        let data = WrapperArgumentTests.PrivateDataDirectory(temp)
        let name = "THINKING_DISPLAY_UPDATES"
        let knobs = EnvironmentKnobRegistry(LogEnvironment(Dictionary[string, string?]{[name] = "true"}), TimeProvider.System)
        let process = NewProcess()
        using let errors = StringWriter()
        let id = await Start(process, []string{"--data-dir=$data"}, errors, knobs: knobs)
        Assert.NotEqual(0U, id)
        await using let engine = process.FindServer(id)!!
        using let connection = engine.OpenConnection(authenticated: true)
        let resolve = connection.Dispatch("featureFlags.resolve", JsonElement.Parse("{}"), nil, CancellationToken.None)
        let resolved = await Assert.IsType[NativeResult](resolve).Response.WaitAsync(limit)
        Assert.False(resolved.GetProperty("flags").GetProperty(name).GetBoolean())
        let options = JsonElement.Parse("{\"provider\":{\"type\":\"anthropic\",\"baseUrl\":\"https://provider.invalid\",\"apiKey\":\"fixture\"},\"model\":\"claude-opus-5.5\"}")
        using let session = engine.OpenSession(CancellationToken.None, sessionOptions: options, owner: connection)
        let read = connection.Dispatch("session.featureFlags.read", JsonElement.Parse("{}"), session, CancellationToken.None)
        let state = await Assert.IsType[NativeResult](read).Response.WaitAsync(limit)
        Assert.False(state.GetProperty("flags").GetProperty(name).GetBoolean())
        let provider = session.Providers.Resolve(ProviderKey("anthropic", ProviderKind.Anthropic))
        let thinking = provider.Configuration.ResolvePolicy("claude-opus-5.5", nil).Reasoning.Anthropic
        Assert.False(thinking.DisplayUpdates)
        Assert.DoesNotContain(knobs.SnapshotReads().Reads, read -> read.Name == name)
        let overrides = Dictionary[string, bool]{[name] = true}
        using let overridden = engine.OpenSession(CancellationToken.None, overrides: overrides)
        Assert.True(overridden.FeatureFlags.Snapshot().IsEnabled(name))
    }

    @Fact
    public async func StandaloneProviderTakesOneProxySnapshotPerTurnWithoutChangingEmbeddedSnapshot() Task {
        using let temp = TestTempDirectory("provider-proxy-start")
        let data = WrapperArgumentTests.PrivateDataDirectory(temp)
        let values = Dictionary[string, string?](if OperatingSystem.IsWindows() { StringComparer.OrdinalIgnoreCase } else { StringComparer.Ordinal })
        values["HTTPS_PROXY"] = "http://first.invalid"
        let knobs = EnvironmentKnobRegistry(LogEnvironment(values), TimeProvider.System)
        let process = NewProcess()
        using let errors = StringWriter()
        let argv = Encode([]string{"--data-dir=$data"})
        let standaloneId = EmbeddedHostStart.Start(process, argv, nil, 0U, errors, knobs, TimeProvider.System, standalone: true)
        Assert.NotEqual(0U, standaloneId)
        await using let standalone = process.FindServer(standaloneId)!!
        let embeddedId = await Start(process, []string{"--data-dir=$data"}, errors, knobs: knobs)
        Assert.NotEqual(0U, embeddedId)
        await using let embedded = process.FindServer(embeddedId)!!

        let initial = standalone.Fetch.CreateProviderClient().NetworkingId
        Assert.Equal(initial, embedded.Fetch.CreateProviderClient().NetworkingId)
        values["HTTPS_PROXY"] = "http://second.invalid"
        Assert.NotEqual(initial, standalone.Fetch.CreateProviderClient().NetworkingId)
        Assert.Equal(initial, embedded.Fetch.CreateProviderClient().NetworkingId)

        values["HTTPS_PROXY"] = "http://user:\uFFFD@127.0.0.1:0"
        let invalid = standalone.Fetch.CreateProviderClient()
        let _ = values.Remove("HTTPS_PROXY")
        Assert.NotEqual(standalone.Fetch.CreateProviderClient().NetworkingId, invalid.NetworkingId)
        Assert.Equal(initial, embedded.Fetch.CreateProviderClient().NetworkingId)
        let failure = await Assert.ThrowsAsync[ProviderHttpConfigurationException](() ->
            invalid.OpenAsync(Uri("https://example.invalid"), HttpMethod.Get, Array.Empty[FetchHeader](), nil, CancellationToken.None))
        Assert.Equal("Invalid environment proxy URL.", failure.Message)
    }

    @Fact
    public async func LiveProxyAliasHandoffNeverProducesADirectRoute() Task {
        let proxy = "http://proxy.invalid"
        let values = Dictionary[string, string?](StringComparer.Ordinal)
        values["HTTPS_PROXY"] = proxy
        let knobs = EnvironmentKnobRegistry(ObservedEnvironment((name string) -> {
            let value = if values.TryGetValue(name, out let current) { current } else { nil }
            if name == "https_proxy" && value == nil {
                values[name] = proxy
                let _ = values.Remove("HTTPS_PROXY")
            }
            return value
        }), TimeProvider.System)

        let captured = FetchStartupEnvironment.CaptureLiveProxy(knobs, false)
        Assert.Equal(proxy, captured.HttpsProxy)
        let remote = FetchProxyContext(Uri("https://example.invalid"), captured, ProxyMode.Environment, FetchOwner(FetchOwnerKind.None))
        Assert.Equal(Uri(proxy), await FetchProxy.SelectAsync(remote, nil, CancellationToken.None))
    }

    @Fact
    public async func LiveProxyRejectsMalformedStartupOverrideWithoutFallingBack() Task {
        let values = Dictionary[string, string?](StringComparer.Ordinal){
            ["https_proxy"] = "http://live.invalid", ["HTTPS_PROXY"] = "http://fallback.invalid"
        }
        let knobs = EnvironmentKnobRegistry(LogEnvironment(values), TimeProvider.System)
        let startup = Dictionary[string, string?](StringComparer.Ordinal){
            ["https_proxy"] = "http://user:\uFFFD@proxy.invalid",
            ["NO_PROXY"] = "example.invalid,\uFFFD"
        }
        let captured = FetchStartupEnvironment.CaptureLiveProxy(knobs, false, startup)
        Assert.Null(captured.NoProxy)
        let remote = FetchProxyContext(Uri("https://example.invalid"), captured, ProxyMode.Environment, FetchOwner(FetchOwnerKind.None))
        let failure = await Assert.ThrowsAsync[FetchProxyConfigurationException](async () -> {
            let _ = await FetchProxy.SelectAsync(remote, nil, CancellationToken.None)
        })
        Assert.Equal("Invalid environment proxy URL.", failure.Message)
    }

    @Theory
    @InlineData(false)
    @InlineData(true)
    public async func DefaultAndExplicitEnvironmentModeRouteBySchemeAndBypass(explicitMode bool) Task {
        using let temp = TestTempDirectory("provider-proxy-mode")
        let data = WrapperArgumentTests.PrivateDataDirectory(temp)
        let (launch, error, _) = LaunchArguments.Parse(if explicitMode { []string{"--data-dir=$data", "--proxy-mode=environment"} }
            else { []string{"--data-dir=$data"} })
        Assert.Null(error)
        let owner = FetchOwner(FetchOwnerKind.None)
        let clauses = Dictionary[string, string]{
            ["HTTPS_PROXY"] = "proxy:8080", ["HTTP_PROXY"] = "proxy:8081", ["http_proxy"] = "lower:8081",
            ["NO_PROXY"] = " .internal, *.Bypass:443 ", ["ALL_PROXY"] = "ignored:8080", ["GALAXY_SYSTEM_PROXY"] = "false"
        }
        let capture = () -> FetchProxyEnvironment.Capture(key -> if clauses.TryGetValue(key, out let value) { value } else { nil })
        let env = capture()
        for (target, expected) in [](string, string?){
            ("https://remote.invalid", "http://proxy:8080/"), ("wss://remote.invalid", "http://proxy:8080/"),
            ("http://remote.invalid", "http://lower:8081/"), ("https://internal", nil), ("https://a.internal", nil),
            ("https://a.bypass", nil), ("https://a.bypass:8443", "http://proxy:8080/"),
            ("https://notinternal", "http://proxy:8080/"), ("https://127.9.8.7", nil), ("https://[::1]", nil)
        } {
            let context = FetchProxyContext(Uri(target), env, launch!!.ProxyMode, owner)
            Assert.Equal(expected, (await FetchProxy.SelectAsync(context, nil, CancellationToken.None))?.AbsoluteUri)
        }
        clauses.Clear()
        clauses["ALL_PROXY"] = "ignored:8080"
        let context = FetchProxyContext(Uri("https://remote.invalid"), capture(), launch!!.ProxyMode, owner)
        Assert.Null(await FetchProxy.SelectAsync(context, nil, CancellationToken.None))
    }

    @OsFact(TestOs.Unix, "Uses case-sensitive Unix environment names.")
    public async func EmbeddedStartupConfirmsProxyAliasesAndFreezesTheirRouting() Task {
        using let temp = TestTempDirectory("embedded-proxy-handoff")
        let data = WrapperArgumentTests.PrivateDataDirectory(temp)
        let values = Dictionary[string, string?](StringComparer.Ordinal)
        values["HTTPS_PROXY"] = "http://inherited.invalid"
        let knobs = EnvironmentKnobRegistry(ObservedEnvironment((name string) -> {
            let value = if values.TryGetValue(name, out let current) { current } else { nil }
            if name == "https_proxy" && value == nil && values.Remove("HTTPS_PROXY") {
                values[name] = "http://inherited.invalid"
            }
            return value
        }), TimeProvider.System)
        let process = NewProcess()
        using let errors = StringWriter()
        let id = await Start(process, []string{"--data-dir=$data"}, errors, knobs: knobs)
        Assert.NotEqual(0U, id)
        await using let engine = process.FindServer(id)!!
        Assert.True(engine.Environment.Value.TryGet("https_proxy", out let captured))
        Assert.Equal("http://inherited.invalid", captured)
        let configured = engine.Fetch.CreateProviderClient().NetworkingId
        let _ = values.Remove("https_proxy")
        Assert.Equal(configured, engine.Fetch.CreateProviderClient().NetworkingId)

        values["https_proxy"] = "http://inherited.invalid"
        let overrideId = await Start(process, []string{"--data-dir=$data"}, errors, knobs: knobs,
            env: Utf8("{\"https_proxy\":\"http://override.invalid\"}"))
        Assert.NotEqual(0U, overrideId)
        await using let overridden = process.FindServer(overrideId)!!
        Assert.True(overridden.Environment.Value.TryGet("https_proxy", out let explicitProxy))
        Assert.Equal("http://override.invalid", explicitProxy)
        Assert.NotEqual(configured, overridden.Fetch.CreateProviderClient().NetworkingId)
    }

    @Fact
    public async func UnstableLiveProxyCaptureFailsClosedExceptForLoopback() Task {
        var revision = 0
        let knobs = EnvironmentKnobRegistry(ObservedEnvironment((name string) -> {
            if name != "https_proxy" { return nil }
            revision++
            return "http://proxy-$revision.invalid"
        }), TimeProvider.System)
        let captured = FetchStartupEnvironment.CaptureLiveProxy(knobs, false)
        let owner = FetchOwner(FetchOwnerKind.None)
        let remote = FetchProxyContext(Uri("https://example.invalid"), captured, ProxyMode.Environment, owner)
        let failure = await Assert.ThrowsAsync[FetchProxyConfigurationException](async () -> {
            let _ = await FetchProxy.SelectAsync(remote, nil, CancellationToken.None)
        })
        Assert.Equal("Proxy environment changed during capture.", failure.Message)
        let loopback = FetchProxyContext(Uri("http://127.0.0.1"), captured, ProxyMode.Environment, owner)
        Assert.Null(await FetchProxy.SelectAsync(loopback, nil, CancellationToken.None))
    }

    private class ObservedEnvironment(read Func[string, string?]) : IEnvironmentKnobSource {
        public func Read(name string) string? -> read(name)
        public func TakeConnectionToken() string? -> nil
    }

    @Fact
    public async func ValidationUsesExactDiagnosticsInOrderAndDoesNotWrite() Task {
        using let temp = TestTempDirectory("embedded-validation")
        let data = WrapperArgumentTests.PrivateDataDirectory(temp)
        File.WriteAllText(Path.Combine(data, "seed"), "unchanged")
        let missing = temp.ChildPath("missing")
        let escaped = missing.Replace("\\", "\\\\")
        let dataArg = "--data-dir=$data"
        let bundleTarget = "${BundledSearchBinaries.Platform}-${BundledSearchBinaries.ArchitectureName}"
        let prefix = InterfaceStrings.Format("S01-026", []StringSlot{StringSlot("error", "")})
        Assert.Equal("Failed to configure standalone runtime: ", prefix)
        let rows = [](string, []string, string){
            ("S01-003", []string{"--config-source", "--log-level=loud"}, "missing value for --config-source"),
            ("S01-003", []string{dataArg, "--offline", "--offline-allow-host="}, "missing value for --offline-allow-host"),
            ("S01-034", []string{"--secret-store=loud", "--log-level=loud"}, "--data-dir is required"),
            ("S01-035", []string{"--data-dir=relative", "--config-source=relative"}, "--data-dir requires an absolute path"),
            ("S01-036", []string{"--data-dir=$missing", "--config-source=relative"}, "data directory '$escaped' does not exist or is not a directory"),
            ("S01-038", []string{dataArg, "--config-source=relative", "--secret-store=loud"}, "--config-source requires an absolute path"),
            ("S01-039", []string{dataArg, "--config-source=$missing", "--secret-store=loud"}, "config source '$escaped' does not exist or is not a directory"),
            ("S01-040", []string{dataArg, "--secret-store=loud", "--proxy-mode=loud"}, "invalid --secret-store 'loud'; expected memory, file, encrypted-file or os-keychain"),
            ("S01-026", []string{dataArg, "--secret-store=file"}, "the file secret store is unavailable: this build has no backend for the selected secret store"),
            ("S01-041", []string{dataArg, "--secret-store=os-keychain"}, "the OS keychain is unavailable: this build has no backend for the selected secret store"),
            ("S01-047", []string{dataArg, "--proxy-mode=loud", "--offline-allow-host=example.org"}, "invalid --proxy-mode 'loud'; expected environment"),
            ("S01-047", []string{dataArg, "--proxy-mode=ambient"}, "invalid --proxy-mode 'ambient'; expected environment"),
            ("S01-062", []string{dataArg, "--offline-allow-host=example.org", "--log-level=loud"}, "invalid --offline-allow-host 'example.org'; it needs --offline and a host name or IP literal with an optional port"),
            ("S01-062", []string{dataArg, "--offline", "--offline-allow-host=[::1]:65536", "--log-level=loud"}, "invalid --offline-allow-host '[::1]:65536'; it needs --offline and a host name or IP literal with an optional port"),
            ("S01-074", []string{dataArg, "--log-level=loud", "--log-dir=relative"}, "invalid --log-level 'loud'; expected none, error, warn, info, debug or trace"),
            ("S01-075", []string{dataArg, "--log-dir=relative"}, "--log-dir requires an absolute path"),
            ("S01-007", []string{dataArg, "--bundled-binary-root=relative"}, "--bundled-binary-root requires an absolute path"),
            ("S01-010", []string{dataArg, "--bundled-binary-root=$missing"},
                "failed to initialize bundled search binaries at $escaped; provide an absolute root containing executable ripgrep/bin/$bundleTarget/rg and tgrep/bin/$bundleTarget/tgrep assets (.exe on Windows)"),
            ("S01-076", []string{dataArg, "--containment-helper", "relative"}, "--containment-helper requires an absolute path"),
            ("S01-076", []string{dataArg, "--containment-helper="}, "--containment-helper requires an absolute path")
        }
        let before = TreeDigest(data)
        let process = NewProcess()
        for (id, args, expected) in rows {
            using let errors = StringWriter()
            let server = await Start(process, args, errors, options: EmbeddedHostStart.FileLoggingOption)
            Assert.Equal(0U, server)
            Assert.True(errors.ToString() == prefix + expected + Environment.NewLine, "Unexpected $id: $errors")
            Assert.Equal(before, TreeDigest(data))
            Assert.False(Directory.Exists(missing))
        }
    }

    @Theory
    @InlineData("missing")
    @InlineData("missing-default")
    @InlineData("non-executable")
    @InlineData("mismatch")
    @InlineData("host")
    public async func UnusableContainmentHelperFailsStartWithoutFallback(which string) Task {
        using let temp = TestTempDirectory("embedded-helper-fail")
        let data = WrapperArgumentTests.PrivateDataDirectory(temp)
        let path = switch which {
            case "host": Environment.ProcessPath!!
            case "mismatch": Path.Combine(AppContext.BaseDirectory, ExeName("ContainmentFixture"))
            default: temp.ChildPath(ContainmentHelper.FileName)
        }

        if which == "non-executable" { File.WriteAllText(path, "not an executable") }
        let reason = switch which {
            case "missing" or "missing-default": "not found"
            case "mismatch": "version 0.0.0-mismatched-fixture does not match runtime ${BuildIdentity.Version}"
            default: "not executable"
        }
        let before = TreeDigest(data)
        using let errors = StringWriter()
        let process = NewProcess()
        let args = if which == "missing-default" { []string{"--data-dir=$data"} }
                   else { []string{"--data-dir=$data", "--containment-helper", path} }
        let module = if which == "missing-default" { temp.ChildPath("Galaxy.Runtime.dll") } else { nil }
        Assert.Equal(0U, await Start(process, args, errors, runtimeModulePath: module))
        let escaped = LaunchDiagnostic.Escape(path)
        let failure = InterfaceStrings.Format("S01-077", []StringSlot{StringSlot("path", escaped), StringSlot("reason", reason)})
        Assert.Equal("process containment helper '$escaped' cannot be used: $reason", failure)
        Assert.Equal("Failed to configure standalone runtime: " + failure + Environment.NewLine, errors.ToString())
        Assert.Equal(before, TreeDigest(data))
    }

    @Fact
    public func HardLinkedHostIsRejectedBeforeProbe() {
        using let temp = TestTempDirectory("embedded-hard-linked-host")
        let host = FixtureHelper(temp, "environment")
        let alias = temp.ChildPath(ContainmentHelper.FileName)
        let linked = if OperatingSystem.IsWindows() { WindowsHardLink(alias, host, 0) != 0 }
                     else if OperatingSystem.IsMacOS() { MacHardLink(host, alias) == 0 }
                     else { LinuxHardLink(host, alias) == 0 }
        Assert.True(linked, "Unable to create the host hard link (error ${Marshal.GetLastPInvokeError()}).")
        let error = Assert.Throws[IOException](() -> {
            using let _ = Galaxy.Base.Processes.ExecutableImage.OpenHelper(alias, host)
        })
        Assert.Contains("embedding executable cannot be used", error.Message)
    }

    @OsFact(TestOs.Windows, "Windows batch dispatch.")
    public async func WindowsScriptIsNeverInvokedAsHelper() Task {
        using let temp = TestTempDirectory("embedded-helper-script")
        let data = WrapperArgumentTests.PrivateDataDirectory(temp)
        let script = temp.ChildPath("helper.cmd")
        let marker = temp.ChildPath("executed")
        File.WriteAllText(script, "@echo off\r\necho executed>\"$marker\"\r\n")
        using let errors = StringWriter()
        Assert.Equal(0U, await Start(NewProcess(), []string{"--data-dir=$data", "--containment-helper=$script"}, errors))
        Assert.Contains("cannot be used: not executable", errors.ToString())
        Assert.False(File.Exists(marker))
    }

    @OsFact(TestOs.Unix, "Uses the native image-mapping lookup.")
    public func MappedImageLocationComesFromTheAddress() {
        AssertMappedImageLocation("module with spaces.so")
    }

    @OsTheory(TestOs.Linux, "Uses the filename spelling reported by Linux process maps.")
    @InlineData("runtime\npackage/module with spaces.so", "runtime\\012package/module with spaces.so")
    @InlineData("module\\012with spaces.so", "module\nwith spaces.so")
    @InlineData("module\nwith\\012escapes.so", "module\nwith\nescapes.so")
    public func MappedImageLocationDistinguishesNewlineFromLiteralEscape(name string, decoy string) {
        AssertMappedImageLocation(name, decoy)
    }

    private func AssertMappedImageLocation(name string, decoy string? = nil) {
        using let temp = TestTempDirectory("runtime-mapped-path")
        let file = temp.ChildPath(name)
        let _ = Directory.CreateDirectory(Path.GetDirectoryName(file)!!)
        File.WriteAllText(file, "image")
        if decoy != nil {
            let other = temp.ChildPath(decoy)
            let _ = Directory.CreateDirectory(Path.GetDirectoryName(other)!!)
            File.WriteAllText(other, "wrong image")
        }
        using let mapping = MemoryMappedFile.CreateFromFile(file, FileMode.Open, nil, 0, MemoryMappedFileAccess.Read)
        using let view = mapping.CreateViewAccessor(0, 0, MemoryMappedFileAccess.Read)
        let path = RuntimeModule.MappedImagePath(view.SafeMemoryMappedViewHandle.DangerousGetHandle())
        Assert.True(Path.IsPathFullyQualified(path), path)
        Assert.EndsWith(name, path, StringComparison.Ordinal)
        using let original = Galaxy.Base.Processes.ExecutableImage.Open(file, false)
        using let mapped = Galaxy.Base.Processes.ExecutableImage.Open(path, false)
        Assert.True(original.Identity.SameFile(mapped.Identity))
    }

    @OsFact(TestOs.Linux, "Uses the filename spelling reported by Linux process maps.")
    public func MappedImageLocationRejectsAmbiguousSpellingsOfTheSameFile() {
        using let temp = TestTempDirectory("runtime-mapped-ambiguous-path")
        let file = temp.ChildPath("module\nimage.so")
        File.WriteAllText(file, "image")
        Assert.Equal(0, LinuxHardLink(file, temp.ChildPath("module\\012image.so")))
        using let mapping = MemoryMappedFile.CreateFromFile(file, FileMode.Open, nil, 0, MemoryMappedFileAccess.Read)
        using let view = mapping.CreateViewAccessor(0, 0, MemoryMappedFileAccess.Read)
        Assert.Equal("", RuntimeModule.MappedImagePath(view.SafeMemoryMappedViewHandle.DangerousGetHandle()))
    }

    @Theory
    @InlineData(false)
    @InlineData(true)
    public async func EmbeddedShutdownTerminatesAllTreesUsingDiscoveredOrOverriddenHelper(useOverride bool) Task {
        using let temp = TestTempDirectory("embedded-helper")
        using let watchdog = CancellationTokenSource(TimeSpan.FromSeconds(40))
        let data = WrapperArgumentTests.PrivateDataDirectory(temp)
        let nativeDir = temp.ChildPath("runtimes/rid/native")
        let module = Path.Combine(nativeDir, "Galaxy.Runtime.dll")
        let packaged = CopyRuntime(nativeDir)
        let helper = if useOverride { CopyRuntime(temp.ChildPath("custom helper")) } else { packaged }
        let args = if useOverride { []string{"--data-dir=$data", "--containment-helper", helper} } else { []string{"--data-dir=$data"} }
        let process = NewProcess()
        using let errors = StringWriter()
        let server = await Start(process, args, errors, runtimeModulePath: module)
        Assert.True(server != 0U, errors.ToString())
        var shuttingDown = false
        let clock = ShellEscalationClock()
        try {
            let target = process.FindServer(server)!!.Execution.Bind(ExecutionPlacement.Host)
            let request = ExecutionSpawn(FixtureArguments("tree", "inherit"), data, FixtureEnvironment())
            let first = await target.SpawnAsync(request, watchdog.Token)
            using let firstOut = StreamReader(first.StandardOutput)
            using let firstRoot = Process.GetProcessById(int32.Parse((await firstOut.ReadLineAsync(watchdog.Token))!!))
            using let firstLeaf = Process.GetProcessById(int32.Parse((await firstOut.ReadLineAsync(watchdog.Token))!!))
            let second = await target.SpawnAsync(request, watchdog.Token)
            using let secondOut = StreamReader(second.StandardOutput)
            using let secondRoot = Process.GetProcessById(int32.Parse((await secondOut.ReadLineAsync(watchdog.Token))!!))
            using let secondLeaf = Process.GetProcessById(int32.Parse((await secondOut.ReadLineAsync(watchdog.Token))!!))
            using let launchingShell = CancellationTokenSource(TestWatchdog.Timeout)
            let shellArgs = []string{ExecutionTests.Dotnet(), Path.Combine(AppContext.BaseDirectory, "ContainmentFixture.dll"), "shell-tree"}
            let attached = await target.SpawnAsync(ExecutionSpawn.ForShell(shellArgs,
                data, ShellManagerTests.NativeEnvironment(), clock), launchingShell.Token)
            using let runningShell = CancellationTokenSource(TestWatchdog.Timeout)
            let pids = await ShellManagerTests.ReadTreePidsAsync(attached, runningShell.Token)
            using let root = Process.GetProcessById(pids[0])
            using let middle = Process.GetProcessById(pids[1])
            using let leaf = Process.GetProcessById(pids[2])
            let members = []Process{firstRoot, firstLeaf, secondRoot, secondLeaf, root, middle, leaf}
            for member in members { Assert.False(member.HasExited) }
            shuttingDown = true
            using let stopping = CancellationTokenSource(TestWatchdog.Timeout)
            let shutdown = process.HostShutdownAsync(server)
            await DriveShellShutdownAsync(shutdown, clock, stopping.Token)
            Assert.True(await shutdown)
            for member in members { await member.WaitForExitAsync(stopping.Token) }
        } finally {
            if !shuttingDown {
                using let cleanup = CancellationTokenSource(TestWatchdog.Timeout)
                let shutdown = process.HostShutdownAsync(server)
                await DriveShellShutdownAsync(shutdown, clock, cleanup.Token)
                Assert.True(await shutdown)
            }
        }
    }

    private async func DriveShellShutdownAsync(shutdown Task, clock ShellEscalationClock, token CancellationToken) Task {
        if !OperatingSystem.IsWindows() {
            using let next = CancellationTokenSource.CreateLinkedTokenSource(token)
            let poll = clock.NextPollAsync(next.Token)
            if await Task.WhenAny(shutdown, poll).WaitAsync(token) != shutdown {
                clock.Advance(TimeSpan.FromSeconds(5))
            } else { next.Cancel() }
        }
        await clock.DriveUntilAsync(shutdown, token)
    }

    @Theory
    @InlineData(false)
    @InlineData(true)
    public async func ContainedSpawnDoesNotUseMissingOrReplacedHelper(replace bool) Task {
        using let temp = TestTempDirectory("embedded-helper-removed")
        let helper = CopyRuntime(temp.ChildPath("helper"))
        let data = WrapperArgumentTests.PrivateDataDirectory(temp)
        let marker = temp.ChildPath("launched")
        let process = NewProcess()
        using let errors = StringWriter()
        let server = await Start(process, []string{"--data-dir=$data", "--containment-helper=$helper"}, errors)
        Assert.True(server != 0U, errors.ToString())
        try {
            File.Move(helper, helper + ".verified")
            if replace {
                let fixture = Path.Combine(Path.GetDirectoryName(helper)!!, ExeName("ContainmentFixture"))
                File.Copy(fixture, helper)
                if !OperatingSystem.IsWindows() { File.SetUnixFileMode(helper, File.GetUnixFileMode(fixture)) }
            }
            using let watchdog = CancellationTokenSource(TimeSpan.FromSeconds(15))
            let target = process.FindServer(server)!!.Execution.Bind(ExecutionPlacement.Host)
            let request = ExecutionSpawn(FixtureArguments("mark-launch", marker), data, FixtureEnvironment())
            let _ = await Assert.ThrowsAsync[IOException](() -> target.SpawnAsync(request, watchdog.Token))
            Assert.False(File.Exists(marker))
        } finally {
            Assert.True(await process.HostShutdownAsync(server).WaitAsync(limit))
        }
    }

    @Fact
    public async func EmbeddedOverrideDoesNotActAsItsOwnProbeOwner() Task {
        using let temp = TestTempDirectory("embedded-helper-missing-owner")
        let data = WrapperArgumentTests.PrivateDataDirectory(temp)
        let helper = FixtureHelper(temp, "environment")
        let module = temp.ChildPath("different-package/Galaxy.Runtime.dll")
        using let errors = StringWriter()
        let args = []string{"--data-dir=$data", "--containment-helper=$helper"}

        Assert.Equal(0U, await Start(NewProcess(), args, errors, runtimeModulePath: module))
        Assert.Contains("cannot be used: not executable", errors.ToString())
        Assert.False(File.Exists(Path.Combine(Path.GetDirectoryName(helper)!!, "probe-env")))
    }

    @Fact
    public async func EmbeddedHelperUsesMinimalEnvironmentAndOnlyIntendedWindowsHandles() Task {
        using let temp = TestTempDirectory("embedded-helper-environment")
        let data = WrapperArgumentTests.PrivateDataDirectory(temp)
        let helper = FixtureHelper(temp, "environment")
        let directory = Path.GetDirectoryName(helper)!!
        let sentinel = temp.ChildPath("inheritable-sentinel")
        using let ambientHandle = File.OpenHandle(sentinel, FileMode.CreateNew, FileAccess.ReadWrite, FileShare.Read)
        if OperatingSystem.IsWindows() {
            Assert.NotEqual(0, WindowsSetHandleInformation(ambientHandle.DangerousGetHandle(), 1, 1))
            File.WriteAllLines(Path.Combine(directory, "probe-handle"), []string{ambientHandle.DangerousGetHandle().ToString(), sentinel})
        }
        let process = NewProcess()
        let secret = "GALAXY_EMBEDDED_HELPER_TEST_SECRET"
        let previous = Environment.GetEnvironmentVariable(secret)
        using let errors = StringWriter()
        var server = 0U
        try {
            Environment.SetEnvironmentVariable(secret, "must-not-be-inherited")
            server = await Start(process, []string{"--data-dir=$data", "--containment-helper=$helper"}, errors)
            Assert.True(server != 0U, errors.ToString())
            using let timeout = CancellationTokenSource(TimeSpan.FromSeconds(15))
            let marker = temp.ChildPath("ran")
            let target = process.FindServer(server)!!.Execution.Bind(ExecutionPlacement.Host)
            let argv = FixtureArguments("mark-launch", marker).Concat(
                []string{Path.Combine(directory, "supervisor-handle")})
            let request = ExecutionSpawn.ForShell(argv, data, FixtureEnvironment())
            let child = await target.SpawnAsync(request, timeout.Token)
            try { Assert.Equal(0, await child.WaitForExitAsync(timeout.Token)) }
            finally { await child.DisposeAsync() }
            Assert.True(File.Exists(marker))
            for name in []string{"probe-env", "supervisor-env"} {
                let keys = File.ReadAllLines(Path.Combine(directory, name))
                Assert.DoesNotContain(secret, keys)
                // CoreFoundation and Windows ARM64 can add these at child startup.
                Assert.All(keys, key -> Assert.True(key == "DOTNET_ROOT" ||
                    (OperatingSystem.IsMacOS() && key == "__CF_USER_TEXT_ENCODING") ||
                    (OperatingSystem.IsWindows() && (string.Equals(key, "SystemRoot", StringComparison.OrdinalIgnoreCase) ||
                     (RuntimeInformation.OSArchitecture == System.Runtime.InteropServices.Architecture.Arm64 &&
                      string.Equals(key, "PROCESSOR_ARCHITECTURE", StringComparison.OrdinalIgnoreCase)))), key))
            }
            Assert.False(File.Exists(Path.Combine(directory, "unexpected-handle")))
        } finally {
            Environment.SetEnvironmentVariable(secret, previous)
            if server != 0U { Assert.True(await process.HostShutdownAsync(server).WaitAsync(limit)) }
        }
    }

    @OsFact(TestOs.Windows, "Checks inherited handles in a suspended Windows sibling.")
    public async func HostSiblingCannotInheritLiveProbePipeEnds() Task {
        using let temp = TestTempDirectory("embedded-helper-sibling-handles")
        let helper = FixtureHelper(temp, "version")
        let eventName = "gx-probe-test-${Guid.NewGuid():N}"
        let report = temp.ChildPath("handles")
        using let ready = EventWaitHandle(false, EventResetMode.ManualReset, "$eventName-ready")
        using let release = EventWaitHandle(false, EventResetMode.ManualReset, "$eventName-release")
        using let control = AnonymousPipeServerStream(PipeDirection.Out, HandleInheritability.None)
        using let controlObject = control.ClientSafePipeHandle
        let env = List[KeyValuePair[string, string?]]()
        for entry in FixtureEnvironment() { env.Add(KeyValuePair[string, string?](entry.Key, entry.Value)) }
        let framework = Directory.GetParent(typeof(object).Assembly.Location)!!.Parent!!.Parent!!.Parent!!.FullName
        env.Add(KeyValuePair[string, string?]("DOTNET_ROOT", framework))
        let launch = ContainmentLaunch(helper, environment: env)
        let owner = ContainmentLaunch(helper, []string{"probe-windows-owner", eventName, report}, environment: env)
        using let image = ExecutableImage.Open(helper)
        owner.BindImage(image.Identity)
        let probe = TestLiveness.RunDedicated(() -> ContainmentProbe.Run(launch, owner, image.Identity))
        try {
            using let timeout = CancellationTokenSource(TimeSpan.FromSeconds(15))
            while !ready.WaitOne(0) && !probe.IsCompleted { await Task.Delay(10, timeout.Token) }
            Assert.True(ready.WaitOne(0), "The owner did not reach the live pipe checkpoint.")
            let lines = File.ReadAllLines(report)
            Assert.Equal(4, lines.Length)
            using let ownerProcess = WindowsNative.OpenProcess(0x40, 0, uint32.Parse(lines[0]))
            Assert.False(ownerProcess.IsInvalid)
            AssertSiblingInheritsOnlyControl(helper, controlObject.DangerousGetHandle(), ownerProcess, lines)
        } finally {
            let _ = release.Set()
            let _ = await probe.WaitAsync(TimeSpan.FromSeconds(20))
        }
        Assert.Equal("${ProcessContainment.SupervisorArgument} ${BuildIdentity.Version}${Environment.NewLine}", await probe)
    }

    private func AssertSiblingInheritsOnlyControl(executable string, control nint, owner SafeFileHandle, lines []string) {
        let current = WindowsCurrentProcess()
        Assert.NotEqual(0, WindowsDuplicateHandle(current, control, current, out let alternate, 0, 1, 2))
        using let inheritable = SafeFileHandle(alternate, true)
        Assert.NotEqual(control, alternate)
        let file = Marshal.StringToCoTaskMemUni(executable)
        try {
            var startup = default(WindowsStartupInfoEx)
            startup.Size = uint32(Marshal.SizeOf[WindowsStartupInfoEx]() - IntPtr.Size)
            Assert.NotEqual(0, WindowsNative.CreateProcess(file, 0, 0, 0, 1, 4, 0, 0, ref startup, out let child))
            using let process = SafeFileHandle(child.Process, true)
            using let thread = SafeFileHandle(child.Thread, true)
            try {
                AssertSiblingHandleTable(child.Process, current, control, owner, lines)
            } finally {
                let _ = WindowsTerminateProcess(process, 0)
                let _ = WindowsNative.WaitForSingleObject(process, 5000)
            }
        } finally {
            Marshal.FreeCoTaskMem(file)
        }
    }

    private func AssertSiblingHandleTable(sibling nint, current nint, control nint, owner SafeFileHandle, lines []string) {
        let expected = List[SafeFileHandle]()
        try {
            for i in 1 ... lines.Length {
                let handle = nint(int64.Parse(lines[i]))
                Assert.NotEqual(0, WindowsDuplicateHandle(owner.DangerousGetHandle(), handle, current, out let copy, 0, 0, 2))
                expected.Add(SafeFileHandle(copy, true))
            }
            var foundControl = false
            for slot in WindowsHandleSlots(sibling) {
                Assert.NotEqual(0, WindowsDuplicateHandle(sibling, slot, current, out let copy, 0, 0, 2))
                using let local = SafeFileHandle(copy, true)
                if WindowsCompareObjectHandles(control, copy) != 0 {
                    Assert.NotEqual(control, slot)
                    foundControl = true
                }
                for probeEnd in expected {
                    Assert.Equal(0, WindowsCompareObjectHandles(probeEnd.DangerousGetHandle(), copy))
                }
            }
            Assert.True(foundControl, "The sibling did not inherit the control object at its different handle value.")
        } finally {
            for handle in expected { handle.Dispose() }
        }
    }

    private func WindowsHandleSlots(process nint) List[nint] {
        // ProcessHandleInformation has two pointer-sized header fields and a fixed entry per handle.
        let processHandleInformation = 51
        let headerSize = 2 * IntPtr.Size
        let entrySize = 3 * IntPtr.Size + 16
        var size = 4096
        for size <= 1024 * 1024 {
            let buffer = Marshal.AllocHGlobal(size)
            try {
                let status = WindowsQueryProcessInformation(process, processHandleInformation, buffer, size, out let required)
                if status == -1073741820 { // STATUS_INFO_LENGTH_MISMATCH
                    size = Math.Max(size * 2, required)
                    continue
                }
                Assert.Equal(0, status)
                let count = Marshal.ReadIntPtr(buffer).ToInt64()
                Assert.InRange(count, 0L, int64((size - headerSize) / entrySize))
                let slots = List[nint](int32(count))
                for i in 0 ... int32(count) {
                    slots.Add(Marshal.ReadIntPtr(buffer, headerSize + i * entrySize))
                }
                return slots
            } finally {
                Marshal.FreeHGlobal(buffer)
            }
        }
        throw IOException("The suspended sibling's handle table exceeded the test buffer limit.")
    }

    @OsTheory(TestOs.Linux, "Linux executes the containment helper through /proc/self/fd.")
    @InlineData(0)
    @InlineData(1)
    @InlineData(2)
    public func VersionProbeWorksWithAClosedStandardDescriptor(descriptor int32) Task ->
        AssertProbeWorksWithHostSetting(descriptor.ToString())

    @OsFact(TestOs.Linux, "The fixture sets the Linux SIGCHLD disposition.")
    public func VersionProbeOwnsChildrenWhenHostIgnoresSigchld() Task ->
        AssertProbeWorksWithHostSetting("ignore-sigchld")

    @OsFact(TestOs.Linux, "Uses a dedicated Linux process group and verifies reaping in procfs.")
    public async func HostGroupTerminationDoesNotAbandonTheProbeTree() Task {
        using let temp = TestTempDirectory("embedded-helper-host-group")
        let helper = FixtureHelper(temp, "host-group")
        let options = ChildProcessOptions(ExecutionTests.Dotnet())
        options.Arguments.Add(Path.Combine(AppContext.BaseDirectory, "ContainmentFixture.dll"))
        options.Arguments.Add("probe-host-setting")
        options.Arguments.Add("host-group")
        options.Arguments.Add(helper)
        options.Timeout = TimeSpan.FromSeconds(20)
        let directory = Path.GetDirectoryName(helper)!!
        let proceed = Path.Combine(directory, "probe-proceed")
        let host = ChildProcessRunner.RunAsync(options)
        var pidfd = -1
        var completed = false
        try {
            using let ready = CancellationTokenSource(TestLiveness.Watchdog)
            while !File.Exists(Path.Combine(directory, "probe-ready")) && !host.IsCompleted {
                await Task.Delay(20, ready.Token)
            }
            Assert.True(File.Exists(Path.Combine(directory, "probe-ready")), "The probe did not publish its child before signaling the host.")
            let root = int32.Parse(File.ReadAllText(Path.Combine(directory, "probe-root-pid")))
            let descendant = int32.Parse(File.ReadAllText(Path.Combine(directory, "probe-pid")))
            let rootIdentity = LinuxStatFields(root)!!
            let identity = LinuxStatFields(descendant)!!
            Assert.Equal(root.ToString(), identity[1])
            if RuntimeInformation.ProcessArchitecture is System.Runtime.InteropServices.Architecture.X64 or System.Runtime.InteropServices.Architecture.Arm64 {
                let candidate = int32(UnixSpawnNative.Syscall(434, nint(descendant), 0, 0, 0)) // pidfd_open
                if candidate >= 0 {
                    let pinned = LinuxStatFields(descendant)
                    if pinned != nil && pinned[1] == identity[1] && pinned[19] == identity[19] &&
                        LinuxProbeMemberExists(root, rootIdentity[19]) {
                        pidfd = candidate
                    } else {
                        let _ = UnixSpawnNative.Close(candidate)
                    }
                }
            }
            File.WriteAllText(proceed, "")
            let result = await host
            Assert.False(result.TimedOut)
            Assert.Equal(143, result.ExitCode)
            using let deadline = CancellationTokenSource(TimeSpan.FromSeconds(12))
            while LinuxProbeMemberExists(root, rootIdentity[19]) || LinuxProbeMemberExists(descendant, identity[19]) {
                await Task.Delay(20, deadline.Token)
            }
            completed = true
        } finally {
            if pidfd >= 0 {
                if !completed { let _ = UnixSpawnNative.Syscall(424, nint(pidfd), 9, 0, 0) } // pidfd_send_signal
                let _ = UnixSpawnNative.Close(pidfd)
            }
            if !host.IsCompleted { let _ = await host }
        }
    }

    @Fact
    public async func DetachedFixtureExitsByItselfWhenItsLifetimeEnds() Task {
        // Process.Start keeps the fixture out of a runner-owned process group, so it can start its own session.
        let start = ProcessStartInfo(ExecutionTests.Dotnet())
        start.ArgumentList.Add(Path.Combine(AppContext.BaseDirectory, "ContainmentFixture.dll"))
        start.ArgumentList.Add(if OperatingSystem.IsWindows() { "child" } else { "detached-child" })
        start.Environment["GALAXY_CONTAINMENT_FIXTURE_LIFETIME_MS"] = "3000"
        start.RedirectStandardOutput = true
        using let fixture = Process.Start(start) ?? throw InvalidOperationException()
        try {
            using let deadline = CancellationTokenSource(limit)
            Assert.Equal(fixture.Id.ToString(), await fixture.StandardOutput.ReadLineAsync(deadline.Token))
            await fixture.WaitForExitAsync(deadline.Token)
            Assert.Equal(124, fixture.ExitCode)
        } finally {
            if !fixture.HasExited {
                fixture.Kill()
                await fixture.WaitForExitAsync()
            }
        }
    }

    private func LinuxProbeMemberExists(pid int32, startTime string) bool {
        let fields = LinuxStatFields(pid)
        return fields != nil && fields[19] == startTime
    }

    private func LinuxStatFields(pid int32) ([]string)? {
        let stat = LinuxProcfs.ReadText("/proc/$pid/stat")
        return if stat == nil { nil } else { stat.Substring(stat.LastIndexOf(')') + 2).Split(' ') }
    }

    // Give each handshake its own watchdog rather than stacking probe, startup and cleanup deadlines.
    @OsTheory(TestOs.Unix, "Uses a restrictive umask and Unix socket address length limits.")
    @InlineData("probe")
    @InlineData("supervisor")
    public async func FallbackSocketsWorkUnderRestrictiveUmaskAndAreUnlinkedWhileConnected(mode string) Task {
        using let temp = TestTempDirectory("containment-short-socket-umask")
        let helper = FixtureHelper(temp, "socket-lifetime")
        let preferred = temp.ChildPath(String('é', 60))
        let _ = Directory.CreateDirectory(preferred)
        let options = ChildProcessOptions(ExecutionTests.Dotnet())
        options.Arguments.Add(Path.Combine(AppContext.BaseDirectory, "ContainmentFixture.dll"))
        options.Arguments.Add("socket-umask")
        options.Arguments.Add(helper)
        options.Arguments.Add(mode)
        options.EnvironmentVariables["TMPDIR"] = preferred
        options.Timeout = TestWatchdog.Timeout
        let result = await ChildProcessRunner.RunAsync(options)
        Assert.False(result.TimedOut, "Socket fixture ($mode) timed out. Stderr:\n${result.StderrUtf8}")
        Assert.True(result.ExitCode == 0, "Socket fixture ($mode): exit ${result.ExitCode}. Stderr:\n${result.StderrUtf8}")
    }

    @OsFact(TestOs.Unix, "Uses Unix socket address length limits.")
    public async func LongUnixTempDirectoryDoesNotPreventEmbeddedProbeOrDriverLaunch() Task {
        using let temp = TestTempDirectory("embedded-helper-long-socket")
        let data = WrapperArgumentTests.PrivateDataDirectory(temp)
        let preferred = temp.ChildPath(String('é', 60))
        let _ = Directory.CreateDirectory(preferred)
        let previous = Environment.GetEnvironmentVariable("TMPDIR")
        let process = NewProcess()
        using let errors = StringWriter()
        var server = 0U
        try {
            Environment.SetEnvironmentVariable("TMPDIR", preferred)
            server = await Start(process, []string{"--data-dir=$data"}, errors, deadline: TimeSpan.FromSeconds(20))
            Assert.True(server != 0U, errors.ToString())
            using let timeout = CancellationTokenSource(TimeSpan.FromSeconds(20))
            let marker = temp.ChildPath("ran")
            let target = process.FindServer(server)!!.Execution.Bind(ExecutionPlacement.Host)
            let child = await target.SpawnAsync(ExecutionSpawn(FixtureArguments("mark-launch", marker), data,
                FixtureEnvironment()), timeout.Token)
            Assert.Equal(0, await child.WaitForExitAsync(timeout.Token))
            Assert.True(File.Exists(marker))
            Assert.Empty(Directory.GetFileSystemEntries(preferred))
        } finally {
            Environment.SetEnvironmentVariable("TMPDIR", previous)
            if server != 0U { Assert.True(await process.HostShutdownAsync(server).WaitAsync(limit)) }
        }
    }

    private async func AssertProbeWorksWithHostSetting(setting string) Task {
        using let temp = TestTempDirectory("embedded-helper-host-setting")
        let helper = FixtureHelper(temp, "version")
        // Isolate process-wide descriptor and signal changes from the test runner.
        let options = ChildProcessOptions(ExecutionTests.Dotnet())
        options.Arguments.Add(Path.Combine(AppContext.BaseDirectory, "ContainmentFixture.dll"))
        options.Arguments.Add("probe-host-setting")
        options.Arguments.Add(setting)
        options.Arguments.Add(helper)
        options.Timeout = TimeSpan.FromSeconds(30)
        let result = await ChildProcessRunner.RunAsync(options)
        Assert.False(result.TimedOut)
        Assert.True(result.ExitCode == 0, "Host setting $setting: exit ${result.ExitCode}; ${result.StderrUtf8}")
    }

    @Theory
    @InlineData("orphan")
    @InlineData("hang")
    public async func VersionProbeIsBoundedAndCleansUpDescendants(mode string) Task {
        using let temp = TestTempDirectory("embedded-helper-probe-tree")
        let data = WrapperArgumentTests.PrivateDataDirectory(temp)
        let helper = FixtureHelper(temp, mode)
        let process = NewProcess()
        using let errors = StringWriter()
        let args = []string{"--data-dir=$data", "--containment-helper=$helper"}
        let server = await Start(process, args, errors, deadline: TimeSpan.FromSeconds(20))
        try {
            if mode == "hang" {
                Assert.Equal(0U, server)
                Assert.Contains("cannot be used: not executable", errors.ToString())
            } else {
                Assert.True(server != 0U, errors.ToString())
            }
            let directory = Path.GetDirectoryName(helper)!!
            let root = int32.Parse(File.ReadAllText(Path.Combine(directory, "probe-root-pid")))
            let childFile = Path.Combine(directory, "probe-pid")
            if OperatingSystem.IsMacOS() {
                Assert.True(File.Exists(Path.Combine(directory, "probe-fork-denied")))
                Assert.False(File.Exists(childFile))
            }
            using let deadline = CancellationTokenSource(TestLiveness.Watchdog)
            while ProbeMemberIsLive(root) { await Task.Delay(20, deadline.Token) }
            if OperatingSystem.IsLinux() {
                Assert.False(Directory.Exists("/proc/$root"), "The owner must reap the probe root.")
            }
            if !OperatingSystem.IsMacOS() {
                let pid = int32.Parse(File.ReadAllText(childFile))
                while ProbeMemberIsLive(pid) { await Task.Delay(20, deadline.Token) }
                if OperatingSystem.IsLinux() {
                    Assert.False(Directory.Exists("/proc/$pid"), "The owner must reap its adopted child before replying.")
                }
            }
        } finally {
            if server != 0U { Assert.True(await process.HostShutdownAsync(server).WaitAsync(limit)) }
        }
    }

    private func ProbeMemberIsLive(pid int32) bool {
        try {
            using let process = Process.GetProcessById(pid)
            if process.HasExited { return false }
            if !OperatingSystem.IsLinux() { return true }
            let status = LinuxProcfs.ReadText("/proc/$pid/status")
            return status != nil && !status.Contains("State:\tZ", StringComparison.Ordinal)
        } catch (ArgumentException) {
            return false
        }
    }

    @OsFact(TestOs.Unix, "Uses Unix data-directory permission bits.")
    public async func UnixMode0755FailsBeforeLaterValidationAndDoesNotWrite() Task {
        using let temp = TestTempDirectory("embedded-permissions")
        let data = WrapperArgumentTests.PrivateDataDirectory(temp)
        if !OperatingSystem.IsWindows() { File.SetUnixFileMode(data, UnixFileMode(0x1ED)) }
        let before = TreeDigest(data)
        using let errors = StringWriter()
        Assert.Equal(0U, await Start(NewProcess(), []string{"--data-dir=$data", "--log-level=loud"}, errors,
            options: EmbeddedHostStart.FileLoggingOption))
        let reason = InterfaceStrings.Format("S01-037", []StringSlot{StringSlot("dir", data)})
        Assert.Equal("unsafe data directory '$data': it must be owned by the current user and not accessible to group or others", reason)
        Assert.Equal("Failed to configure standalone runtime: $reason" + Environment.NewLine, errors.ToString())
        Assert.Equal(before, TreeDigest(data))
    }

    @Fact
    public async func BadJsonAndUnknownOptionBitsReturnZeroWithoutStarting() Task {
        using let temp = TestTempDirectory("embedded-decode")
        let data = WrapperArgumentTests.PrivateDataDirectory(temp)
        let valid = Encode([]string{"--data-dir=$data"})
        let invalid = ReadOnlyMemory[uint8]([]uint8{34, 255, 34})
        let invalidString = ReadOnlyMemory[uint8]([]uint8{91, 34, 255, 34, 93})
        let rows = [](ReadOnlyMemory[uint8]?, ReadOnlyMemory[uint8]?, uint32){
            (Utf8("["), nil, 0U), (Utf8("{}"), nil, 0U), (Utf8("[null]"), nil, 0U),
            (Utf8("[\"\\ud800\"]"), nil, 0U), (invalidString, nil, 0U),
            (valid, Utf8("[]"), 0U), (valid, Utf8("{\"A\":null}"), 0U),
            (valid, Utf8("{\"\\ud800\":\"x\"}"), 0U), (valid, invalid, 0U),
            (valid, nil, 16U)
        }
        let process = NewProcess()
        for (argv, env, options) in rows {
            using let errors = StringWriter()
            Assert.Equal(0U, await StartBytes(process, argv, env, options, errors))
            Assert.Equal("", errors.ToString())
        }
        Assert.Empty(Directory.GetFileSystemEntries(data))
    }

    @Fact
    public async func LoggingFailureIsReportedAndEngineStillPublishesIdsAndPaths() Task {
        using let temp = TestTempDirectory("embedded-logging-failure")
        let data = WrapperArgumentTests.PrivateDataDirectory(temp)
        let away = temp.ChildPath("elsewhere")
        let variables = Dictionary[string, string]()
        for name in []string{"GALAXY_HOME", "XDG_DATA_HOME", "XDG_CONFIG_HOME", "XDG_CACHE_HOME",
            "LOCALAPPDATA", "HOME", "USERPROFILE"} { variables.Add(name, away) }
        let env = Utf8(JsonSerializer.Serialize(variables))
        let source = FailingLogEnvironment()
        let knobs = EnvironmentKnobRegistry(source, TimeProvider.System)
        let process = NewProcess()
        using let errors = StringWriter()
        let id = await Start(process, []string{"executable", "--unknown", "--data-dir=$data"}, errors,
            env: env, options: EmbeddedHostStart.FileLoggingOption, knobs: knobs)
        Assert.NotEqual(0U, id)
        let engine = process.FindServer(id)!!
        try {
            let text = InterfaceStrings.Format("S01-027", 2, []StringSlot{StringSlot("error", "injected logging failure")})
            Assert.Equal("Native runtime process file logging disabled: injected logging failure", text)
            Assert.Equal(text + Environment.NewLine, errors.ToString())
            Assert.Equal(DedicatedThreadNames.RuntimeHostStart, source.ThreadName)
            Assert.NotEqual(0U, engine.HostId)
            Assert.Same(engine, process.FindHost(engine.HostId))
            Assert.Equal(4, engine.RuntimeInstanceId.Version)
            Assert.Contains(engine.RuntimeInstanceId.ToString("D")[19].ToString(), "89ab", StringComparison.Ordinal)
            Assert.Equal(Path.Combine(data, "session-state"), engine.SessionStateRoot)
            Assert.Equal(Path.Combine(data, "cache"), engine.CacheDirectory)
            Assert.False(engine.Environment.Value.TryGet("GALAXY_HOME", out _))
            let config = await Connect(process, id)
            Assert.False(config.GetProperty("logging").GetProperty("fileLogging").GetBoolean())
            Assert.Empty(Directory.GetFileSystemEntries(data))
            Assert.False(Directory.Exists(away))
        } finally {
            await engine.DisposeAsync().AsTask().WaitAsync(limit)
        }
        Assert.Null(process.FindServer(id))
        Assert.Null(process.FindHost(engine.HostId))
    }

    @Theory
    @InlineData(false)
    @InlineData(true)
    public async func OverlappingStartsPublishTheFirstSuccessfulLoggingSettings(firstFails bool) Task {
        using let temp = TestTempDirectory("embedded-start-overlap")
        let data = WrapperArgumentTests.PrivateDataDirectory(temp)
        let firstPath = temp.ChildPath("first")
        let secondPath = temp.ChildPath("second")
        using let releaseFirst = ManualResetEventSlim()
        let firstEntered = TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously)
        var attempts = 0
        let process = ProcessScope(HostScopeFixture.CreateRegistry(RuntimeCore.CreateStandaloneHostProtocolEngine(),
            StartRegistrar(() -> {
                if Interlocked.Increment(ref attempts) == 1 {
                    firstEntered.SetResult()
                    if !releaseFirst.Wait(limit) { throw TimeoutException("first start gate") }
                    if firstFails { throw InvalidOperationException("injected engine failure") }
                }
            })))
        using let errors = WarningWriter()
        using let secondErrors = StringWriter()
        let first = Start(process, []string{"--data-dir=$data", "--log-level=debug", "--log-dir=$firstPath"}, errors,
            options: if firstFails { EmbeddedHostStart.FileLoggingOption } else { 0U })
        var firstId = 0U
        var secondId = 0U
        try {
            await firstEntered.Task.WaitAsync(limit)
            Assert.False(Directory.Exists(firstPath))
            secondId = await Start(process, []string{"--data-dir=$data", "--log-level=warn", "--log-dir=$secondPath"},
                secondErrors, options: EmbeddedHostStart.FileLoggingOption)
            Assert.NotEqual(0U, secondId)
            Assert.False(first.IsCompleted)
            process.Logging.SetCeiling(RuntimeLogLevel.Error)
            releaseFirst.Set()
            firstId = await first
            Assert.Equal(firstFails, firstId == 0U)
            let reported = (await Connect(process, secondId)).GetProperty("logging")
            Assert.Equal(secondPath, reported.GetProperty("directory").GetString())
            Assert.Equal("warn", reported.GetProperty("level").GetString())
            Assert.True(reported.GetProperty("fileLogging").GetBoolean())
            if !firstFails {
                let original = (await Connect(process, firstId)).GetProperty("logging")
                Assert.Equal(original.GetRawText(), reported.GetRawText())
                await process.FindServer(firstId)!!.DisposeAsync().AsTask().WaitAsync(limit)
            }
            Assert.False(Directory.Exists(firstPath))
            process.Logging.Write(RuntimeLogLevel.Warn, "embedded.test", "runtime ceiling respected")
            process.Logging.Write(RuntimeLogLevel.Error, "embedded.test", "winner sink still writes")
        } finally {
            releaseFirst.Set()
            if let engine = process.FindServer(firstId) { await engine.DisposeAsync().AsTask().WaitAsync(limit) }
            if let engine = process.FindServer(secondId) { await engine.DisposeAsync().AsTask().WaitAsync(limit) }
        }
        if firstFails {
            let output = errors.ToString()
            Assert.Contains("Failed to configure standalone runtime: injected engine failure", output, StringComparison.Ordinal)
            Assert.DoesNotContain("ignoring differences", output, StringComparison.Ordinal)
        } else {
            Assert.Equal("Warning: Using the process logging settings; ignoring differences in --log-level, --log-dir, fileLogging." +
                Environment.NewLine, await errors.Warning.WaitAsync(limit))
        }
        let log = Assert.Single(Directory.GetFiles(secondPath, "process-*.log"))
        let contents = File.ReadAllText(log)
        Assert.Contains("winner sink still writes", contents, StringComparison.Ordinal)
        Assert.DoesNotContain("runtime ceiling respected", contents, StringComparison.Ordinal)
    }

    @Fact
    public async func LaterStartQueuesItsWarningEvenWhenTheOriginalStderrSinkCloses() Task {
        using let temp = TestTempDirectory("embedded-settings-warning")
        let data = WrapperArgumentTests.PrivateDataDirectory(temp)
        using let continueStart = ManualResetEventSlim()
        let entered = TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously)
        var starts = 0
        let process = ProcessScope(HostScopeFixture.CreateRegistry(RuntimeCore.CreateStandaloneHostProtocolEngine(),
            StartRegistrar(() -> {
                if Interlocked.Increment(ref starts) == 2 {
                    entered.SetResult()
                    if !continueStart.Wait(limit) { throw TimeoutException("later start gate") }
                }
            })))
        using let originalErrors = StringWriter()
        using let laterErrors = WarningWriter()
        let first = await Start(process, []string{"--data-dir=$data"}, originalErrors)
        Assert.NotEqual(0U, first)
        let later = Start(process, []string{"--data-dir=$data", "--log-level=debug"}, laterErrors)
        try {
            await entered.Task.WaitAsync(limit)
            // Close the queue while the first host still owns its registration.
            await process.Logging.StopStderrAsync().WaitAsync(limit)
        } finally {
            continueStart.Set()
            let id = await later
            Assert.NotEqual(0U, id)
            await process.FindServer(id)!!.DisposeAsync().AsTask().WaitAsync(limit)
            await process.FindServer(first)!!.DisposeAsync().AsTask().WaitAsync(limit)
        }
        Assert.Equal("", originalErrors.ToString())
        Assert.Equal("Warning: Using the process logging settings; ignoring differences in --log-level." +
            Environment.NewLine, await laterErrors.Warning.WaitAsync(limit))
    }

    @Fact
    public async func BlockedSettingsWarningDoesNotStopLaterHostShutdown() Task {
        using let temp = TestTempDirectory("embedded-blocked-settings-warning")
        let data = WrapperArgumentTests.PrivateDataDirectory(temp)
        let process = NewProcess()
        using let release = ManualResetEventSlim()
        let entered = TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously)
        let lines = ConcurrentQueue[string]()
        using let writer = ActionWriter((line string) -> {
            if line.Contains("ignoring differences in --log-dir", StringComparison.Ordinal) {
                entered.SetResult()
                release.Wait()
            }
            lines.Enqueue(line)
        })
        let first = await Start(process, []string{"--data-dir=$data", "--log-level=info"}, writer)
        Assert.NotEqual(0U, first)
        var later = 0U
        var another = 0U
        try {
            let path = temp.ChildPath("other-logs")
            later = await Start(process, []string{"--data-dir=$data", "--log-level=info", "--log-dir=$path"}, writer)
            Assert.NotEqual(0U, later)
            await entered.Task.WaitAsync(limit)
            another = await Start(process, []string{"--data-dir=$data", "--log-level=debug"}, writer)
            Assert.NotEqual(0U, another)
            process.Logging.Write(RuntimeLogLevel.Info, "embedded.test", "ordinary stderr record")
            await process.FindServer(later)!!.DisposeAsync().AsTask().WaitAsync(limit)
            await process.FindServer(another)!!.DisposeAsync().AsTask().WaitAsync(limit)
            Assert.Empty(lines)
        } finally {
            release.Set()
            if let engine = process.FindServer(later) { await engine.DisposeAsync().AsTask().WaitAsync(limit) }
            if let engine = process.FindServer(another) { await engine.DisposeAsync().AsTask().WaitAsync(limit) }
            await process.FindServer(first)!!.DisposeAsync().AsTask().WaitAsync(limit)
        }
        let output = lines.ToArray()
        Assert.Equal(3, output.Length)
        Assert.Contains("ignoring differences in --log-dir.", output[0], StringComparison.Ordinal)
        Assert.Contains("ignoring differences in --log-level.", output[1], StringComparison.Ordinal)
        Assert.Contains("ordinary stderr record", output[2], StringComparison.Ordinal)
    }

    @Fact
    public async func LaterStderrOwnerShutdownStopsWaitingBehindItsBlockedWarning() Task {
        using let temp = TestTempDirectory("embedded-owned-stderr-blocked")
        let data = WrapperArgumentTests.PrivateDataDirectory(temp)
        let process = NewProcess()
        let release = TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously)
        let entered = TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously)
        let recorded = TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously)
        let lines = ConcurrentQueue[string]()
        using let writer = ActionWriter((line string) -> {
            if line.Contains("ignoring differences", StringComparison.Ordinal) {
                entered.SetResult()
                release.Task.Wait()
            }
            lines.Enqueue(line)
            if line.Contains("record behind the warning", StringComparison.Ordinal) { recorded.SetResult() }
        })
        let first = await Start(process, []string{"--data-dir=$data"}, writer)
        Assert.NotEqual(0U, first)
        await process.FindServer(first)!!.DisposeAsync().AsTask().WaitAsync(limit)
        var engine EngineScope? = nil
        let clock = DrainDeadlineClock(() -> engine?.OwnedStderr?.Closed == true)
        try {
            let later = await Start(process, []string{"--data-dir=$data", "--log-level=debug"}, writer, clock: clock)
            Assert.NotEqual(0U, later)
            engine = process.FindServer(later)
            Assert.NotNull(engine!!.OwnedStderr)
            await entered.Task.WaitAsync(limit)
            process.Logging.Write(RuntimeLogLevel.Info, "embedded.test", "record behind the warning")
            let shutdown = process.HostShutdownAsync(later)
            await clock.DrainArmed.WaitAsync(limit)
            Assert.False(shutdown.IsCompleted)
            clock.Advance(Limits.ServerShutdownTimeout)
            Assert.False(await shutdown.WaitAsync(limit))
            Assert.Null(process.FindServer(later))
            let closed = engine!!
            engine = nil
            let disposing = closed.DisposeAsync().AsTask()
            let _ = await Task.WhenAny(disposing).WaitAsync(limit)
            let _ = Assert.IsType[TimeoutException](disposing.Exception?.InnerException)
            Assert.True(process.Logging.TryRegisterStderr(TextWriter.Null))
            await process.Logging.StopStderrAsync().WaitAsync(limit)
        } finally {
            let _ = release.TrySetResult()
            if let started = engine { await started.DisposeAsync().AsTask().WaitAsync(limit) }
        }
        await recorded.Task.WaitAsync(limit)
        let output = lines.ToArray()
        Assert.Equal(2, output.Length)
        Assert.Contains("ignoring differences in --log-level.", output[0], StringComparison.Ordinal)
        Assert.Contains("record behind the warning", output[1], StringComparison.Ordinal)
    }

    @Fact
    public async func InvalidStartReturnsWhileAWarningBlocksTheSharedStderr() Task {
        using let temp = TestTempDirectory("embedded-diagnostic-blocked-stderr")
        let data = WrapperArgumentTests.PrivateDataDirectory(temp)
        let process = NewProcess()
        let release = TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously)
        let entered = TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously)
        let reported = TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously)
        let output = ConcurrentQueue[string]()
        using let writer = ActionWriter((text string) -> {
            if text.Contains("ignoring differences", StringComparison.Ordinal) {
                entered.SetResult()
                release.Task.Wait()
            }
            output.Enqueue(text)
            if text.Contains("--data-dir requires an absolute path", StringComparison.Ordinal) { reported.SetResult() }
        })
        let first = await Start(process, []string{"--data-dir=$data"}, writer)
        Assert.NotEqual(0U, first)
        var later = 0U
        try {
            later = await Start(process, []string{"--data-dir=$data", "--log-level=debug"}, writer)
            Assert.NotEqual(0U, later)
            await entered.Task.WaitAsync(limit)
            Assert.Equal(0U, await Start(process, []string{"--data-dir=relative"}, writer))
            Assert.False(reported.Task.IsCompleted)
        } finally {
            let _ = release.TrySetResult()
            if let engine = process.FindServer(later) { await engine.DisposeAsync().AsTask().WaitAsync(limit) }
            await process.FindServer(first)!!.DisposeAsync().AsTask().WaitAsync(limit)
        }
        await reported.Task.WaitAsync(limit)
        Assert.Equal("Warning: Using the process logging settings; ignoring differences in --log-level." + Environment.NewLine +
            "Failed to configure standalone runtime: --data-dir requires an absolute path" + Environment.NewLine,
            string.Concat(output))
    }

    @Fact
    public async func InterruptedCallerWaitsForPublicationAndRetainsPendingInterrupt() Task {
        using let temp = TestTempDirectory("embedded-interrupted-start")
        let data = WrapperArgumentTests.PrivateDataDirectory(temp)
        using let releaseWorker = ManualResetEventSlim()
        let starting = TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously)
        let callerReady = TaskCompletionSource[Thread](TaskCreationOptions.RunContinuationsAsynchronously)
        let process = ProcessScope(HostScopeFixture.CreateRegistry(RuntimeCore.CreateStandaloneHostProtocolEngine(),
            StartRegistrar(() -> {
                starting.SetResult()
                if !releaseWorker.Wait(limit) { throw TimeoutException("startup gate did not open") }
            })))
        using let errors = StringWriter()
        let call = TestLiveness.RunDedicated(() -> {
            callerReady.SetResult(Thread.CurrentThread)
            let id = EmbeddedHostStart.Start(process, Encode([]string{"--data-dir=$data"}), nil, 0U, errors,
                EnvironmentKnobRegistry.Process, TimeProvider.System)
            var interrupted = false
            try { Thread.Sleep(1) } catch (ThreadInterruptedException) { interrupted = true }
            return (id, interrupted)
        })
        try {
            await starting.Task.WaitAsync(limit)
            let caller = await callerReady.Task.WaitAsync(limit)
            caller.Interrupt()
            let held = Task.Delay(TimeSpan.FromMilliseconds(100))
            Assert.Same(held, await Task.WhenAny(call, held).WaitAsync(limit))
            Assert.Null(process.FindServer(1U))
        } finally {
            releaseWorker.Set()
        }
        let (id, interrupted) = await call.WaitAsync(limit)
        Assert.NotEqual(0U, id)
        let engine = process.FindServer(id)!!
        try {
            Assert.True(interrupted)
            Assert.Equal("", errors.ToString())
        } finally {
            await engine.DisposeAsync().AsTask().WaitAsync(limit)
        }
    }

    @Theory
    @InlineData(false)
    @InlineData(true)
    public async func ConnectReportsResolvedLoggingDirectoryAndNormalizedOfflineHosts(explicitDirectory bool) Task {
        using let temp = TestTempDirectory("embedded-connect")
        let data = WrapperArgumentTests.PrivateDataDirectory(temp)
        let path = if explicitDirectory { temp.ChildPath(Path.Combine("missing-parent", "custom-logs")) } else { Path.Combine(data, "logs") }
        let args = List[string]{
            "--data-dir=$data", "--offline", "--offline-allow-host", "GPU.lan:8080",
            "--offline-allow-host=BÜCHER.example:8081", "--offline-allow-host=[::1]:443", "--log-level=warning",
            "--proxy-mode=environment", "--config-source=${temp.Path}", "--config-source=$data"
        }
        args.Add(if explicitDirectory { "--log-dir=$path" } else { "--log-dir=" })
        let process = NewProcess()
        using let errors = StringWriter()
        let id = await Start(process, args.ToArray(), errors)
        Assert.NotEqual(0U, id)
        let engine = process.FindServer(id)!!
        try {
            Assert.False(Directory.Exists(path))
            let config = await Connect(process, id)
            Assert.Equal("environment", config.GetProperty("proxyMode").GetString())
            let sources = config.GetProperty("configSources")
            Assert.Equal(temp.Path, sources[0].GetString())
            Assert.Equal(data, sources[1].GetString())
            let offline = config.GetProperty("offline")
            Assert.True(offline.GetProperty("enabled").GetBoolean())
            Assert.Equal("[\"gpu.lan:8080\",\"xn--bcher-kva.example:8081\",\"[::1]:443\"]", offline.GetProperty("allowedHosts").GetRawText())
            let logging = config.GetProperty("logging")
            Assert.Equal(path, logging.GetProperty("directory").GetString())
            Assert.Equal("warn", logging.GetProperty("level").GetString())
            Assert.False(logging.GetProperty("fileLogging").GetBoolean())
            Assert.False(Directory.Exists(path))
        } finally {
            await engine.DisposeAsync().AsTask().WaitAsync(limit)
        }
        Assert.False(Directory.Exists(path))
        Assert.Equal("", errors.ToString())
    }

    @Fact
    public async func SnapshotDropsInvalidEntriesAndKeepsOverridesWithoutAliasingOtherNames() Task {
        using let temp = TestTempDirectory("embedded-environment")
        let data = WrapperArgumentTests.PrivateDataDirectory(temp)
        let key = "TERM_PROGRAM"
        let alias = key + "_ALIAS"
        let inherited = "GALAXY_NATIVE_HTTP_TIMEOUT_MS"
        let nul = "GALAXY_LLM_RESPONSE_MAX_BYTES"
        let process = NewProcess()
        using let errors = StringWriter()
        let overrideJson = Utf8("{\"$key\":\"override\",\"\":\"empty\",\"a=b\":\"equals\"," +
            "\"a\\u0000b\":\"key nul\",\"$nul\":\"value\\u0000nul\"}")
        let saved = []string?{Environment.GetEnvironmentVariable(key), Environment.GetEnvironmentVariable(inherited),
            Environment.GetEnvironmentVariable(nul)}
        Environment.SetEnvironmentVariable(key, "live")
        Environment.SetEnvironmentVariable(inherited, "before")
        Environment.SetEnvironmentVariable(nul, "shadowed")
        var engine EngineScope? = nil
        try {
            let id = await Start(process, []string{"--data-dir=$data"}, errors, env: overrideJson, knobs: EnvironmentKnobRegistry.Process)
            Assert.NotEqual(0U, id)
            engine = process.FindServer(id)!!
            let snapshot = engine.Environment.Value
            Assert.True(snapshot.TryGet(key, out let value))
            Assert.Equal("override", value)
            for name in []string{"", "a=b", "a\0b", nul, alias} { Assert.False(snapshot.TryGet(name, out _)) }
            Environment.SetEnvironmentVariable(inherited, "after")
            Assert.True(snapshot.TryGet(inherited, out let capturedInherited))
            Assert.Equal("before", capturedInherited)
            Assert.Equal("live", Environment.GetEnvironmentVariable(key))
            Environment.SetEnvironmentVariable(key, "changed")
            Assert.True(snapshot.TryGet(key, out let captured))
            Assert.Equal("override", captured)
        } finally {
            Environment.SetEnvironmentVariable(key, saved[0])
            Environment.SetEnvironmentVariable(inherited, saved[1])
            Environment.SetEnvironmentVariable(nul, saved[2])
            if engine != nil { await engine.DisposeAsync().AsTask().WaitAsync(limit) }
        }
    }

    @OsTheory(TestOs.Unix, "Uses the Unix process environment snapshot.")
    @InlineData(false)
    @InlineData(true)
    public async func UnixSnapshotDropsInheritedReplacementCharacterButKeepsJsonOverride(fromJson bool) Task {
        using let temp = TestTempDirectory("embedded-unix-environment")
        let data = WrapperArgumentTests.PrivateDataDirectory(temp)
        let key = "TERM_PROGRAM"
        let value = "a\uFFFDb"
        let process = NewProcess()
        using let errors = StringWriter()
        let saved = Environment.GetEnvironmentVariable(key)
        Environment.SetEnvironmentVariable(key, value)
        try {
            let env ReadOnlyMemory[uint8]? = if fromJson { Utf8("{\"$key\":\"$value\"}") } else { nil }
            let id = await Start(process, []string{"--data-dir=$data"}, errors, env: env, knobs: EnvironmentKnobRegistry.Process)
            Assert.NotEqual(0U, id)
            await using let engine = process.FindServer(id)!!
            Assert.Equal(fromJson, engine.Environment.Value.TryGet(key, out let captured))
            if fromJson { Assert.Equal(value, captured) }
        } finally {
            Environment.SetEnvironmentVariable(key, saved)
        }
    }

    @Fact
    public async func FileLoggerCreatesMissingDirectoryWithPrivateUnixPermissions() Task {
        using let temp = TestTempDirectory("embedded-existing-logs")
        let data = WrapperArgumentTests.PrivateDataDirectory(temp)
        let path = Path.Combine(data, "logs")
        let process = NewProcess()
        using let errors = StringWriter()
        let id = await Start(process, []string{"--data-dir=$data"}, errors, options: EmbeddedHostStart.FileLoggingOption)
        Assert.NotEqual(0U, id)
        let engine = process.FindServer(id)!!
        try {
            Assert.True(Directory.Exists(path))
            if !OperatingSystem.IsWindows() {
                Assert.Equal(UnixFileMode.UserRead | UnixFileMode.UserWrite | UnixFileMode.UserExecute, File.GetUnixFileMode(path))
            }
            process.Logging.Write(RuntimeLogLevel.Info, "embedded.test", "from embedded host")
        } finally {
            await engine.DisposeAsync().AsTask().WaitAsync(limit)
        }
        let log = Assert.Single(Directory.GetFiles(path, "process-*.log"))
        Assert.Contains("from embedded host", File.ReadAllText(log), StringComparison.Ordinal)
    }

    @Fact
    public async func MissingLogDirectoryParentDisablesFileLoggingWithoutCreatingAncestors() Task {
        using let temp = TestTempDirectory("embedded-missing-log-parent")
        let data = WrapperArgumentTests.PrivateDataDirectory(temp)
        let parent = temp.ChildPath("missing")
        let path = Path.Combine(parent, "logs")
        let process = NewProcess()
        using let errors = StringWriter()
        let id = await Start(process, []string{"--data-dir=$data", "--log-dir=$path"}, errors,
            options: EmbeddedHostStart.FileLoggingOption)
        Assert.NotEqual(0U, id)
        let engine = process.FindServer(id)!!
        try {
            let logging = (await Connect(process, id)).GetProperty("logging")
            Assert.Equal(path, logging.GetProperty("directory").GetString())
            Assert.False(logging.GetProperty("fileLogging").GetBoolean())
            Assert.StartsWith("Native runtime process file logging disabled: ", errors.ToString())
            Assert.False(Directory.Exists(parent))
        } finally {
            await engine.DisposeAsync().AsTask().WaitAsync(limit)
        }
        let retryPath = temp.ChildPath("retry")
        using let retryErrors = WarningWriter()
        let retry = await Start(process, []string{"--data-dir=$data", "--log-dir=$retryPath"}, retryErrors,
            options: EmbeddedHostStart.FileLoggingOption)
        Assert.NotEqual(0U, retry)
        try {
            let logging = (await Connect(process, retry)).GetProperty("logging")
            Assert.Equal(path, logging.GetProperty("directory").GetString())
            Assert.False(logging.GetProperty("fileLogging").GetBoolean())
            Assert.False(Directory.Exists(retryPath))
        } finally {
            await process.FindServer(retry)!!.DisposeAsync().AsTask().WaitAsync(limit)
        }
        Assert.Equal("Warning: Using the process logging settings; ignoring differences in --log-dir, fileLogging." +
            Environment.NewLine, await retryErrors.Warning.WaitAsync(limit))
    }

    @OsTheory(TestOs.Unix, "Uses unprivileged Unix symlinks and a named pipe.")
    @InlineData("directory-link")
    @InlineData("lock-link")
    @InlineData("lock-fifo")
    public async func UnsafeLogPathsDisableFileLoggingWithoutFollowingLinks(kind string) Task {
        using let temp = TestTempDirectory("embedded-unsafe-log-path")
        let data = WrapperArgumentTests.PrivateDataDirectory(temp)
        let path = temp.ChildPath("logs")
        let lockPath = Path.Combine(path, ".galaxy-log.lock")
        let sentinelDirectory = Directory.CreateDirectory(temp.ChildPath("untouched")).FullName
        let sentinel = Path.Combine(sentinelDirectory, "sentinel")
        File.WriteAllText(sentinel, "unchanged")
        let written = File.GetLastWriteTimeUtc(sentinel)
        if kind == "directory-link" {
            let _ = Directory.CreateSymbolicLink(path, sentinelDirectory)
            // Startup also checks the pathname; exercise the directory open directly.
            let _ = Assert.Throws[IOException](() -> {
                using let _ = ProcessLogDirectory(path)
            })
        } else {
            let _ = Directory.CreateDirectory(path)
            if kind == "lock-link" {
                let _ = File.CreateSymbolicLink(lockPath, sentinel)
            } else {
                let result = if OperatingSystem.IsMacOS() { MacMkFifo(lockPath, uint16(0x180)) }
                             else { LinuxMkFifo(lockPath, 0x180u) }
                Assert.True(result == 0, "mkfifo failed: ${Marshal.GetLastPInvokeError()}")
            }
        }

        let process = NewProcess()
        using let errors = StringWriter()
        let id = await Start(process, []string{"--data-dir=$data", "--log-dir=$path"}, errors,
            options: EmbeddedHostStart.FileLoggingOption)
        Assert.NotEqual(0U, id)
        try {
            Assert.StartsWith("Native runtime process file logging disabled: ", errors.ToString())
            let logging = (await Connect(process, id)).GetProperty("logging")
            Assert.False(logging.GetProperty("fileLogging").GetBoolean())
            Assert.Equal(sentinel, Assert.Single(Directory.GetFileSystemEntries(sentinelDirectory)))
            Assert.Equal("unchanged", File.ReadAllText(sentinel))
            Assert.Equal(written, File.GetLastWriteTimeUtc(sentinel))
            if kind == "directory-link" {
                Assert.Equal(sentinelDirectory, DirectoryInfo(path).LinkTarget)
            } else {
                Assert.Equal(lockPath, Assert.Single(Directory.GetFileSystemEntries(path)))
                if kind == "lock-link" { Assert.Equal(sentinel, FileInfo(lockPath).LinkTarget) }
                else { Assert.Equal(0x1000, UnixFilePermissions.Read(lockPath).Mode & 0xF000) }
            }
        } finally {
            await process.FindServer(id)!!.DisposeAsync().AsTask().WaitAsync(limit)
        }
    }

    @Fact
    public async func HostShutdownDrainsAndReleasesEmbeddedLoggingAfterFinalization() Task {
        using let temp = TestTempDirectory("embedded-shutdown-logging")
        let data = WrapperArgumentTests.PrivateDataDirectory(temp)
        let process = ProcessScope(HostScopeFixture.CreateRegistry(LoggingFinalizer()))
        using let stderr = StringWriter()
        let id = await Start(process, []string{"--data-dir=$data"}, stderr)
        Assert.NotEqual(0U, id)
        let engine = process.FindServer(id)!!
        try {
            Assert.True(await process.HostShutdownAsync(id).WaitAsync(limit))
            Assert.False(await process.HostShutdownAsync(id).WaitAsync(limit))
            Assert.Null(process.FindServer(id))
            Assert.Null(process.FindHost(engine.HostId))
            Assert.Contains("embedded finalizer log", stderr.ToString(), StringComparison.Ordinal)
            Assert.True(process.Logging.TryRegisterStderr(TextWriter.Null))
            await process.Logging.StopStderrAsync().WaitAsync(limit)
        } finally {
            await engine.DisposeAsync().AsTask().WaitAsync(limit)
        }
    }

    @Theory
    @InlineData(true)
    @InlineData(false)
    public async func DisposeDrainsTheLogFromAFailingFinalizer(startWithSyncDispose bool) Task {
        using let temp = TestTempDirectory("embedded-dispose-logging")
        let data = WrapperArgumentTests.PrivateDataDirectory(temp)
        let process = ProcessScope(HostScopeFixture.CreateRegistry(LoggingFinalizer(fail: true)))
        using let stderr = StringWriter()
        let id = await Start(process, []string{"--data-dir=$data"}, stderr)
        Assert.NotEqual(0U, id)
        let engine = process.FindServer(id)!!
        if startWithSyncDispose { engine.Dispose() }
        let error = await Assert.ThrowsAsync[InvalidOperationException](() -> engine.DisposeAsync().AsTask().WaitAsync(limit))
        Assert.Equal("embedded finalizer failure", error.Message)
        Assert.Contains("embedded finalizer log", stderr.ToString(), StringComparison.Ordinal)
    }

    @OsFact(TestOs.Windows, "Exercises Windows environment key canonicalization.")
    public async func WindowsSnapshotRejectsOverrideCollisionsAndCanonicalizesKnobOverrides() Task {
        using let temp = TestTempDirectory("embedded-windows-env")
        let data = WrapperArgumentTests.PrivateDataDirectory(temp)
        using let errors = StringWriter()
        Assert.Equal(0U, await Start(NewProcess(), []string{"--data-dir=$data"}, errors,
            env: Utf8("{\"PATH\":\"x\",\"Path\":\"y\"}")))
        Assert.Equal(0U, await Start(NewProcess(), []string{"--data-dir=$data"}, errors,
            env: Utf8("{\"é\":\"1\"}")))
        Assert.Equal("", errors.ToString())
        let process = NewProcess()
        let id = await Start(process, []string{"--data-dir=$data"}, errors,
            env: Utf8("{\"Https_Proxy\":\"http://proxy.invalid\",\"OpenAI_API_KEY\":\"discarded\"}"))
        Assert.NotEqual(0U, id)
        await using let engine = process.FindServer(id)!!
        Assert.True(engine.Environment.Value.TryGet("HTTPS_PROXY", out let proxy))
        Assert.Equal("http://proxy.invalid", proxy)
        Assert.False(engine.Environment.Value.TryGet("OPENAI_API_KEY", out _))
    }

    private async func Connect(process ProcessScope, server uint32) Task[JsonElement] {
        let received = TaskCompletionSource[string](TaskCreationOptions.RunContinuationsAsynchronously)
        let connection = process.ConnectionOpenTracked(server, frame -> { let _ = received.TrySetResult(Encoding.UTF8.GetString(frame.Span)) })
        Assert.NotEqual(0U, connection)
        try {
            let body = "{\"jsonrpc\":\"2.0\",\"id\":1,\"method\":\"connect\",\"params\":{}}"
            let request = Encoding.ASCII.GetBytes("Content-Length: ${body.Length}\r\n\r\n$body")
            Assert.True(await process.ConnectionWriteAsync(connection, request).WaitAsync(limit))
            let reply = await received.Task.WaitAsync(limit)
            return JsonElement.Parse(reply.Substring(reply.IndexOf("\r\n\r\n", StringComparison.Ordinal) + 4))
                .GetProperty("result").GetProperty("runtimeConfiguration")
        } finally {
            Assert.True(await process.ConnectionCloseAndWaitAsync(connection, 1000U).WaitAsync(limit))
        }
    }

    private func Start(process ProcessScope, args []string, errors TextWriter, env ReadOnlyMemory[uint8]? = nil,
                       options uint32 = 0U, knobs EnvironmentKnobRegistry? = nil, runtimeModulePath string? = nil,
                       deadline TimeSpan? = nil, clock TimeProvider? = nil) Task[uint32] ->
        StartBytes(process, Encode(args), env, options, errors, knobs, runtimeModulePath, deadline, clock)

    private func StartBytes(process ProcessScope, argv ReadOnlyMemory[uint8]?, env ReadOnlyMemory[uint8]?, options uint32,
                            errors TextWriter, knobs EnvironmentKnobRegistry? = nil, runtimeModulePath string? = nil,
                            deadline TimeSpan? = nil, clock TimeProvider? = nil) Task[uint32] {
        let registry = knobs ?? EnvironmentKnobRegistry(LogEnvironment(Dictionary[string, string?]()), TimeProvider.System)
        return TestLiveness.RunDedicated(() -> EmbeddedHostStart.Start(process, argv, env, options, errors,
            registry, clock ?? TimeProvider.System, runtimeModulePath: runtimeModulePath)).WaitAsync(deadline ?? limit)
    }

    private func ExeName(name string) string -> if OperatingSystem.IsWindows() { name + ".exe" } else { name }

    private func FixtureArguments(command string, argument string) []string ->
        []string{ExecutionTests.Dotnet(), Path.Combine(AppContext.BaseDirectory, "ContainmentFixture.dll"), command, argument}

    private func FixtureEnvironment() []KeyValuePair[string, string] ->
        if OperatingSystem.IsWindows() {
            []KeyValuePair[string, string]{KeyValuePair[string, string]("SystemRoot", Path.GetDirectoryName(Environment.SystemDirectory)!!)}
        } else { Array.Empty[KeyValuePair[string, string]]() }

    private func CopyRuntime(destination string) string {
        let _ = Directory.CreateDirectory(destination)
        let source = AppContext.BaseDirectory
        for file in Directory.EnumerateFiles(source) {
            File.Copy(file, Path.Combine(destination, Path.GetFileName(file)))
        }
        let helper = Path.Combine(destination, ContainmentHelper.FileName)
        if !OperatingSystem.IsWindows() { File.SetUnixFileMode(helper, File.GetUnixFileMode(Path.Combine(source, ContainmentHelper.FileName))) }
        return helper
    }

    private func FixtureHelper(temp TestTempDirectory, mode string) string {
        let directory = temp.ChildPath("helper")
        let _ = CopyRuntime(directory)
        File.WriteAllText(Path.Combine(directory, "probe-mode"), mode)
        let executable = ExeName("ContainmentFixture")
        let helper = Path.Combine(directory, executable)
        if !OperatingSystem.IsWindows() {
            File.SetUnixFileMode(helper, File.GetUnixFileMode(Path.Combine(AppContext.BaseDirectory, executable)))
        }
        return helper
    }

    private func NewProcess() ProcessScope -> ProcessScope(FeatureRegistrationCatalog.CreateRegistry())
    private func Encode(args []string) ReadOnlyMemory[uint8] -> Utf8(JsonSerializer.Serialize(args))
    private func Utf8(value string) ReadOnlyMemory[uint8] -> ReadOnlyMemory[uint8](Encoding.UTF8.GetBytes(value))

    shared {
        @DllImport("libc", EntryPoint: "mkfifo", CharSet: CharSet.Ansi, SetLastError: true)
        private func LinuxMkFifo(path string, mode uint32) int32;

        @DllImport("/usr/lib/libSystem.B.dylib", EntryPoint: "mkfifo", CharSet: CharSet.Ansi, SetLastError: true)
        private func MacMkFifo(path string, mode uint16) int32;

        @DllImport("libc", EntryPoint: "link", CharSet: CharSet.Ansi, SetLastError: true)
        private func LinuxHardLink(existing string, alias string) int32;

        @DllImport("/usr/lib/libSystem.B.dylib", EntryPoint: "link", CharSet: CharSet.Ansi, SetLastError: true)
        private func MacHardLink(existing string, alias string) int32;

        @DllImport("kernel32.dll", EntryPoint: "CreateHardLinkW", CharSet: CharSet.Unicode, ExactSpelling: true, SetLastError: true)
        private func WindowsHardLink(alias string, existing string, reserved nint) int32;

        @DllImport("kernel32.dll", EntryPoint: "SetHandleInformation", ExactSpelling: true, SetLastError: true)
        private func WindowsSetHandleInformation(handle nint, mask uint32, flags uint32) int32;

        @DllImport("kernel32.dll", EntryPoint: "GetCurrentProcess")
        private func WindowsCurrentProcess() nint;

        @DllImport("kernel32.dll", EntryPoint: "DuplicateHandle")
        private func WindowsDuplicateHandle(source nint, handle nint, destination nint, out copy nint,
                                           access uint32, inherit int32, options uint32) int32;

        @DllImport("kernelbase.dll", EntryPoint: "CompareObjectHandles")
        private func WindowsCompareObjectHandles(first nint, second nint) int32;

        @DllImport("ntdll.dll", EntryPoint: "NtQueryInformationProcess")
        private func WindowsQueryProcessInformation(process nint, informationClass int32, buffer nint, size int32, out required int32) int32;

        @DllImport("kernel32.dll", EntryPoint: "TerminateProcess")
        private func WindowsTerminateProcess(process SafeFileHandle, exitCode uint32) int32;
    }

    private func TreeDigest(root string) string {
        let entries = Directory.EnumerateFileSystemEntries(root, "*", SearchOption.AllDirectories)
            .Order(StringComparer.Ordinal).Select(path -> Path.GetRelativePath(root, path) + ":" +
                (if Directory.Exists(path) { "dir" } else { Convert.ToHexString(SHA256.HashData(File.ReadAllBytes(path))) }))
        return Convert.ToHexString(SHA256.HashData(Encoding.UTF8.GetBytes(string.Join("\n", entries))))
    }

    private class FailingLogEnvironment : IEnvironmentKnobSource {
        internal var ThreadName string? = nil

        public func Read(name string) string? {
            if name != "DEBUG" { return nil }
            ThreadName = Thread.CurrentThread.Name
            throw IOException("injected logging failure")
        }

        public func TakeConnectionToken() string? -> nil
    }

    private class WarningWriter : StringWriter {
        private let delivered TaskCompletionSource[string] =
            TaskCompletionSource[string](TaskCreationOptions.RunContinuationsAsynchronously)
        internal prop Warning Task[string] -> delivered.Task

        public override func Write(value string?) {
            base.Write(value)
            if value != nil && value.StartsWith("Warning: Using the process logging settings;", StringComparison.Ordinal) {
                let _ = delivered.TrySetResult(value)
            }
        }
    }

    // Signals once the shutdown-length timer that bounds an owned stderr drain is registered.
    private class DrainDeadlineClock(draining Func[bool]) : TimeProvider {
        private let inner ManualTimeProvider = ManualTimeProvider()
        private let armed TaskCompletionSource = TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously)
        internal prop DrainArmed Task -> armed.Task

        public override prop TimestampFrequency int64 -> inner.TimestampFrequency
        public override func GetUtcNow() DateTimeOffset -> inner.GetUtcNow()
        public override func GetTimestamp() int64 -> inner.GetTimestamp()
        internal func Advance(delta TimeSpan) -> inner.Advance(delta)

        public override func CreateTimer(callback TimerCallback, state object?, dueTime TimeSpan, period TimeSpan) ITimer {
            let timer = inner.CreateTimer(callback, state, dueTime, period)
            if dueTime == Limits.ServerShutdownTimeout && draining() { let _ = armed.TrySetResult() }
            return timer
        }
    }

    private class StartRegistrar(onRegister Action) : INativeHandlerRegistrar {
        public prop FeatureId string -> "launch-test"
        public func RegisterNativeHandlers(registry NativeHandlerRegistry) -> onRegister()
    }

    private class LoggingFinalizer(fail bool = false) : SessionHost, IHostProtocolEngine {
        public prop FeatureId string -> "launch-finalizer-test"
        public func CreateSessionHost() SessionHost -> this

        internal override func FinalizeServerShutdownAsync(engine EngineScope) Task {
            engine.Process.Logging.Write(RuntimeLogLevel.Info, "embedded.test", "embedded finalizer log")
            return if fail { Task.FromException(InvalidOperationException("embedded finalizer failure")) } else { Task.CompletedTask }
        }
    }
}
