package Galaxy.Base.Tests.Protocol

import Galaxy.Base.Configuration
import Galaxy.Base.Concurrency
import Galaxy.Base.IO
import Galaxy.Base.Redaction
import Galaxy.Base.Strings
import Galaxy.Base.Time
import Galaxy.Runtime.Core
import Galaxy.Runtime.Core.Events
import Galaxy.Testing.Common
import System
import System.Collections.Generic
import System.Collections.Immutable
import System.IO
import System.Linq
import System.Runtime.InteropServices
import System.Security.AccessControl
import System.Security.Principal
import System.Text
import System.Text.Json
import System.Text.RegularExpressions
import System.Threading
import System.Threading.Channels
import System.Threading.Tasks
import Xunit

public class ShellEnvironmentTests {
    @Fact
    public func BakedEnvironmentRemovesSecretsKeepsGitHubTokensAndAppendsHardening() {
        let source = Pairs([](string, string){
            ("ANTHROPIC_API_KEY", "sk-ant-canary"), ("anthropic_api_key", "lower-canary"), ("GH_TOKEN", "gho-canary"),
            ("OTEL_EXPORTER_OTLP_ENDPOINT", "http://otel"), ("GALAXY_OTEL_FILE", "otel.json"),
            ("GALAXY_PROVIDER_TYPE", "openai"), ("GALAXY_PROVIDER_API_KEY", "provider-canary"),
            ("ELECTRON_RUN_AS_NODE", "1"), ("GALAXY_ASKPASS_ENDPOINT", "inherited"), ("MY_SECRET", "named-canary"),
            ("BASH_ENV", "/etc/bash-env"), ("NOT_UTF8", "bad\uFFFD"), ("GIT_CONFIG_COUNT", "1"),
            ("GIT_CONFIG_KEY_0", "user.name"), ("GIT_CONFIG_VALUE_0", "me"), ("PATH", "/usr/bin"), ("KEEP", "kept")})
        let result = ShellEnvironment.Build(source, Request(ShellKind.Bash, false, "/opt/rg", nil, "MY_SECRET"))
        let env = Index(result.Variables)
        for name in []string{"ANTHROPIC_API_KEY", "anthropic_api_key", "OTEL_EXPORTER_OTLP_ENDPOINT", "GALAXY_OTEL_FILE",
                             "GALAXY_PROVIDER_TYPE", "GALAXY_PROVIDER_API_KEY", "ELECTRON_RUN_AS_NODE",
                             "GALAXY_ASKPASS_ENDPOINT", "MY_SECRET", "BASH_ENV", "NOT_UTF8"} {
            Assert.False(env.ContainsKey(name), name)
        }
        Assert.Equal("gho-canary", env["GH_TOKEN"])
        Assert.Equal("kept", env["KEEP"])
        Assert.Equal("1", env["GALAXY_AGENT"])
        Assert.Equal("session-1", env["GALAXY_AGENT_SESSION_ID"])
        Assert.NotEqual("", env["TMPDIR"])
        Assert.Equal("/usr/bin:/opt/rg", env["PATH"])
        Assert.Equal("4", env["GIT_CONFIG_COUNT"])
        Assert.Equal("user.name", env["GIT_CONFIG_KEY_0"])
        Assert.Equal("me", env["GIT_CONFIG_VALUE_0"])
        Assert.Equal("safe.bareRepository", env["GIT_CONFIG_KEY_1"])
        Assert.Equal("explicit", env["GIT_CONFIG_VALUE_1"])
        Assert.Equal("credential.interactive", env["GIT_CONFIG_KEY_2"])
        Assert.Equal("never", env["GIT_CONFIG_VALUE_2"])
        Assert.Equal("core.fsmonitor", env["GIT_CONFIG_KEY_3"])
        Assert.Equal("", env["GIT_CONFIG_VALUE_3"])
        Assert.Equal("0", env["GIT_OPTIONAL_LOCKS"])
        Assert.Equal("0", env["GIT_TERMINAL_PROMPT"])
        Assert.Equal("Never", env["GCM_INTERACTIVE"])
        Assert.Equal("", env["GIT_ASKPASS"])
        Assert.Equal("", env["SSH_ASKPASS"])
        Assert.False(env.ContainsKey("POWERSHELL_UPDATECHECK"))
        Assert.Equal([]string{"gho-canary", "lower-canary", "named-canary", "provider-canary", "sk-ant-canary"},
            result.Secrets.Sort(StringComparer.Ordinal))
        Assert.Empty(result.Warnings)
    }

    @Fact
    public func ExplicitSecretWinsOverPassthroughWithoutRegisteringAllProviderValues() {
        let source = Pairs([](string, string){
            ("gh_token", "github-sensitive"), ("mot_é", "name-sensitive"),
            ("GALAXY_PROVIDER_HEADERS", "headers-sensitive"), ("GALAXY_PROVIDER_TYPE", "type-visible"),
            ("galaxy_prov\u0131der_name", "name-visible"),
            ("Wrong\uFFFDName", "wrong-name"), ("InvalidValue", "wrong\uFFFDvalue"), ("Keep_Spelling", "kept")})
        let request = Request(ShellKind.Bash, false, nil, nil, "GH_TOKEN") with {
            SecretNames = ImmutableArray.Create("GH_TOKEN", "MOT_É") }
        let result = ShellEnvironment.Build(source, request)
        let env = Index(result.Variables)
        Assert.Equal("kept", env["Keep_Spelling"])
        for name in []string{"gh_token", "mot_é", "GALAXY_PROVIDER_HEADERS", "GALAXY_PROVIDER_TYPE",
                             "galaxy_prov\u0131der_name",
                             "Wrong\uFFFDName", "InvalidValue"} {
            Assert.False(env.ContainsKey(name), name)
        }
        Assert.Equal([]string{"github-sensitive", "headers-sensitive", "name-sensitive"},
            result.Secrets.Sort(StringComparer.Ordinal))
    }

    @Theory
    @InlineData("", "/usr/bin", "/usr/bin:/opt/rg")
    @InlineData("", "/usr/bin:", "/usr/bin::/opt/rg")
    @InlineData("true", "/usr/bin", "/usr/bin:/opt/rg")
    @InlineData("false", "/usr/bin", "/usr/bin")
    @InlineData("FALSE", "/usr/bin", "/usr/bin")
    @InlineData("", "/opt/rg:/usr/bin", "/opt/rg:/usr/bin")
    @InlineData("", "", "/opt/rg")
    @InlineData("", "/usr/bin:/opt/rg/", "/usr/bin:/opt/rg/")
    @InlineData("", "/usr/bin:/OPT/rg", "/usr/bin:/OPT/rg:/opt/rg")
    public func BundledRipgrepIsAppendedUnlessDisabled(knob string, path string, expected string) {
        let source = if path.Length == 0 { Pairs([](string, string){}) } else { Pairs([](string, string){("PATH", path)}) }
        let result = ShellEnvironment.Build(source, Request(ShellKind.Bash, false, "/opt/rg",
            if knob.Length == 0 { nil } else { knob }, "UNUSED"))
        Assert.Equal(expected, Index(result.Variables)["PATH"])
    }

    @Theory
    @InlineData("C:\\Tools;\"c:\\RG\\\"", "C:\\Tools;\"c:\\RG\\\"")
    @InlineData("C:\\Tools", "C:\\Tools;C:\\rg")
    public func WindowsRipgrepDirectoryIsComparedAsWindowsDoes(path string, expected string) {
        let result = ShellEnvironment.Build(Pairs([](string, string){("PATH", path)}),
            Request(ShellKind.PowerShell, true, "C:\\rg", nil, "UNUSED"))
        Assert.Equal(expected, Index(result.Variables)["PATH"])
    }

