package Galaxy.Base.Tests

import Galaxy.Base.Configuration
import Galaxy.Base.Time
import Galaxy.Runtime.Core
import Galaxy.Testing.Common
import System
import System.Collections.Concurrent
import System.Collections.Generic
import System.Diagnostics
import System.IO
import System.Linq
import System.Text.Json
import System.Threading.Tasks
import Xunit

public class EnvironmentKnobRegistryTests {
    private class TestEnvironment : IEnvironmentKnobSource {
        internal let Values Dictionary[string, string] = Dictionary[string, string](StringComparer.Ordinal)
        internal let Reads List[string] = List[string]()

        public func Read(name string) string? {
            Reads.Add(name)
            return if Values.TryGetValue(name, out let value) { value } else { nil }
        }

        public func TakeConnectionToken() string? {
            let value = Read("GALAXY_CONNECTION_TOKEN")
            let _ = Values.Remove("GALAXY_CONNECTION_TOKEN")
            return value
        }
    }

    @Fact
    public func CatalogPinsOperationalKnobsAndKeepsTheExistingTestHookSeparate() {
        let expected = [](string, EnvironmentKnobQualifier, string, string?){
            ("GALAXY_CONNECTION_TOKEN", EnvironmentKnobQualifier.LaunchSecret, "unset/empty = no gate", nil),
            ("GALAXY_RUNTIME_PROCESS_FILE_LOGGING", EnvironmentKnobQualifier.None, "unset", nil),
            ("GALAXY_PROCESS_LOG_FILE", EnvironmentKnobQualifier.None, "unset", nil),
            ("DEBUG", EnvironmentKnobQualifier.None, "off", nil),
            ("GALAXY_AGENT_DEBUG", EnvironmentKnobQualifier.None, "off", nil),
            ("https_proxy", EnvironmentKnobQualifier.StandardNetwork, "unset", "HTTPS_PROXY"),
            ("http_proxy", EnvironmentKnobQualifier.StandardNetwork, "unset", "HTTP_PROXY"),
            ("no_proxy", EnvironmentKnobQualifier.StandardNetwork, "unset", "NO_PROXY"),
            ("GALAXY_SYSTEM_PROXY", EnvironmentKnobQualifier.StandardNetwork, "on", nil),
            ("NODE_EXTRA_CA_CERTS", EnvironmentKnobQualifier.StandardNetwork, "unset", nil),
            ("SSL_CERT_FILE", EnvironmentKnobQualifier.StandardNetwork, "unset", nil),
            ("SSL_CERT_DIR", EnvironmentKnobQualifier.StandardNetwork, "unset", nil),
            ("CURL_CA_BUNDLE", EnvironmentKnobQualifier.StandardNetwork, "unset", nil),
            ("TMPDIR", EnvironmentKnobQualifier.None, "unset", nil),
            ("GALAXY_PROXY_KERBEROS_SPN", EnvironmentKnobQualifier.None, "unset", nil),
            ("GALAXY_NATIVE_HTTP_TIMEOUT_MS", EnvironmentKnobQualifier.None, "600000", nil),
            ("GALAXY_LLM_RESPONSE_MAX_BYTES", EnvironmentKnobQualifier.None, "134217728", nil),
            ("LLAMACPP_SERVER_PATH", EnvironmentKnobQualifier.None, "unset", nil),
            ("GALAXY_DISABLE_WEBSOCKET_RESPONSES", EnvironmentKnobQualifier.None, "false", nil),
            ("GALAXY_BACKGROUND_COMPACTION_THRESHOLD", EnvironmentKnobQualifier.None, "0.8", nil),
            ("GALAXY_BUFFER_EXHAUSTION_THRESHOLD", EnvironmentKnobQualifier.None, "0.95", nil),
            ("ANTHROPIC_ADAPTIVE_PROMPT_CACHE_TTL", EnvironmentKnobQualifier.None, "full", nil),
            ("GALAXY_WEBSOCKET_MAX_CONNECTION_AGE_SECS", EnvironmentKnobQualifier.None, "3300", nil),
            ("GALAXY_DISABLE_WEBSOCKET_HTTP_FALLBACK", EnvironmentKnobQualifier.None, "false", nil),
            ("GALAXY_DISABLE_RESPONSES_REPLAY_SANITATION", EnvironmentKnobQualifier.None, "false", nil),
            ("TERM_PROGRAM", EnvironmentKnobQualifier.None, "unset", nil),
            ("GALAXY_TEST_CLOCK", EnvironmentKnobQualifier.TestHook, "unset = system clock", nil),
            ("GALAXY_BASH_PATH", EnvironmentKnobQualifier.None, "unset", nil),
            ("USE_BUILTIN_RIPGREP", EnvironmentKnobQualifier.None, "true", nil),
            ("GALAXY_LARGE_OUTPUT_THRESHOLD_BYTES", EnvironmentKnobQualifier.None, "20480", nil),
            ("GALAXY_KEEP_TEMP_FILES", EnvironmentKnobQualifier.None, "off", nil),
            ("GALAXY_OTEL_SOURCE_NAME", EnvironmentKnobQualifier.None, "galaxy", nil),
            ("PATH", EnvironmentKnobQualifier.None, "unset", nil),
            ("HOME", EnvironmentKnobQualifier.None, "unset", nil),
            ("USERPROFILE", EnvironmentKnobQualifier.None, "unset", nil),
            ("SystemRoot", EnvironmentKnobQualifier.None, "unset", nil),
            ("GH_HOST", EnvironmentKnobQualifier.None, "unset", nil)
        }
        Assert.Equal(expected.Length, EnvironmentKnobRegistry.Entries.Length)
        for (name, qualifier, defaultDescription, fallback) in expected {
            let entry = EnvironmentKnobRegistry.GetDefinition(name)
            Assert.Equal(name, entry.Name)
            Assert.Equal(EnvironmentVariableClass.Knob, entry.Class)
            Assert.Equal(qualifier, entry.Qualifier)
            Assert.Equal(defaultDescription, entry.DefaultDescription)
            Assert.Equal(fallback, entry.FallbackName)
            if fallback != nil {
                Assert.Same(entry, EnvironmentKnobRegistry.GetDefinition(fallback))
            }
        }
    }

