package Galaxy.Base.Tests.Protocol

import Galaxy.Base.Configuration
import Galaxy.Base.Redaction
import Galaxy.Base.Time
import Galaxy.Runtime.Core
import Galaxy.Runtime.Core.Events
import Galaxy.Testing.Common
import System
import System.Collections.Generic
import System.Collections.Immutable
import System.IO
import System.Text
import System.Text.Json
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

    @Theory
    @InlineData("", "/usr/bin", "/usr/bin:/opt/rg")
    @InlineData("true", "/usr/bin", "/usr/bin:/opt/rg")
    @InlineData("false", "/usr/bin", "/usr/bin")
    @InlineData("FALSE", "/usr/bin", "/usr/bin")
    @InlineData("", "/opt/rg:/usr/bin", "/opt/rg:/usr/bin")
    @InlineData("", "", "/opt/rg")
    public func BundledRipgrepIsAppendedUnlessDisabled(knob string, path string, expected string) {
        let source = if path.Length == 0 { Pairs([](string, string){}) } else { Pairs([](string, string){("PATH", path)}) }
        let result = ShellEnvironment.Build(source, Request(ShellKind.Bash, false, "/opt/rg",
            if knob.Length == 0 { nil } else { knob }, "UNUSED"))
        Assert.Equal(expected, Index(result.Variables)["PATH"])
    }

    @Theory
    @InlineData("seven", 0)
    @InlineData("-1", 0)
    @InlineData("2000000", 0)
    @InlineData("2", 2)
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
        let manager = ShellManager(_ -> ShellManagerTests.Recorded(recording), ShellResolver(), knobs, TimeProvider.System,
            ShellKind.Bash, ShellSessionContext("session-9", Source: source, RipgrepDirectory: "/opt/rg", Windows: false))
        let cwd = AppContext.BaseDirectory
        try {
            let first = await manager.StartAsync("true", cwd, ShellManagerTests.Empty(), token)
            await first.Done.Task.WaitAsync(token)
            live.Add(KeyValuePair[string, string]("LATER", "set-after-start"))
            live.Add(KeyValuePair[string, string]("OPENAI_API_KEY", "late-secret"))
            let second = await manager.StartAsync("true", cwd, ShellManagerTests.Empty(), token)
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
            Assert.False(late.ContainsKey("OPENAI_API_KEY"))
            Assert.Equal(recording.Requests[0].Environment, recording.Requests[2].Environment)
        } finally { await manager.CloseAsync().WaitAsync(token) }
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
        } finally { await manager.CloseAsync().WaitAsync(token) }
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
        } finally { await manager.CloseAsync().WaitAsync(token) }
    }

    @Fact
    public async func FailedPublicationIsReportedOnceAndDoesNotBlockCompletion() Task {
        using let watchdog = CancellationTokenSource(TestWatchdog.Timeout)
        let token = watchdog.Token
        var attempts = 0
        let warnings = List[string]()
        let publisher = ShellOutputPublisher("call-1", nil, (_ EventEmission) -> {
            let _ = Interlocked.Increment(ref attempts)
            return Task.FromException(InvalidOperationException("closed"))
        }, (warning string) -> warnings.Add(warning))
        for i in 0 ... 3 { publisher.Post(ShellOutputChunk("1", 1, "line $i\n", int64(i), ShellStream.Stdout)) }
        await publisher.CompleteAsync().WaitAsync(token)
        Assert.Equal(1, attempts)
        Assert.Contains("closed", Assert.Single(warnings), StringComparison.Ordinal)
    }

    // Linux and macOS use `sleep 100 &`; Windows starts a long `ping` that inherits the console handles.
    @Fact
    public async func BackgroundChildHoldingThePipeDoesNotBlockCompletion() Task {
        using let watchdog = CancellationTokenSource(TestWatchdog.Timeout)
        let token = watchdog.Token
        let windows = OperatingSystem.IsWindows()
        let kind = if windows { ShellKind.PowerShell } else { ShellKind.Bash }
        let clock = ShellTimerClock()
        let manager = ShellManager(_ -> ShellManagerTests.Local(), ShellResolver(), EnvironmentKnobRegistry.Process,
            clock, kind)
        let command = if windows {
            "Start-Process -NoNewWindow ping -ArgumentList '-n','100','127.0.0.1'; Write-Output started"
        } else { "sleep 100 & echo started" }
        try {
            let execution = await manager.StartAsync(command, AppContext.BaseDirectory, ShellManagerTests.Empty(), token)
            // Containment may already have closed the inherited pipe; otherwise the ceiling ends the drain.
            let first = await Task.WhenAny(execution.Done.Task, clock.Grace.Task).WaitAsync(token)
            if first != execution.Done.Task { clock.Advance(ShellManager.DrainCeiling) }
            await execution.Done.Task.WaitAsync(token)
            Assert.Equal(ShellStatus.Completed, execution.State.Status)
            Assert.Equal(0, execution.State.ExitCode)
            Assert.Contains("started", execution.Output.Recent)
        } finally { await manager.CloseAsync().WaitAsync(token) }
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
        let manager = ShellManagerTests.Manager(
            ShellManagerTests.Recorded(RecordingExecutionTarget(spawn: (_ ExecutionSpawn) -> process)), clock)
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
        } finally { await manager.CloseAsync().WaitAsync(token) }
    }

    // Required on Windows CI; the folding and matching rules are covered on every OS above.
    @SkippableFact
    public async func WindowsShellReceivesFoldedAndFilteredEnvironment() Task {
        Skip.If(!OperatingSystem.IsWindows(), "Windows environment names are case-insensitive.")
        using let watchdog = CancellationTokenSource(TestWatchdog.Timeout)
        let token = watchdog.Token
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
        let manager = ShellManager(_ -> ShellManagerTests.Local(), ShellResolver(), EnvironmentKnobRegistry.Process,
            TimeProvider.System, ShellKind.PowerShell, ShellSessionContext("session-win",
                Source: () -> List[KeyValuePair[string, string]](inherited),
                Warn: (warning string) -> { lock warnings { warnings.Add(warning) } }))
        manager.Configure(ShellOptions.Read(JsonElement.Parse("{\"secretEnvVarNames\":[\"MOT_É\"]}"), ShellKind.PowerShell))
        let command = "Write-Output \"[$$env:PATH]\"; Write-Output \"[$$env:OPENAI_API_KEY][$${env:MOT_É}]\""
        try {
            let execution = await manager.StartAsync(command, AppContext.BaseDirectory, ShellManagerTests.Empty(), token)
            await execution.Done.Task.WaitAsync(token)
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
        } finally { await manager.CloseAsync().WaitAsync(token) }
    }

    shared {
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
    @Fact
    public async func VariableSetAfterStartReachesALaterShellAndIsFiltered() Task {
        using let watchdog = CancellationTokenSource(TestWatchdog.Timeout)
        let token = watchdog.Token
        let id = Guid.NewGuid().ToString("N").ToUpperInvariant()
        let visible = "GALAXY_SHELL_LATE_$id"
        let secret = "GALAXY_SHELL_SECRET_$id"
        let otel = "OTEL_SHELL_$id"
        let windows = OperatingSystem.IsWindows()
        let kind = if windows { ShellKind.PowerShell } else { ShellKind.Bash }
        let manager = ShellManager(_ -> ShellManagerTests.Local(), ShellResolver(), EnvironmentKnobRegistry.Process,
            TimeProvider.System, kind, ShellSessionContext("session-env"))
        manager.Configure(ShellOptions.Read(JsonElement.Parse("{\"secretEnvVarNames\":[\"$secret\"]}"), kind))
        try {
            Environment.SetEnvironmentVariable(visible, "late-value")
            Environment.SetEnvironmentVariable(secret, "secret-value")
            Environment.SetEnvironmentVariable(otel, "otel-value")
            var text = ""
            for name in []string{visible, secret, otel, "GALAXY_AGENT_SESSION_ID"} {
                text += "[$${" + (if windows { "env:" } else { "" }) + name + "}]"
            }
            let command = (if windows { "Write-Output" } else { "echo" }) + " \"" + text + "\""
            let execution = await manager.StartAsync(command, AppContext.BaseDirectory, ShellManagerTests.Empty(), token)
            await execution.Done.Task.WaitAsync(token)
            Assert.Equal(0, execution.State.ExitCode)
            Assert.Equal("[late-value][][][session-env]", Assert.Single(execution.Output.Recent.RemoveAll(line -> line.Length == 0)))
        } finally {
            Environment.SetEnvironmentVariable(visible, nil)
            Environment.SetEnvironmentVariable(secret, nil)
            Environment.SetEnvironmentVariable(otel, nil)
            await manager.CloseAsync().WaitAsync(token)
        }
    }
}

internal sealed class ShellTimerClock : TimeProvider {
    private let inner ManualTimeProvider = ManualTimeProvider()
    internal let Grace TaskCompletionSource = TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously)

    internal func Advance(delta TimeSpan) -> inner.Advance(delta)
    public override func GetUtcNow() DateTimeOffset -> inner.GetUtcNow()

    public override func CreateTimer(callback TimerCallback, state object?, dueTime TimeSpan, period TimeSpan) ITimer {
        let timer = inner.CreateTimer(callback, state, dueTime, period)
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