    @Fact
    public func BundledRipgrepIsResolvedOnlyUnderTheSelectedLibraryDirectory() {
        let arch = switch RuntimeInformation.ProcessArchitecture {
            case Architecture.X64: "x64"
            case Architecture.Arm64: "arm64"
            default: ""
        }
        if arch == "" { return }
        let platform = if OperatingSystem.IsWindows() { "win32" } else if OperatingSystem.IsMacOS() { "darwin" }
            else if RuntimeInformation.RuntimeIdentifier.Contains("musl", StringComparison.OrdinalIgnoreCase) { "linuxmusl" }
            else { "linux" }
        using let bundle = TestTempDirectory("shell-bundle")
        let library = bundle.ChildPath("runtime-library")
        Assert.Null(ShellEnvironment.RuntimeRipgrepDirectory(library))
        let directory = Path.Combine(bundle.Path, "ripgrep", "bin", "$platform-$arch")
        let _ = Directory.CreateDirectory(directory)
        Assert.Equal(directory, ShellEnvironment.RuntimeRipgrepDirectory(library))
        Assert.Null(ShellEnvironment.RuntimeRipgrepDirectory("runtime-library"))
    }

    @Fact
    public async func ExplicitLaunchBundleWinsOverAnAvailableRuntimeBundle() Task {
        if BundledSearchBinaries.ArchitectureName == "" { return }
        using let data = TestTempDirectory("shell-bundle-data")
        let dataDirectory = WrapperArgumentTests.PrivateDataDirectory(data)
        using let runtime = TestTempDirectory("shell-module-bundle")
        using let selected = TestTempDirectory("shell-selected-bundle")
        let runtimeSearch = BundledSearchBinaries.DirectoryPath(runtime.Path, "ripgrep")!!
        let _ = Directory.CreateDirectory(runtimeSearch)
        let library = runtime.ChildPath("runtime-library")
        Assert.Equal(runtimeSearch, ShellEnvironment.RuntimeRipgrepDirectory(library))

        for (directory, name) in [](string, string){("ripgrep", "rg"), ("tgrep", "tgrep")} {
            let assets = BundledSearchBinaries.DirectoryPath(selected.Path, directory)!!
            let _ = Directory.CreateDirectory(assets)
            let path = Path.Combine(assets, if OperatingSystem.IsWindows() { "$name.exe" } else { name })
            File.WriteAllText(path, "")
            if !OperatingSystem.IsWindows() {
                File.SetUnixFileMode(path, UnixFileMode.UserRead | UnixFileMode.UserExecute)
            }
        }
        let (launch, diagnostic, _) = LaunchArguments.Parse([]string{"--data-dir=$dataDirectory", "--bundled-binary-root=${selected.Path}"})
        Assert.Null(diagnostic)
        let process = ProcessScope(HostScopeFixture.CreateRegistry(RuntimeCore.CreateStandaloneHostProtocolEngine()))
        await using let engine = process.OpenEngine(launch!!, runtimeModulePath: library)
        Assert.Equal(BundledSearchBinaries.DirectoryPath(selected.Path, "ripgrep"), engine.RipgrepDirectory)
    }

    @Theory
    @InlineData("/var/tmp/inherited", false, "/var/tmp/inherited")
    @InlineData("C:\\Temp\\inherited", true, "C:\\Temp\\inherited")
    @InlineData("\\\\server\\share\\tmp", true, "\\\\server\\share\\tmp")
    public func UsableInheritedTemporaryDirectoryIsKept(value string, windows bool, expected string) {
        let result = ShellEnvironment.Build(Pairs([](string, string){("TMPDIR", value)}),
            Request(if windows { ShellKind.PowerShell } else { ShellKind.Bash }, windows, nil, nil, "UNUSED"))
        Assert.Equal(expected, Index(result.Variables)["TMPDIR"])
    }

    @Fact
    public func BlockedTemporaryDirectoryIsNeverReintroduced() {
        let result = ShellEnvironment.Build(Pairs([](string, string){("TMPDIR", "/var/tmp/secret")}),
            Request(ShellKind.Bash, false, nil, nil, "tmpdir"))
        Assert.False(Index(result.Variables).ContainsKey("TMPDIR"))
        Assert.Contains("/var/tmp/secret", result.Secrets)
        let absent = ShellEnvironment.Build(Pairs([](string, string){}), Request(ShellKind.Bash, false, nil, nil, "TMPDIR"))
        Assert.False(Index(absent.Variables).ContainsKey("TMPDIR"))
    }

    @Fact
    public func RelativeTemporaryDirectoryFallsBackToTheRuntimeDirectory() {
        let result = ShellEnvironment.Build(Pairs([](string, string){("TMPDIR", "relative/path")}),
            Request(ShellKind.Bash, false, nil, nil, "UNUSED"))
        Assert.Equal(Path.TrimEndingDirectorySeparator(Path.GetTempPath()), Index(result.Variables)["TMPDIR"])
    }

    @Theory
    @InlineData("seven", 0)
    @InlineData("-1", 0)
    @InlineData("2000000", 0)
    @InlineData("2", 2)
    @InlineData("1000000", 1000000)
    @InlineData("1000001", 0)
    @InlineData("", 0)
    @InlineData("+2", 0)
    @InlineData(" 2", 0)
    @InlineData("\u0662", 0)
    @InlineData("99999999999", 0)
    public func GitHardeningStartsAfterAValidExistingCount(count string, first int32) {
        let result = ShellEnvironment.Build(Pairs([](string, string){("GIT_CONFIG_COUNT", count)}),
            Request(ShellKind.Bash, false, nil, nil, "UNUSED"))
        let env = Index(result.Variables)
        Assert.Equal("safe.bareRepository", env["GIT_CONFIG_KEY_$first"])
        Assert.Equal("${first + 3}", env["GIT_CONFIG_COUNT"])
    }

    @Fact
    public func WindowsNamesFoldByAsciiRulesAndSecretNamesMatchUnicodeUpperCase() {
        let source = Pairs([](string, string){
            ("openai_api_key", "openai-canary"), ("mot_é", "unicode-canary"), ("Path", "C:\\bogus"),
            ("PATH", "C:\\real"), ("Keep_Me", "kept"), ("BASH_ENV", "C:\\bash-env")})
        let result = ShellEnvironment.Build(source, Request(ShellKind.PowerShell, true, nil, nil, "MOT_É"))
        let env = Index(result.Variables)
        Assert.DoesNotContain(result.Variables, entry -> string.Equals(entry.Key, "OPENAI_API_KEY", StringComparison.OrdinalIgnoreCase))
        Assert.DoesNotContain(result.Variables, entry -> entry.Key.ToUpperInvariant() == "MOT_É")
        Assert.Equal("C:\\real", env["PATH"])
        Assert.False(env.ContainsKey("Path"))
        Assert.Equal("kept", env["KEEP_ME"])
        Assert.Equal("C:\\bash-env", env["BASH_ENV"])
        Assert.Equal("Off", env["POWERSHELL_UPDATECHECK"])
        Assert.Contains("PATH", Assert.Single(result.Warnings), StringComparison.Ordinal)
        Assert.Equal([]string{"openai-canary", "unicode-canary"}, result.Secrets.Sort(StringComparer.Ordinal))
    }