    @Fact
    public func UnregisteredNamesNeverReachTheEnvironmentSource() {
        let source = TestEnvironment()
        let registry = EnvironmentKnobRegistry(source, TimeProvider.System)
        for name in []string{
            "ALL_PROXY", "all_proxy", "GALAXY_HOME", "GALAXY_RUNTIME_PATH", "GALAXY_FEATURE_FLAGS",
            "GALAXY_ENABLED_FEATURE_FLAGS", "GALAXY_NO_UPDATE_CHECK", "ANTHROPIC_API_KEY", "OPENAI_API_KEY",
            "COPILOT_GITHUB_TOKEN", "NO_COLOR", "USE_TGREP_MANAGED", "GALAXY_AGENT", "GALAXY_AGENT_SESSION_ID",
            "GALAXY_ASKPASS_ENDPOINT", "HTTPS_proxy", "UNREGISTERED_PROBE"
        } {
            source.Values[name] = "present"
            Assert.False(EnvironmentKnobRegistry.IsRegistered(name))
            let error = Assert.Throws[InvalidOperationException](() -> registry.ReadExact(name))
            Assert.Contains(name, error.Message, StringComparison.Ordinal)
        }
        for entry in FeatureFlagCatalog.Entries {
            Assert.False(EnvironmentKnobRegistry.IsRegistered(entry.Name))
            for alias in entry.Aliases {
                Assert.False(EnvironmentKnobRegistry.IsRegistered(alias))
            }
        }
        Assert.Empty(source.Reads)
        Assert.Empty(registry.SnapshotReads().Reads)
    }

    @Theory
    @InlineData(nil, false, false)
    @InlineData("", false, false)
    @InlineData("1", true, true)
    @InlineData("true", false, true)
    @InlineData("TRUE", false, false)
    @InlineData(" 1 ", false, false)
    @InlineData("yes", false, false)
    public func FileLoggingAndDebugHaveDistinctExactTruthRules(value string?, logging bool, debug bool) {
        let source = TestEnvironment()
        if value != nil {
            source.Values["GALAXY_RUNTIME_PROCESS_FILE_LOGGING"] = value
            source.Values["DEBUG"] = value
            source.Values["GALAXY_AGENT_DEBUG"] = value
        }
        let registry = EnvironmentKnobRegistry(source, TimeProvider.System)
        Assert.Equal(logging, registry.ReadRuntimeProcessFileLogging())
        Assert.Equal(debug, registry.ReadDebug())
        Assert.Equal(debug, registry.ReadAgentDebug())
    }