    @OsFact(TestOs.Unix, "Uses the native Bash resolver.")
    public async func KnobOverridesNeverReachShellsAndEachNewShellReadsTheLiveSource() Task {
        using let watchdog = CancellationTokenSource(TestWatchdog.Timeout)
        let token = watchdog.Token
        let overrideName = "GALAXY_SHELL_OVERRIDE_${Guid.NewGuid():N}"
        let knobs = EnvironmentKnobRegistry(LogEnvironment(Dictionary[string, string?]{
            [overrideName] = "override", ["USE_BUILTIN_RIPGREP"] = "false"}), TimeProvider.System)
        let live = List[KeyValuePair[string, string]]{KeyValuePair[string, string]("PATH", "/usr/bin")}
        var reads = 0
        let source Func[IReadOnlyList[KeyValuePair[string, string]]] = () -> {
            reads += 1
            return List[KeyValuePair[string, string]](live)
        }
        let recording = RecordingExecutionTarget(spawn: (_ ExecutionSpawn) -> ShellTestProcess(0))
        using let ripgrep = TestTempDirectory("shell-ripgrep-knob")
        let manager = ShellManager(_ -> ShellManagerTests.Recorded(recording), ShellResolver(), knobs, TimeProvider.System,
            ShellKind.Bash, ShellSessionContext("session-9", Source: source, RipgrepDirectory: ripgrep.Path, Windows: false))
        let cwd = AppContext.BaseDirectory
        try {
            let first = await manager.StartAsync("true", cwd, ShellManagerTests.Empty(), token)
            await first.Done.Task.WaitAsync(token)
            live.Add(KeyValuePair[string, string]("LATER", "set-after-start"))
            live.Add(KeyValuePair[string, string]("OPENAI_API_KEY", "late-secret"))
            // A subagent shares the root session's manager and its session ID.
            let second = await manager.StartAsync("true", cwd, ShellManagerTests.Empty(), token, agentId: "subagent-1")
            await second.Done.Task.WaitAsync(token)
            let again = await manager.StartAsync("true", cwd, ShellManagerTests.Empty(), token, id: first.ShellId)
            await again.Done.Task.WaitAsync(token)
            Assert.Equal(2, reads)
            let early = Index(recording.Requests[0].Environment)
            let late = Index(recording.Requests[1].Environment)
            Assert.False(early.ContainsKey(overrideName))
            Assert.False(late.ContainsKey(overrideName))
            Assert.Equal("/usr/bin", early["PATH"])
            Assert.Equal("session-9", early["GALAXY_AGENT_SESSION_ID"])
            Assert.False(early.ContainsKey("LATER"))
            Assert.Equal("set-after-start", late["LATER"])
            Assert.Equal("session-9", late["GALAXY_AGENT_SESSION_ID"])
            Assert.False(late.ContainsKey("OPENAI_API_KEY"))
            Assert.Equal(recording.Requests[0].Environment, recording.Requests[2].Environment)
        } finally {
            // A fresh bound, so an expired launch watchdog cannot mask where the test timed out.
            using let closing = CancellationTokenSource(TestWatchdog.Timeout)
            await manager.CloseAsync().WaitAsync(closing.Token)
        }
    }

    @Fact
    public func CaptureDecodesSplitUtf8StripsEscapesAndCommitsLongLines() {
        let chunks = List[ShellOutputChunk]()
        let capture = ShellOutputCapture("1", 1, nil, (chunk ShellOutputChunk) -> chunks.Add(chunk), nil)
        let first = Encoding.UTF8.GetBytes("caf\u00E9 \u001B[1;31mred\u001B[0m \u001B]0;title\u0007done\r\n")
        // Split inside the two-byte é.
        capture.Write(ShellStream.Stdout, first.AsSpan(0, 4).ToArray(), 4)
        capture.Write(ShellStream.Stdout, first.AsSpan(4).ToArray(), first.Length - 4)
        let long = Encoding.UTF8.GetBytes("".PadLeft(70000, 'x') + "y\n")
        capture.Write(ShellStream.Stderr, long, long.Length)
        let tail = Encoding.UTF8.GetBytes("tail")
        capture.Write(ShellStream.Stdout, tail, tail.Length)
        capture.Close()
        capture.Write(ShellStream.Stdout, tail, tail.Length)
        Assert.Equal(4, chunks.Count)
        Assert.Equal("café red done\n", chunks[0].Text)
        Assert.Equal("".PadLeft(ShellOutputCapture.MaxLine, 'x'), chunks[1].Text)
        Assert.Equal(ShellStream.Stderr, chunks[1].Stream)
        Assert.Equal("".PadLeft(70000 - ShellOutputCapture.MaxLine, 'x') + "y\n", chunks[2].Text)
        Assert.Equal("tail", chunks[3].Text)
        for i in 0 ... chunks.Count { Assert.Equal(int64(i), chunks[i].Sequence) }
        Assert.Equal(ShellOutputCapture.TailLength, capture.Tail.Length)
        Assert.EndsWith("xy\ntail", capture.Tail, StringComparison.Ordinal)
        Assert.Equal([]string{"café red done", "".PadLeft(4096, 'x'), "tail"}, capture.Recent)
        let data = chunks[2].ToEvent("call-1").BuildData()
        Assert.Equal("stderr", data.Stream)
        Assert.Equal(int64(2), data.Sequence)
    }

    @Fact
    public func NullLoggingAndSecretNamesMeanOmitted() {
        let nulls = ShellOptions.Read(JsonElement.Parse("{\"logInteractiveShells\":null,\"secretEnvVarNames\":null}"),
            ShellKind.Bash)
        Assert.Equal(ShellOptions.Read(JsonElement.Parse("{}"), ShellKind.Bash), nulls)
        let earlier = ShellOptions(SecretNames: ImmutableArray.Create("MY_SECRET"), LogShells: true)
        let kept = earlier.Overlay(nulls)
        Assert.Equal(true, kept.LogShells)
        Assert.Equal([]string{"MY_SECRET"}, Enumerable.ToArray(kept.SecretNames ?? ImmutableArray[string].Empty))
    }

    @Fact
    public func ForcedCommitsCountUtf8BytesAndNeverSplitAScalar() {
        let chunks = List[ShellOutputChunk]()
        let capture = ShellOutputCapture("1", 1, nil, (chunk ShellOutputChunk) -> chunks.Add(chunk), nil)
        // 40,000 two-byte characters, then one ASCII byte and 20,000 four-byte scalars.
        let wide = Encoding.UTF8.GetBytes("".PadLeft(40000, '\u00E9') + "\n")
        capture.Write(ShellStream.Stdout, wide, wide.Length)
        let emoji = StringBuilder("x")
        while emoji.Length < 40001 { let _ = emoji.Append("\uD83D\uDE00") }
        let astral = Encoding.UTF8.GetBytes(emoji.ToString() + "\n")
        // Split inside a four-byte sequence.
        capture.Write(ShellStream.Stdout, astral.AsSpan(0, 65535).ToArray(), 65535)
        capture.Write(ShellStream.Stdout, astral.AsSpan(65535).ToArray(), astral.Length - 65535)
        capture.Close()
        Assert.Equal(4, chunks.Count)
        Assert.Equal("".PadLeft(32768, '\u00E9'), chunks[0].Text)
        Assert.Equal("".PadLeft(40000 - 32768, '\u00E9') + "\n", chunks[1].Text)
        // 1 + 16,383 × 4 = 65,533 bytes; the next scalar would pass 65,536.
        Assert.Equal(65533, Encoding.UTF8.GetByteCount(chunks[2].Text))
        Assert.StartsWith("x\uD83D\uDE00", chunks[2].Text, StringComparison.Ordinal)
        Assert.EndsWith("\uD83D\uDE00", chunks[2].Text, StringComparison.Ordinal)
        Assert.Equal((20000 - 16383) * 2 + 1, chunks[3].Text.Length)
        Assert.EndsWith("\uD83D\uDE00\n", chunks[3].Text, StringComparison.Ordinal)
        for chunk in chunks { Assert.True(Encoding.UTF8.GetByteCount(chunk.Text) <= ShellOutputCapture.MaxLine) }
    }

    @Fact
    public func CarriageReturnLineFeedSplitAcrossReadsCountsOnce() {
        let chunks = List[ShellOutputChunk]()
        let capture = ShellOutputCapture("1", 1, nil, (chunk ShellOutputChunk) -> chunks.Add(chunk), nil)
        for part in []string{"one\r", "\ntwo\r", "three\r", "", "\n", "\nfour"} {
            let bytes = Encoding.UTF8.GetBytes(part)
            capture.Write(ShellStream.Stdout, bytes, bytes.Length)
        }
        capture.Close()
        Assert.Equal([]string{"one\n", "two\n", "three\n", "\n", "four"}, Texts(chunks))
    }

    @OsFact(TestOs.Unix, "Uses the native Bash executable.")
    public async func CarriageReturnsStreamLinesInSequenceAndRegisteredSecretsAreRedacted() Task {
        using let watchdog = CancellationTokenSource(TestWatchdog.Timeout)
        using let state = TestTempDirectory("shell-state")
        let token = watchdog.Token
        let canary = "canary-${Guid.NewGuid():N}"
        let filter = RedactionFilter(TimeProvider.System)
        using let lease = filter.Register(canary)
        let manager = ShellManager(_ -> ShellManagerTests.Local(), ShellResolver(), EnvironmentKnobRegistry.Process,
            TimeProvider.System, ShellKind.Bash, ShellSessionContext("session-out", filter, state.Path))
        manager.Configure(ShellOptions.Read(JsonElement.Parse("{\"logInteractiveShells\":true}"), ShellKind.Bash))
        let chunks = List[ShellOutputChunk]()
        let command = "printf 'a\\rb\\rc\\n'; printf '\\033[31mred\\033[0m\\r\\n'; echo \"err $canary\" >&2; " +
            "echo \"out $canary\""
        try {
            let execution = await manager.StartAsync(command, state.Path, ShellManagerTests.Empty(), token,
                output: (chunk ShellOutputChunk) -> chunks.Add(chunk))
            await execution.Done.Task.WaitAsync(token)
            Assert.Equal(0, execution.State.ExitCode)
            for i in 0 ... chunks.Count { Assert.Equal(int64(i), chunks[i].Sequence) }
            Assert.Contains(chunks, chunk -> chunk.Stream == ShellStream.Stderr)
            let stdout = List[string]()
            for chunk in chunks {
                Assert.DoesNotContain(canary, chunk.Text, StringComparison.Ordinal)
                if chunk.Stream == ShellStream.Stdout { stdout.Add(chunk.Text) }
            }
            Assert.Equal([]string{"a\n", "b\n", "c\n", "red\n"}, stdout.GetRange(0, 4))
            Assert.StartsWith("out ", stdout[4], StringComparison.Ordinal)
            Assert.DoesNotContain(canary, execution.Output.Output, StringComparison.Ordinal)
            let log = File.ReadAllText(Assert.Single(Directory.GetFiles(Path.Combine(state.Path, "shell-logs"))))
            Assert.Contains("red\n", log, StringComparison.Ordinal)
            Assert.Contains("out ", log, StringComparison.Ordinal)
            Assert.DoesNotContain(canary, log, StringComparison.Ordinal)
        } finally {
            // A fresh bound, so an expired launch watchdog cannot mask where the test timed out.
            using let closing = CancellationTokenSource(TestWatchdog.Timeout)
            await manager.CloseAsync().WaitAsync(closing.Token)
        }
    }

    @Fact
    public func SecretSpanningAForcedLineCommitIsRedacted() {
        let secret = "boundary-${Guid.NewGuid():N}"
        let filter = RedactionFilter(TimeProvider.System)
        using let lease = filter.Register(secret)
        let chunks = List[ShellOutputChunk]()
        using let log = StringWriter()
        let capture = ShellOutputCapture("1", 1, filter, (chunk ShellOutputChunk) -> chunks.Add(chunk), nil)
        capture.AttachLog(log)
        // The secret starts five characters before the forced commit and ends after it.
        let bytes = Encoding.UTF8.GetBytes("".PadLeft(ShellOutputCapture.MaxLine - 5, 'x') + secret + " end\n" +
            "".PadLeft(ShellOutputCapture.MaxLine - 3, 'y') + secret)
        capture.Write(ShellStream.Stdout, bytes, bytes.Length)
        capture.Close()
        let joined = StringBuilder()
        for i in 0 ... chunks.Count {
            Assert.Equal(int64(i), chunks[i].Sequence)
            Assert.DoesNotContain(secret, chunks[i].Text, StringComparison.Ordinal)
            let _ = joined.Append(chunks[i].Text)
        }

        let expected = "".PadLeft(ShellOutputCapture.MaxLine - 5, 'x') + RedactionFilter.Marker + " end\n" +
            "".PadLeft(ShellOutputCapture.MaxLine - 3, 'y') + RedactionFilter.Marker
        Assert.Equal(expected, joined.ToString())
        Assert.Equal(expected, capture.Output)
        Assert.DoesNotContain(secret, log.ToString(), StringComparison.Ordinal)
    }

    @Theory
    @InlineData(false)
    @InlineData(true)
    public func UnregisteredTokenIsNotReleasedAcrossAForcedCommit(truncate bool) {
        let chunks = List[ShellOutputChunk]()
        using let log = StringWriter()
        let capture = ShellOutputCapture("1", 1, RedactionFilter(TimeProvider.System),
            (chunk ShellOutputChunk) -> chunks.Add(chunk), nil)
        capture.AttachLog(log)
        // Put a four-byte scalar across the redactor's first lookahead cut.
        let text = "".PadLeft(7999, 'x') + "\uD83D\uDE00" + "".PadLeft(ShellOutputCapture.MaxLine - 8006, 'x')
        let head = Encoding.UTF8.GetBytes(text + "ghp")
        capture.Write(ShellStream.Stdout, head, head.Length)
        if !truncate {
            let tail = Encoding.UTF8.GetBytes("_" + "".PadLeft(36, 'X') + " end\r\n")
            capture.Write(ShellStream.Stdout, tail, tail.Length)
        }
        capture.Close(truncated: truncate)
        let output = capture.Output
        if truncate {
            Assert.StartsWith("xxxxxxxx", output, StringComparison.Ordinal)
            Assert.DoesNotContain("ghp", output, StringComparison.Ordinal)
        } else {
            Assert.Equal(text + RedactionFilter.Marker + " end\n", output)
        }
        let strictUtf8 = UTF8Encoding(false, true)
        for chunk in chunks { Assert.True(strictUtf8.GetByteCount(chunk.Text) <= ShellOutputCapture.MaxLine) }
        let live = string.Concat(Texts(chunks))
        if truncate { Assert.StartsWith(output, live, StringComparison.Ordinal) }
        else { Assert.Equal(output, live) }
        Assert.Equal(output, log.ToString())
    }

    @Theory
    @InlineData(true, false)
    @InlineData(false, false)
    @InlineData(true, true)
    public func MatchesFormedOnlyByMergingStreamsAreRedactedBeforeBufferingAndLogging(registered bool, truncate bool) {
        let prefix = if registered { "synthetic-merge-" } else { "ghp" }
        let suffix = if registered { "secret-canary" } else { "_" + "".PadLeft(36, 'X') }
        let filter = RedactionFilter(TimeProvider.System)
        using let lease = if registered { filter.Register(prefix + suffix) } else { nil }
        let live = List[ShellOutputChunk]()
        using let log = StringWriter()
        let capture = ShellOutputCapture("1", 1, filter, (chunk ShellOutputChunk) -> live.Add(chunk), log)
        let head = Encoding.UTF8.GetBytes(prefix)
        capture.Write(ShellStream.Stdout, head, head.Length)
        capture.Complete(ShellStream.Stdout)
        Assert.Equal(prefix, Assert.Single(live).Text)
        Assert.Empty(capture.Output)
        Assert.Empty(log.ToString())
        if !truncate {
            let tail = Encoding.UTF8.GetBytes(suffix + "\n")
            capture.Write(ShellStream.Stderr, tail, tail.Length)
            Assert.Equal([]string{prefix, suffix + "\n"}, Texts(live))
        }
        capture.Close(truncated: truncate)
        let expected = if truncate { "" } else { RedactionFilter.Marker + "\n" }
        Assert.Equal(expected, capture.Output)
        Assert.Equal(expected, capture.Tail)
        Assert.Equal(expected, log.ToString())
    }