    @Fact
    public func ProxyReadersPreferNonblankLowercaseAndNormalizeEitherSpelling() {
        let source = TestEnvironment()
        let registry = EnvironmentKnobRegistry(source, TimeProvider.System)
        source.Values["https_proxy"] = "primary.invalid:8080"
        source.Values["HTTPS_PROXY"] = "https://ignored.invalid:8443"
        source.Values["http_proxy"] = " "
        source.Values["HTTP_PROXY"] = "fallback.invalid:8081"

        Assert.Equal("http://primary.invalid:8080", registry.ReadHttpsProxy())
        Assert.Equal("http://fallback.invalid:8081", registry.ReadHttpProxy())
        Assert.Equal([]string{"https_proxy", "http_proxy", "HTTP_PROXY"}, source.Reads)

        source.Values["http_proxy"] = "https://lower.invalid:8443"
        let _ = source.Values.Remove("https_proxy")
        Assert.Equal("https://lower.invalid:8443", registry.ReadHttpProxy())
        Assert.Equal("https://ignored.invalid:8443", registry.ReadHttpsProxy())
    }

    @Fact
    public func ProxyReaderTrimsBeforeDetectingSchemeWithoutLookingUpTheFallback() {
        let source = TestEnvironment()
        source.Values["https_proxy"] = " https://proxy.example:8443 "
        source.Values["HTTPS_PROXY"] = "https://ignored.invalid"
        let registry = EnvironmentKnobRegistry(source, TimeProvider.System)

        Assert.Equal("https://proxy.example:8443", registry.ReadHttpsProxy())
        Assert.Equal([]string{"https_proxy"}, source.Reads)
    }

    @Fact
    public func ProxiesAndRawPathsAreUnsetByDefaultAndAllProxyIsIgnored() {
        let source = TestEnvironment()
        source.Values["ALL_PROXY"] = "http://ignored.invalid"
        let registry = EnvironmentKnobRegistry(source, TimeProvider.System)

        Assert.Null(registry.ReadHttpProxy())
        Assert.Null(registry.ReadHttpsProxy())
        Assert.Null(registry.ReadProcessLogFile())
        Assert.Null(registry.ReadTmpDir())
        Assert.DoesNotContain("ALL_PROXY", source.Reads)

        source.Values["GALAXY_PROCESS_LOG_FILE"] = "/log/process.log"
        source.Values["TMPDIR"] = "/sandbox/tmp"
        Assert.Equal("/log/process.log", registry.ReadProcessLogFile())
        Assert.Equal("/sandbox/tmp", registry.ReadTmpDir())
    }

    @Fact
    public func AuditSnapshotsRecordEachLookupWithOrderTimePresenceAndNoValues() {
        let source = TestEnvironment()
        let clock = ManualTimeProvider()
        let registry = EnvironmentKnobRegistry(source, clock)
        let start = clock.GetUtcNow()
        source.Values["GALAXY_CONNECTION_TOKEN"] = "token-value-not-for-audit"
        source.Values["HTTPS_PROXY"] = "proxy-user:proxy-password@proxy.invalid:8080"

        Assert.Equal("token-value-not-for-audit", registry.ReadConnectionToken())
        let first = registry.SnapshotReads()
        clock.Advance(TimeSpan.FromSeconds(1))
        Assert.Equal("http://proxy-user:proxy-password@proxy.invalid:8080", registry.ReadHttpsProxy())
        let audit = registry.SnapshotReads().Reads

        Assert.Single(first.Reads)
        Assert.False(first.Overflowed)
        Assert.Equal([]string{"GALAXY_CONNECTION_TOKEN", "https_proxy", "HTTPS_PROXY"}, audit.Select(read -> read.Name))
        Assert.Equal([]bool{true, false, true}, audit.Select(read -> read.Present))
        Assert.Equal([]int32{1, 2, 3}, audit.Select(read -> read.Sequence))
        Assert.Equal([]DateTimeOffset{start, clock.GetUtcNow(), clock.GetUtcNow()}, audit.Select(read -> read.TimestampUtc))
        Assert.Equal([]string{"ReadConnectionToken", "ReadHttpsProxy", "ReadHttpsProxy"}, audit.Select(read -> read.CallerTag))
        let options = JsonSerializerOptions()
        options.IncludeFields = true
        let serialized = JsonSerializer.Serialize(audit, options)
        Assert.Contains("GALAXY_CONNECTION_TOKEN", serialized, StringComparison.Ordinal)
        Assert.DoesNotContain("token-value-not-for-audit", serialized, StringComparison.Ordinal)
        Assert.DoesNotContain("proxy-user", serialized, StringComparison.Ordinal)
        Assert.DoesNotContain("proxy-password", serialized, StringComparison.Ordinal)
    }