    @OsFact(TestOs.Unix, "Uses the native Bash executable.")
    public async func ShellOutputEventsAreSequencedAcrossStreamsAndRedacted() Task {
        using let watchdog = CancellationTokenSource(TestWatchdog.Timeout)
        using let state = TestTempDirectory("shell-events")
        let token = watchdog.Token
        let canary = "canary-${Guid.NewGuid():N}"
        let filter = RedactionFilter(TimeProvider.System)
        using let lease = filter.Register(canary)
        let events = List[EventEmission]()
        let manager = ShellManager(_ -> ShellManagerTests.Local(), ShellResolver(), EnvironmentKnobRegistry.Process,
            TimeProvider.System, ShellKind.Bash, ShellSessionContext("session-events", filter, state.Path,
                Publish: (emission EventEmission) -> {
                    lock events { events.Add(emission) }
                    return Task.CompletedTask
                }))
        manager.Configure(ShellOptions.Read(JsonElement.Parse("{\"logInteractiveShells\":true}"), ShellKind.Bash))
        let command = "for i in 1 2 3; do echo \"out $$i $canary\"; echo \"err $$i $canary\" >&2; done"
        try {
            let untracked = await manager.StartAsync("echo quiet", state.Path, ShellManagerTests.Empty(), token)
            await untracked.Done.Task.WaitAsync(token)
            Assert.Empty(events)
            let execution = await manager.StartAsync(command, state.Path, ShellManagerTests.Empty(), token,
                toolCallId: "call-7", agentId: "agent-2")
            await execution.Done.Task.WaitAsync(token)
            Assert.Equal(0, execution.State.ExitCode)
            let streams = HashSet[string]()
            let text = StringBuilder()
            for i in 0 ... events.Count {
                let emission = events[i]
                Assert.Equal("tool.shell_output", emission.Type)
                Assert.True(emission.Ephemeral)
                Assert.Equal("agent-2", emission.AgentId)
                Assert.Equal("call-7", emission.Data.GetProperty("toolCallId").GetString())
                Assert.Equal(int64(i), emission.Data.GetProperty("sequence").GetInt64())
                let _ = streams.Add(emission.Data.GetProperty("stream").GetString()!!)
                let _ = text.Append(emission.Data.GetProperty("text").GetString())
                Assert.DoesNotContain(canary, emission.Data.GetRawText(), StringComparison.Ordinal)
            }
            Assert.Equal(6, events.Count)
            Assert.Equal(HashSet[string]([]string{"stdout", "stderr"}), streams)
            Assert.Contains("out 3 " + RedactionFilter.Marker, text.ToString(), StringComparison.Ordinal)
            Assert.Contains("err 3 " + RedactionFilter.Marker, text.ToString(), StringComparison.Ordinal)
            let logs = Directory.GetFiles(Path.Combine(state.Path, "shell-logs"))
            Assert.Equal(2, logs.Length)
            for log in logs { Assert.DoesNotContain(canary, File.ReadAllText(log), StringComparison.Ordinal) }
        } finally {
            // A fresh bound, so an expired launch watchdog cannot mask where the test timed out.
            using let closing = CancellationTokenSource(TestWatchdog.Timeout)
            await manager.CloseAsync().WaitAsync(closing.Token)
        }
    }

    @OsFact(TestOs.Unix, "Uses the native Bash executable.")
    public async func FailedPublicationIsReportedOnceAndDoesNotBlockCompletion() Task {
        using let state = TestTempDirectory("shell-live-failure")
        let entered = TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously)
        let release = TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously)
        let attempts = List[string]()
        let warnings = List[string]()
        let clock = TimeProvider.System
        let key = RegistryKey.Issue("session-live")
        using let core = SessionEventCore(key, RecursiveReadWriteLock.CreateSessionLock(clock), clock, () -> true,
            followUp: (record, token) -> {
                if record.Snapshot().Data.GetProperty("toolCallId").GetString() != "failed" { return Task.CompletedTask }
                let _ = entered.TrySetResult()
                return release.Task.WaitAsync(token)
            })
        let manager = ShellManager(_ -> ShellManagerTests.Local(), ShellResolver(), EnvironmentKnobRegistry.Process,
            clock, ShellKind.Bash, ShellSessionContext("session-live", StateDirectory: state.Path,
                Warn: (warning string) -> warnings.Add(warning), Publish: (emission EventEmission) -> {
                    let id = emission.Data.GetProperty("toolCallId").GetString()!!
                    attempts.Add(id)
                    return core.TryPublishAsync(key.Id, emission, CancellationToken.None)
                }))
        manager.Configure(ShellOptions(LogShells: true))
        try {
            using let launch = CancellationTokenSource(TestWatchdog.Timeout)
            let failed = await manager.StartAsync("printf 'first\\nsecond\\n'", state.Path, ShellManagerTests.Empty(),
                launch.Token, toolCallId: "failed")
            using let run = CancellationTokenSource(TestWatchdog.Timeout)
            await entered.Task.WaitAsync(run.Token)
            let _ = release.TrySetException(InvalidOperationException("closed"))
            await failed.Done.Task.WaitAsync(run.Token)
            Assert.Equal(0, failed.State.ExitCode)
            Assert.Equal("first\nsecond\n", failed.Output.Output)
            let log = Assert.Single(Directory.GetFiles(Path.Combine(state.Path, "shell-logs")))
            Assert.Equal(failed.Output.Output, File.ReadAllText(log))

            using let nextLaunch = CancellationTokenSource(TestWatchdog.Timeout)
            let next = await manager.StartAsync("echo next", state.Path, ShellManagerTests.Empty(),
                nextLaunch.Token, toolCallId: "next")
            using let nextRun = CancellationTokenSource(TestWatchdog.Timeout)
            await next.Done.Task.WaitAsync(nextRun.Token)
            Assert.Equal([]string{"failed", "next"}, attempts)
            Assert.Equal(ShellDiagnosticStrings.PublicationFailed, Assert.Single(warnings))
        } finally {
            let _ = release.TrySetResult()
            using let closing = CancellationTokenSource(TestWatchdog.Timeout)
            await manager.CloseAsync().WaitAsync(closing.Token)
        }
    }

    @Fact
    public func MultiLineSecretIsHeldAcrossLineCommitsAndReads() {
        let id = Guid.NewGuid().ToString("N")
        let first = "line1-$id"
        let second = "line2-$id"
        let filter = RedactionFilter(TimeProvider.System)
        using let lease = filter.Register(first + "\n" + second)
        let chunks = List[ShellOutputChunk]()
        using let log = StringWriter()
        let capture = ShellOutputCapture("1", 1, filter, (chunk ShellOutputChunk) -> chunks.Add(chunk), nil)
        capture.AttachLog(log)
        let head = Encoding.UTF8.GetBytes("before\n" + first + "\n")
        capture.Write(ShellStream.Stdout, head, head.Length)
        // The first line could begin the secret, so it is held back rather than committed.
        Assert.Equal([]string{"before\n"}, Texts(chunks))
        // The rest arrives one byte per read.
        for b in Encoding.UTF8.GetBytes(second + "\nafter\n") { capture.Write(ShellStream.Stdout, []uint8{b}, 1) }
        let stderr = Encoding.UTF8.GetBytes(first + "\nnot the secret\n")
        capture.Write(ShellStream.Stderr, stderr, stderr.Length)
        capture.Close()
        let expected = "before\n" + RedactionFilter.Marker + "\nafter\n"
        let stdout = StringBuilder()
        for i in 0 ... chunks.Count {
            Assert.Equal(int64(i), chunks[i].Sequence)
            Assert.DoesNotContain(second, chunks[i].Text, StringComparison.Ordinal)
            if chunks[i].Stream == ShellStream.Stdout {
                Assert.DoesNotContain(first, chunks[i].Text, StringComparison.Ordinal)
                let _ = stdout.Append(chunks[i].Text)
            }
        }
        Assert.Equal(expected, stdout.ToString())
        // A prefix that never completes the secret is released unchanged.
        Assert.EndsWith(first + "\nnot the secret\n", capture.Output, StringComparison.Ordinal)
        Assert.DoesNotContain(second, capture.Output, StringComparison.Ordinal)
        Assert.DoesNotContain(second, log.ToString(), StringComparison.Ordinal)
        Assert.DoesNotContain(first + "\n" + second, capture.Tail, StringComparison.Ordinal)
        Assert.Contains(RedactionFilter.Marker, capture.Recent)
    }

    @Fact
    public func CarriageReturnSecretMatchesItsNormalizedShellOutput() {
        let id = Guid.NewGuid().ToString("N")
        let secret = "crlf1-$id\r\ncrlf2-$id"
        let filter = RedactionFilter(TimeProvider.System)
        using let lease = filter.Register(secret)
        let chunks = List[ShellOutputChunk]()
        let capture = ShellOutputCapture("1", 1, filter, (chunk ShellOutputChunk) -> chunks.Add(chunk), nil)
        let bytes = Encoding.UTF8.GetBytes("key: " + secret + "\r\ndone\r\n")
        // Split between the CR and the LF inside the secret.
        let split = bytes.AsSpan().IndexOf(uint8(10))
        capture.Write(ShellStream.Stdout, bytes.AsSpan(0, split).ToArray(), split)
        capture.Write(ShellStream.Stdout, bytes.AsSpan(split).ToArray(), bytes.Length - split)
        capture.Close()
        Assert.Equal("key: " + RedactionFilter.Marker + "\ndone\n", capture.Output)
        Assert.Equal([]string{"key: " + RedactionFilter.Marker + "\n", "done\n"}, Texts(chunks))
    }

    @Fact
    public func DrainCutoffDoesNotPublishAnAmbiguousSecretPrefix() {
        let filter = RedactionFilter(TimeProvider.System)
        using let lease = filter.Register("first secret line\nsecond secret line")
        let chunks = List[ShellOutputChunk]()
        let capture = ShellOutputCapture("1", 1, filter, (chunk ShellOutputChunk) -> chunks.Add(chunk), nil)
        let bytes = Encoding.UTF8.GetBytes("before\nfirst secret line\n")
        capture.Write(ShellStream.Stdout, bytes, bytes.Length)
        capture.Close(truncated: true)
        Assert.Equal("before\n", capture.Output)
        Assert.Equal([]string{"before\n"}, Texts(chunks))
    }

    @Fact
    public func CarriageReturnSecretsAlsoRegisterTheirLineFeedForm() {
        let result = ShellEnvironment.Build(Pairs([](string, string){("PEM_KEY", "a-key\r\nb-key\rc-key")}),
            Request(ShellKind.Bash, false, nil, nil, "PEM_KEY"))
        Assert.Contains("a-key\r\nb-key\rc-key", result.Secrets)
        Assert.Contains("a-key\nb-key\nc-key", result.Secrets)
    }

    @OsFact(TestOs.Unix, "Uses the native Bash executable.")
    public async func MultiLineEnvironmentSecretsNeverReachEventsBufferOrLog() Task {
        using let state = TestTempDirectory("shell-pem")
        let id = Guid.NewGuid().ToString("N")
        let lines = []string{"pem1-$id", "pem2-$id", "pem3-$id"}
        let crlf = []string{"crl1-$id", "crl2-$id", "crl3-$id"}
        let filter = RedactionFilter(TimeProvider.System)
        let events = List[EventEmission]()
        let source = List[KeyValuePair[string, string]](ShellEnvironment.ReadProcess())
        source.Add(KeyValuePair[string, string]("PEM_LF", string.Join("\n", lines)))
        source.Add(KeyValuePair[string, string]("PEM_CRLF", string.Join("\r\n", crlf)))
        let manager = ShellManager(_ -> ShellManagerTests.Local(), ShellResolver(), EnvironmentKnobRegistry.Process,
            TimeProvider.System, ShellKind.Bash, ShellSessionContext("session-pem", filter, state.Path,
                Source: () -> source,
                Publish: (emission EventEmission) -> {
                    lock events { events.Add(emission) }
                    return Task.CompletedTask
                }))
        manager.Configure(ShellOptions.Read(JsonElement.Parse(
            "{\"logInteractiveShells\":true,\"secretEnvVarNames\":[\"PEM_LF\",\"PEM_CRLF\"]}"), ShellKind.Bash))
        // The variables are removed from the shell, so the command prints the same values itself: the LF
        // secret, the CRLF secret as written (on stderr), and the CRLF secret with bare LF line ends.
        let command = "printf 'a\\n%s\\nb\\n' '" + string.Join("\n", lines) + "'; " +
            "printf 'c\\r\\n%s\\r\\nd\\r\\n' \"$$(printf '" + string.Join("\\r\\n", crlf) + "')\" >&2; " +
            "printf 'e\\n%s\\nf\\n' '" + string.Join("\n", crlf) + "'"
        try {
            using let watchdog = CancellationTokenSource(TestWatchdog.Timeout)
            let execution = await manager.StartAsync(command, state.Path, ShellManagerTests.Empty(), watchdog.Token,
                toolCallId: "call-pem")
            await execution.Done.Task.WaitAsync(watchdog.Token)
            Assert.Equal(0, execution.State.ExitCode)
            let texts = List[string]{execution.Output.Output, execution.Output.Tail,
                File.ReadAllText(Assert.Single(Directory.GetFiles(Path.Combine(state.Path, "shell-logs"))))}
            texts.AddRange(execution.Output.Recent)
            for emission in events { texts.Add(emission.Data.GetRawText()) }
            Assert.NotEmpty(events)
            for text in texts {
                Assert.DoesNotContain("pem2-$id", text, StringComparison.Ordinal)
                Assert.DoesNotContain("crl2-$id", text, StringComparison.Ordinal)
            }
            Assert.Equal(3, Regex.Count(execution.Output.Output, Regex.Escape(RedactionFilter.Marker)))
            let stdout = StringBuilder()
            let stderr = StringBuilder()
            for emission in events {
                let data = emission.Data
                let _ = (if data.GetProperty("stream").GetString() == "stderr" { stderr } else { stdout })
                    .Append(data.GetProperty("text").GetString())
            }
            let marker = RedactionFilter.Marker
            Assert.Equal("a\n$marker\nb\ne\n$marker\nf\n", stdout.ToString())
            Assert.Equal("c\n$marker\nd\n", stderr.ToString())
        } finally {
            using let closing = CancellationTokenSource(TestWatchdog.Timeout)
            await manager.CloseAsync().WaitAsync(closing.Token)
        }
    }

    @OsFact(TestOs.Unix, "Checks Unix file modes and symbolic links.")
    public async func ShellLogIsPrivateAndRefusesLinks() Task {
        using let state = TestTempDirectory("shell-log-private")
        using let elsewhere = TestTempDirectory("shell-log-target")
        let warnings = List[string]()
        let clock = ShellTimerClock()
        let stamp = clock.GetUtcNow().ToUnixTimeMilliseconds()
        let logs = Path.Combine(state.Path, "shell-logs")
        let victim = elsewhere.ChildPath("victim.txt")
        File.WriteAllText(victim, "keep")
        using let linked = TestTempDirectory("shell-log-linked")
        let manager = Logging(state.Path, clock, warnings)
        let redirected = Logging(linked.Path, clock, warnings)
        try {
            Assert.Contains("plain", await LoggedRunAsync(manager, "plain"))
            Assert.Equal(UnixFileMode.UserRead | UnixFileMode.UserWrite | UnixFileMode.UserExecute,
                File.GetUnixFileMode(logs))
            Assert.Equal(UnixFileMode.UserRead | UnixFileMode.UserWrite,
                File.GetUnixFileMode(Path.Combine(logs, "shell-plain-$stamp.log")))
            Assert.Contains("plain", await LoggedRunAsync(manager, "plain"))
            Assert.Equal("plain\n", File.ReadAllText(Path.Combine(logs, "shell-plain-${stamp + 1}.log")))
            Assert.Empty(warnings)

            // A planted link at the log's name is refused, not followed.
            let _ = File.CreateSymbolicLink(Path.Combine(logs, "shell-linked-$stamp.log"), victim)
            Assert.Contains("linked", await LoggedRunAsync(manager, "linked"))
            Assert.Equal("keep", File.ReadAllText(victim))
            Assert.Contains("Could not open the shell log", Assert.Single(warnings), StringComparison.Ordinal)

            // So is a linked log directory.
            let _ = Directory.CreateSymbolicLink(Path.Combine(linked.Path, "shell-logs"), elsewhere.Path)
            Assert.Contains("redirected", await LoggedRunAsync(redirected, "redirected"))
            Assert.Equal([]string{victim}, Directory.GetFiles(elsewhere.Path))
            Assert.Equal(2, warnings.Count)
        } finally {
            using let closing = CancellationTokenSource(TestWatchdog.Timeout)
            await Task.WhenAll(manager.CloseAsync(), redirected.CloseAsync()).WaitAsync(closing.Token)
        }
    }

    @OsFact(TestOs.Windows, "Windows shell logs use protected owner-only ACLs.")
    public func WindowsPrivateLogDirectoryAndFileDoNotInheritAccess() {
        if !OperatingSystem.IsWindows() { return }
        using let state = TestTempDirectory("shell-log-windows")
        using let user = WindowsIdentity.GetCurrent()
        let directory = state.ChildPath("shell-logs")
        ProcessLogFiles.EnsureDirectory(directory, privateOnly: true)
        let path = Path.Combine(directory, "shell-test.log")
        {
            using let pinned = ProcessLogDirectory(directory, privateOnly: true)
            using let file = pinned.Open("shell-test.log", FileMode.CreateNew)
            using let stream = FileStream(file, FileAccess.Write)
            stream.WriteByte(uint8(42))
        }
        Assert.Equal([]uint8{42}, File.ReadAllBytes(path))
        let sections = AccessControlSections.Owner | AccessControlSections.Access
        let directoryAcl = FileSystemAclExtensions.GetAccessControl(DirectoryInfo(directory), sections)
        let fileAcl = FileSystemAclExtensions.GetAccessControl(FileInfo(path), sections)
        for acl in []FileSystemSecurity{directoryAcl, fileAcl} {
            let security = RawSecurityDescriptor(acl.GetSecurityDescriptorBinaryForm(), 0)
            Assert.Equal(user.User, security.Owner)
            Assert.True(acl.AreAccessRulesProtected)
            let rule = Assert.IsType[CommonAce](security.DiscretionaryAcl!![0])
            Assert.Equal(1, security.DiscretionaryAcl!!.Count)
            Assert.Equal(user.User, rule.SecurityIdentifier)
            Assert.Equal(AceQualifier.AccessAllowed, rule.AceQualifier)
        }

        directoryAcl.AddAccessRule(FileSystemAccessRule(
            SecurityIdentifier(WellKnownSidType.WorldSid, nil), FileSystemRights.Read, AccessControlType.Allow))
        FileSystemAclExtensions.SetAccessControl(DirectoryInfo(directory), directoryAcl)
        let _ = Assert.Throws[UnauthorizedAccessException](() -> { using let _ = ProcessLogDirectory(directory, privateOnly: true) })
    }

    // Linux and macOS use `sleep 100 &`; Windows starts a long `ping` that inherits the console handles.
    @Fact
    public async func BackgroundChildHoldingThePipeDoesNotBlockCompletion() Task {
        let windows = OperatingSystem.IsWindows()
        let kind = if windows { ShellKind.PowerShell } else { ShellKind.Bash }
        let clock = ShellEscalationClock()
        let resolver = ShellResolver()
        if windows { await VerifyPowerShellAsync(resolver) }
        let manager = ShellManager(_ -> ShellManagerTests.Local(), resolver, EnvironmentKnobRegistry.Process, clock, kind)
        let command = if windows {
            "Start-Process -NoNewWindow ping -ArgumentList '-n','100','127.0.0.1'; Write-Output started"
        } else { "sleep 100 & echo started" }
        try {
            // The verification, launch, and exit/drain phases have separate watchdogs.
            using let launching = CancellationTokenSource(TestWatchdog.Timeout)
            let execution = await manager.StartAsync(command, AppContext.BaseDirectory, ShellManagerTests.Empty(),
                launching.Token)
            using let running = CancellationTokenSource(TestWatchdog.Timeout)
            let token = running.Token
            // Don't advance the containment deadline past an in-flight native signal or snapshot.
            let first = await Task.WhenAny(execution.Done.Task, clock.OutputGrace.Task).WaitAsync(token)
            if first != execution.Done.Task { clock.Advance(ShellManager.DrainGrace) }
            await clock.DriveUntilAsync(execution.Done.Task, token)
            Assert.Equal(ShellStatus.Completed, execution.State.Status)
            Assert.Equal(0, execution.State.ExitCode)
            Assert.Contains("started", execution.Output.Recent)
        } finally {
            // A fresh bound, so an expired launch watchdog cannot mask where the test timed out.
            using let closing = CancellationTokenSource(TestWatchdog.Timeout)
            await clock.DriveUntilAsync(manager.CloseAsync(), closing.Token)
        }
    }

    @OsFact(TestOs.Unix, "Uses the native Bash resolver.")
    public async func OutputThatKeepsArrivingAfterExitStopsAtTheTenSecondCeiling() Task {
        using let watchdog = CancellationTokenSource(TestWatchdog.Timeout)
        let token = watchdog.Token
        let clock = ShellTimerClock()
        using let stream = ShellTrickleStream()
        let process = ShellTestProcess(0, outputStream: stream, dispose: () -> {
            stream.Close()
            return Task.CompletedTask
        })
        let warnings = List[string]()
        let target = ShellManagerTests.Recorded(RecordingExecutionTarget(spawn: (_ ExecutionSpawn) -> process))
        let manager = ShellManager(_ -> target, ShellResolver(), EnvironmentKnobRegistry.Process, clock, ShellKind.Bash,
            ShellSessionContext("session-drain", Warn: (warning string) -> { lock warnings { warnings.Add(warning) } }))
        using let ticks = SemaphoreSlim(0)
        let execution = await manager.StartAsync("pending", AppContext.BaseDirectory, ShellManagerTests.Empty(), token,
            output: (_ ShellOutputChunk) -> { let _ = ticks.Release() })
        try {
            await clock.Grace.Task.WaitAsync(token)
            // Each line resets the 500 ms grace; only the ceiling armed with it can end the drain.
            for i in 0 ... 25 {
                stream.Send("tick $i\n")
                await ticks.WaitAsync(token)
                Assert.False(execution.Done.Task.IsCompleted)
                clock.Advance(TimeSpan.FromMilliseconds(400))
            }

            await execution.Done.Task.WaitAsync(token)
            Assert.Equal(ShellStatus.Completed, execution.State.Status)
            Assert.Equal(0, execution.State.ExitCode)
            Assert.Equal("tick 24", execution.Output.Recent[^1])
            Assert.Equal(ShellShutdownKind.Completed, Assert.Single(manager.Shutdowns()).Reason)
            lock warnings { Assert.Contains("may be incomplete", Assert.Single(warnings), StringComparison.Ordinal) }
        } finally {
            // A fresh bound, so an expired launch watchdog cannot mask where the test timed out.
            using let closing = CancellationTokenSource(TestWatchdog.Timeout)
            await manager.CloseAsync().WaitAsync(closing.Token)
        }
    }

    @Fact
    public func QueuedGraceCallbackCannotCutOffARecentRead() {
        let clock = ShellTimerClock(holdGrace: true)
        using let drain = ShellDrainDeadline(clock)
        clock.Advance(ShellManager.DrainGrace)
        drain.Read()
        clock.ReleaseGrace()
        Assert.False(drain.Expired.IsCompleted)
        clock.Advance(ShellManager.DrainGrace)
        clock.ReleaseGrace()
        Assert.True(drain.Expired.IsCompletedSuccessfully)
    }

    // Required on Windows CI; the folding and matching rules are covered on every OS above.
    @SkippableFact
    public async func WindowsShellReceivesFoldedAndFilteredEnvironment() Task {
        Skip.If(!OperatingSystem.IsWindows(), "Windows environment names are case-insensitive.")
        let inherited = List[KeyValuePair[string, string]]()
        var realPath = "C:\\Windows"
        for entry in ShellEnvironment.ReadProcess() {
            if string.Equals(entry.Key, "PATH", StringComparison.OrdinalIgnoreCase) { realPath = entry.Value }
            else { inherited.Add(entry) }
        }
        // Windows cannot hold both names at once, so they enter through the live-source seam.
        inherited.Add(KeyValuePair[string, string]("PATH", realPath + ";C:\\gx-marker"))
        inherited.Add(KeyValuePair[string, string]("Path", "C:\\gx-bogus"))
        inherited.Add(KeyValuePair[string, string]("openai_api_key", "openai-canary"))
        inherited.Add(KeyValuePair[string, string]("mot_é", "unicode-canary"))
        let warnings = List[string]()
        let knobs = EnvironmentKnobRegistry.Process
        let resolver = ShellResolver()
        await VerifyPowerShellAsync(resolver)
        let manager = ShellManager(_ -> ShellManagerTests.Local(), resolver, knobs,
            TimeProvider.System, ShellKind.PowerShell, ShellSessionContext("session-win",
                Source: () -> List[KeyValuePair[string, string]](inherited),
                Warn: (warning string) -> { lock warnings { warnings.Add(warning) } }))
        manager.Configure(ShellOptions.Read(JsonElement.Parse("{\"secretEnvVarNames\":[\"MOT_É\"]}"), ShellKind.PowerShell))
        let command = "Write-Output \"[$$env:PATH]\"; Write-Output \"[$$env:OPENAI_API_KEY][$${env:MOT_É}]\""
        try {
            // The preflight used its own watchdog and the cached resolver; launch and completion have separate bounds.
            using let launching = CancellationTokenSource(TestWatchdog.Timeout)
            let execution = await manager.StartAsync(command, AppContext.BaseDirectory, ShellManagerTests.Empty(),
                launching.Token)
            using let running = CancellationTokenSource(TestWatchdog.Timeout)
            await execution.Done.Task.WaitAsync(running.Token)
            Assert.Equal(0, execution.State.ExitCode)
            let lines = execution.Output.Recent.RemoveAll(line -> line.Length == 0)
            // pwsh may prepend its own directory to PATH at startup.
            Assert.Equal(2, lines.Length)
            Assert.EndsWith(";C:\\gx-marker]", lines[0], StringComparison.OrdinalIgnoreCase)
            Assert.DoesNotContain("gx-bogus", lines[0], StringComparison.Ordinal)
            Assert.Equal("[][]", lines[1])
            let warning = Assert.Single(warnings)
            Assert.Contains("PATH", warning, StringComparison.Ordinal)
            Assert.DoesNotContain("Path", warning, StringComparison.Ordinal)
        } finally {
            // A fresh bound, so an expired launch watchdog cannot mask where the test timed out.
            using let closing = CancellationTokenSource(TestWatchdog.Timeout)
            await manager.CloseAsync().WaitAsync(closing.Token)
        }
    }

    shared {
        internal async func VerifyPowerShellAsync(resolver ShellResolver) Task {
            let probe = ShellResolver.ProbeEnvironment(EnvironmentKnobRegistry.Process)
            using let watchdog = CancellationTokenSource(TestWatchdog.Timeout)
            let _ = await resolver.PowerShellAsync(ShellManagerTests.Local(), ShellResolver.FindPowerShell(probe),
                AppContext.BaseDirectory, probe, TimeProvider.System, watchdog.Token)
        }

        private func Texts(chunks List[ShellOutputChunk]) []string {
            let texts = List[string]()
            for chunk in chunks { texts.Add(chunk.Text) }
            return texts.ToArray()
        }

        private func Logging(state string, clock TimeProvider, warnings List[string]) ShellManager {
            let manager = ShellManager(_ -> ShellManagerTests.Local(), ShellResolver(), EnvironmentKnobRegistry.Process,
                clock, ShellKind.Bash, ShellSessionContext("session-log", nil, state,
                    Warn: (warning string) -> { lock warnings { warnings.Add(warning) } }))
            manager.Configure(ShellOptions.Read(JsonElement.Parse("{\"logInteractiveShells\":true}"), ShellKind.Bash))
            return manager
        }

        private async func LoggedRunAsync(manager ShellManager, word string) Task[ImmutableArray[string]] {
            using let watchdog = CancellationTokenSource(TestWatchdog.Timeout)
            let execution = await manager.StartAsync("echo $word", AppContext.BaseDirectory, ShellManagerTests.Empty(),
                watchdog.Token, id: word)
            await execution.Done.Task.WaitAsync(watchdog.Token)
            Assert.Equal(0, execution.State.ExitCode)
            return execution.Output.Recent
        }

        private func Request(kind ShellKind, windows bool, rg string?, useBuiltin string?, secret string)
            ShellEnvironmentRequest ->
            ShellEnvironmentRequest("session-1", kind, windows, ImmutableArray.Create(secret), false, rg, useBuiltin)

        private func Pairs(items [](string, string)) List[KeyValuePair[string, string]] {
            let result = List[KeyValuePair[string, string]]()
            for (name, value) in items { result.Add(KeyValuePair[string, string](name, value)) }
            return result
        }

        private func Index(items IEnumerable[KeyValuePair[string, string]]) Dictionary[string, string] {
            let result = Dictionary[string, string](StringComparer.Ordinal)
            for item in items { result.Add(item.Key, item.Value) }
            return result
        }
    }
}