    @Fact
    public func AuditCapacityKeepsTheStartupPrefixAndCountsEveryDroppedLookup() {
        let source = TestEnvironment()
        let registry = EnvironmentKnobRegistry(source, TimeProvider.System, 2)

        Assert.Null(registry.ReadTmpDir())
        Assert.False(registry.ReadDebug())
        let full = registry.SnapshotReads()
        Assert.False(full.Overflowed)
        Assert.Equal(0L, full.DroppedCount)

        Assert.Null(registry.ReadHttpsProxy())
        source.Values["TMPDIR"] = "/sandbox/tmp"
        Assert.Equal("/sandbox/tmp", registry.ReadTmpDir())

        let overflow = registry.SnapshotReads()
        Assert.True(overflow.Overflowed)
        Assert.Equal(3L, overflow.DroppedCount)
        Assert.Equal([]string{"TMPDIR", "DEBUG"}, overflow.Reads.Select(read -> read.Name))
        Assert.False(full.Overflowed)
    }

    @Fact
    public func TakingTokenOnceScrubsItBeforeOtherRegistryReadersCanSeeIt() {
        let source = TestEnvironment()
        let registry = EnvironmentKnobRegistry(source, TimeProvider.System)
        source.Values["GALAXY_CONNECTION_TOKEN"] = "consumable-token"
        let tokens = ConcurrentBag[string]()
        let _ = Parallel.For(0, 16, _ -> {
            if let token = registry.TakeConnectionToken() {
                tokens.Add(token)
            }
        })

        Assert.Equal("consumable-token", Assert.Single(tokens))
        Assert.False(source.Values.ContainsKey("GALAXY_CONNECTION_TOKEN"))
        Assert.Null(registry.ReadConnectionToken())
        let audit = registry.SnapshotReads().Reads
        Assert.Equal(17, audit.Length)
        Assert.True(audit[0].Present)
        Assert.Equal("TakeConnectionToken", audit[0].CallerTag)
        Assert.False(audit[16].Present)
        Assert.Single(audit.Where(read -> read.Present))
    }

    @Fact
    public func EmptyTokenMeansNoGateButIsStillRemovedWhenTaken() {
        let source = TestEnvironment()
        let registry = EnvironmentKnobRegistry(source, TimeProvider.System)
        Assert.Null(registry.ReadConnectionToken())
        source.Values["GALAXY_CONNECTION_TOKEN"] = ""
        Assert.Null(registry.TakeConnectionToken())
        Assert.False(source.Values.ContainsKey("GALAXY_CONNECTION_TOKEN"))
        Assert.True(registry.SnapshotReads().Reads[1].Present)
    }

    @OsFact(TestOs.Unix, "Native getenv and shell inheritance are Unix-specific.")
    public async func UnixJitTokenTakeScrubsNativeManagedAndGrandchildEnvironments() Task {
        for mode in []string{"jit-startup", "warm", "warm-managed-only"} {
            let options = ProbeOptions(mode)
            options.Environment["GALAXY_CONNECTION_TOKEN"] = "synthetic-connection-token"
            options.Environment["ANTHROPIC_API_KEY"] = "synthetic-inherited-marker"
            await RunProbeAsync(options, mode)
        }
    }

    @OsFact(TestOs.Unix, "Verifies a native child receives startup overrides without mutating its parent.")
    public async func UnixStartupSettingsReachTheSupervisorEnvironment() Task {
        using let temp = TestTempDirectory("startup-environment-probe")
        File.WriteAllText(temp.ChildPath("settings.json"),
            "{\"proxyUrl\":\"http://proxy.test:8080\",\"proxyKerberosServicePrincipal\":\"HTTP@proxy.test\"}")
        let options = ProbeOptions("startup-environment")
        options.ArgumentList.Add(temp.Path)
        options.Environment["https_proxy"] = " \t"
        options.Environment["GALAXY_STARTUP_UNRELATED"] = "inherited"
        await RunProbeAsync(options, "startup-environment")
    }

    private func ProbeOptions(mode string) ProcessStartInfo {
        let options = ProcessStartInfo(RepoPaths.ResolveDotnetPath())
        options.UseShellExecute = false
        options.RedirectStandardError = true
        options.ArgumentList.Add(Path.Combine(AppContext.BaseDirectory, "ConnectionTokenProbe.dll"))
        options.ArgumentList.Add(mode)
        options.Environment.Clear()
        return options
    }

    private async func RunProbeAsync(options ProcessStartInfo, mode string) Task {
        using let child = Process.Start(options)!!
        let stderr = child.StandardError.ReadToEndAsync()
        try {
            await child.WaitForExitAsync().WaitAsync(TimeSpan.FromSeconds(30))
            let error = await stderr
            Assert.True(child.ExitCode == 0, "$mode: $error")
        } finally {
            if !child.HasExited {
                child.Kill(true)
            }
        }
    }
}