@Collection("Process environment")
public class ShellProcessEnvironmentTests {
    // Each shell is a cold start (pwsh on Windows), so each phase has its own watchdog.
    @Fact
    public async func VariableSetAfterStartReachesALaterShellAndIsFiltered() Task {
        let id = Guid.NewGuid().ToString("N").ToUpperInvariant()
        let visible = "GALAXY_SHELL_LATE_$id"
        let secret = "GALAXY_SHELL_SECRET_$id"
        let otel = "OTEL_SHELL_$id"
        let windows = OperatingSystem.IsWindows()
        let kind = if windows { ShellKind.PowerShell } else { ShellKind.Bash }
        let resolver = ShellResolver()
        if windows { await ShellEnvironmentTests.VerifyPowerShellAsync(resolver) }
        let manager = ShellManager(_ -> ShellManagerTests.Local(), resolver, EnvironmentKnobRegistry.Process,
            TimeProvider.System, kind, ShellSessionContext("session-env"))
        manager.Configure(ShellOptions.Read(JsonElement.Parse("{\"secretEnvVarNames\":[\"$secret\"]}"), kind))
        var text = ""
        for name in []string{visible, secret, otel, "GALAXY_AGENT_SESSION_ID"} {
            text += "[$${" + (if windows { "env:" } else { "" }) + name + "}]"
        }
        let command = (if windows { "Write-Output" } else { "echo" }) + " \"" + text + "\""
        try {
            // A shell launched first must not freeze the environment that later shells see.
            Assert.Equal("[][][][session-env]", await RunAsync(manager, command))
            Environment.SetEnvironmentVariable(visible, "late-value")
            Environment.SetEnvironmentVariable(secret, "secret-value")
            Environment.SetEnvironmentVariable(otel, "otel-value")
            Assert.Equal("[late-value][][][session-env]", await RunAsync(manager, command))
        } finally {
            Environment.SetEnvironmentVariable(visible, nil)
            Environment.SetEnvironmentVariable(secret, nil)
            Environment.SetEnvironmentVariable(otel, nil)
            using let watchdog = CancellationTokenSource(TestWatchdog.Timeout)
            await manager.CloseAsync().WaitAsync(watchdog.Token)
        }
    }

    private async func RunAsync(manager ShellManager, command string) Task[string] {
        using let launching = CancellationTokenSource(TestWatchdog.Timeout)
        let execution = await manager.StartAsync(command, AppContext.BaseDirectory, ShellManagerTests.Empty(),
            launching.Token)
        using let running = CancellationTokenSource(TestWatchdog.Timeout)
        await execution.Done.Task.WaitAsync(running.Token)
        Assert.Equal(0, execution.State.ExitCode)
        return Assert.Single(execution.Output.Recent.RemoveAll(line -> line.Length == 0))
    }
}

internal sealed class ShellTimerClock(holdGrace bool = false) : TimeProvider {
    private let inner ManualTimeProvider = ManualTimeProvider()
    internal let Grace TaskCompletionSource = TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously)
    private var held Action? = nil

    internal func Advance(delta TimeSpan) -> inner.Advance(delta)
    internal func ReleaseGrace() -> (Interlocked.Exchange(ref held, nil) ?? throw InvalidOperationException()).Invoke()
    public override func GetUtcNow() DateTimeOffset -> inner.GetUtcNow()
    public override func GetTimestamp() int64 -> inner.GetTimestamp()
    public override prop TimestampFrequency int64 { get -> inner.TimestampFrequency }

    public override func CreateTimer(callback TimerCallback, state object?, dueTime TimeSpan, period TimeSpan) ITimer {
        let effective TimerCallback = if holdGrace && dueTime == ShellManager.DrainGrace {
            value -> { held = () -> callback(value) }
        } else { callback }
        let timer = inner.CreateTimer(effective, state, dueTime, period)
        if dueTime == ShellManager.DrainGrace { let _ = Grace.TrySetResult() }
        return timer
    }
}

internal sealed class ShellTrickleStream : MemoryStream {
    private let pending Channel[string] = Channel.CreateUnbounded[string]()

    internal func Send(text string) { let _ = pending.Writer.TryWrite(text) }

    public override func ReadAsync(buffer Memory[uint8], token CancellationToken) ValueTask[int32] -> NextAsync(buffer, token)

    private async func NextAsync(buffer Memory[uint8], token CancellationToken) ValueTask[int32] {
        try {
            let bytes = Encoding.UTF8.GetBytes(await pending.Reader.ReadAsync(token))
            bytes.AsMemory().CopyTo(buffer)
            return bytes.Length
        } catch (ChannelClosedException) { return 0 }
    }

    protected override func Dispose(disposing bool) {
        base.Dispose(disposing)
        if disposing { let _ = pending.Writer.TryComplete() }
    }
}
