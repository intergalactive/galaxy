package Galaxy.Base.Tests

import Galaxy.Base.Configuration
import Galaxy.Base.IO
import Galaxy.Base.Time
import Galaxy.Runtime
import Galaxy.Runtime.Core
import Galaxy.Runtime.Host
import Galaxy.Testing.Common
import Microsoft.Win32.SafeHandles
import System
import System.Collections.Generic
import System.Diagnostics
import System.IO
import System.Linq
import System.Runtime.InteropServices
import System.Text
import System.Text.Json
import System.Threading
import System.Threading.Tasks
import Xunit

public class ProcessLoggingTests {
    private let watchdog TimeSpan = TimeSpan.FromSeconds(15)

    @Fact
    public func PublicLogLevelsKeepTheirOriginalNumericValues() {
        Assert.Equal(0, int32(RuntimeLogLevel.Info))
        Assert.Equal(1, int32(RuntimeLogLevel.None))
        Assert.Equal(2, int32(RuntimeLogLevel.Error))
        Assert.Equal(3, int32(RuntimeLogLevel.Warn))
        Assert.Equal(4, int32(RuntimeLogLevel.Debug))
        Assert.Equal(5, int32(RuntimeLogLevel.Trace))
    }

    @Fact
    public func ConfigurationResolvesAliasesAndHonorsBothEnablementGates() {
        let aliases = [](string, RuntimeLogLevel){
            ("none", RuntimeLogLevel.None), ("off", RuntimeLogLevel.None), ("silent", RuntimeLogLevel.None),
            ("error", RuntimeLogLevel.Error), ("warn", RuntimeLogLevel.Warn), ("warning", RuntimeLogLevel.Warn),
            ("info", RuntimeLogLevel.Info), ("default", RuntimeLogLevel.Info),
            ("debug", RuntimeLogLevel.Debug), ("verbose", RuntimeLogLevel.Debug),
            ("trace", RuntimeLogLevel.Trace), ("all", RuntimeLogLevel.Trace)
        }
        for (alias, level) in aliases { Assert.Equal(level, RuntimeLogLevels.Parse(alias)) }
        using let dir = TestTempDirectory("logging-options")
        let data = WrapperArgumentTests.PrivateDataDirectory(dir)
        let (config, error, level) = LaunchArguments.Parse([]string{"--data-dir", data, "--log-dir="})
        Assert.Null(error)
        Assert.Null(config!!.LogDirectory)
        Assert.Equal(RuntimeLogLevel.Info, RuntimeLogLevels.Resolve(level))
        Assert.Equal(RuntimeLogLevel.Error, RuntimeLogLevels.Resolve(level, "error"))
        Assert.Equal(RuntimeLogLevel.Warn, RuntimeLogLevels.Resolve(RuntimeLogLevel.Warn, "debug"))

        let clock = ManualTimeProvider()
        let logger = NewProcess().Logging
        let env = LogEnv("true")
        Assert.False(logger.TryConfigureFile(data, nil, false, env, clock, out _))
        Assert.False(Directory.Exists(Path.Combine(data, "logs")))
        logger.SetCeiling(RuntimeLogLevel.None)
        Assert.False(logger.TryConfigureFile(data, nil, true, env, clock, out _))
        Assert.False(Directory.Exists(Path.Combine(data, "logs")))
        logger.SetCeiling(RuntimeLogLevel.Info)
        Assert.True(logger.TryConfigureFile(data, nil, true, env, clock, out let daemonFile))
        Assert.False(logger.TryConfigureFile(data, nil, true, env, clock, out _))
        Finish(daemonFile.StopAsync())
    }

    @Fact
    public async func FileDebugDoesNotRaiseTheProcessCeilingAndSpanSessionIdsDoNotRoute() Task {
        using let dir = TestTempDirectory("logging-levels")
        let data = WrapperArgumentTests.PrivateDataDirectory(dir)
        let clock = ManualTimeProvider()
        let process = NewProcess()
        let logger = process.Logging
        let (_, error, level) = LaunchArguments.Parse([]string{"--data-dir", data, "--log-level", "warn"})
        Assert.Null(error)
        logger.SetCeiling(RuntimeLogLevels.Resolve(level))
        using let stderr = StringWriter()
        Assert.True(logger.TryRegisterStderr(stderr))
        Assert.True(logger.TryConfigureFile(data, nil, false, LogEnv("1", debug: "1"), clock, out let file))
        Assert.True(logger.TryRegisterHostSink())
        await using let engine = process.OpenEngine(LaunchConfiguration(), clock: clock, captureHostLogs: true)
        using let session = engine.OpenSession(CancellationToken.None)
        using let span = Activity("test scope").AddTag("session_id", session.PublicId).Start()
        logger.Write(RuntimeLogLevel.Debug, "test", "file debug", engine: engine)
        logger.Write(RuntimeLogLevel.Warn, "test", "scope is process only", engine: engine)
        Assert.False(engine.HostEvents.LogRecords!!.TryRead(out _))
        logger.SetCeiling(RuntimeLogLevel.Info)
        logger.Write(RuntimeLogLevel.Info, "test", "ceiling changed", engine: engine)
        await file.StopAsync().WaitAsync(watchdog)
        await logger.StopStderrAsync().WaitAsync(watchdog)
        Assert.Contains("[DEBUG] file debug", File.ReadAllText(file.ActivePath))
        Assert.Contains("[WARNING] scope is process only", stderr.ToString())
        Assert.Contains("[INFO] ceiling changed", stderr.ToString())
        Assert.DoesNotContain("file debug", stderr.ToString())
        Assert.False(engine.HostEvents.LogRecords!!.TryRead(out _))
    }

    @Theory
    @InlineData("file")
    @InlineData("stderr")
    @InlineData("host")
    public async func EverySinkPassesTheRegisteredSecretAndProxyCanary(sink string) Task {
        using let dir = TestTempDirectory("logging-canary")
        let clock = ManualTimeProvider(DateTimeOffset.UnixEpoch.AddMilliseconds(10))
        let process = NewProcess()
        let logger = process.Logging
        using let stderr = StringWriter()
        var file ProcessFileLogSink? = nil
        if sink == "file" {
            Assert.True(logger.TryConfigureFile(dir.Path, nil, false, LogEnv("1"), clock, out file))
        } else if sink == "stderr" {
            Assert.True(logger.TryRegisterStderr(stderr))
            Assert.False(logger.TryRegisterStderr(TextWriter.Null))
        } else {
            Assert.True(logger.TryRegisterHostSink())
            Assert.False(logger.TryRegisterHostSink())
        }

        await using let engine = process.OpenEngine(LaunchConfiguration(), clock: clock, captureHostLogs: sink == "host")
        // This sink test needs a live session, but not a competing session-start publication.
        using let session = engine.OpenSession(CancellationToken.None, suppressStart: true)
        using let overlap = process.Redaction.Register("overlap-pass@overlap-host")
        RedactionCanary.AssertSink(process.Redaction, secret -> {
            let value = JsonEncodedText.Encode(secret).ToString()
            let id = JsonEncodedText.Encode(session.PublicId).ToString()
            let fields = JsonElement.Parse("{\"session_id\":\"$id\",\"agent_id\":\"$value\"," +
                "\"session_event\":false,\"session_message\":\"$value\",\"session_persist\":true,\"$value\":\"$value\"," +
                "\"proxyUrl\":\"known-canary@known.example\",\"ALL_PROXY\":\"all-field-canary@all.example\"," +
                "\"FTP_PROXY\":\"[\\\"ftp-field-canary@ftp.example\\\",[\\\"nested-array-canary@nested-array.example\\\"]]\"," +
                "\"HTTPS_PROXY\":\"//u:scheme-relative-canary@relative.example\"," +
                "\"HTTP_PROXY\":\"\\\"decoded-canary@nested.example\\\"\"," +
                "\"detail\":\"alice:HTTP_PROXY=opaque@field-proxy.example:123\"," +
                "\"https://u:overlap-pass@overlap-host.field\":\"overlap key\"}")
            logger.Write(RuntimeLogLevel.Info, "test " + secret,
                "value " + secret + " proxy https://user:pw-canary@proxy.example:123" +
                " bare user:bare-canary@proxy.example:123 quote https://u'ser:quote-canary@proxy.example:123" +
                " username user-canary@user.example:123 equals left-canary=right-canary:pw@extra@equals.example:123" +
                " HTTP_PROXY=assignment-canary@proxy https://outer.example/?https_proxy=http://u:query-canary@query.example&q=keep" +
                " HTTP_PROXY=http://u:apostrophe'canary@apostrophe.example" +
                " HTTPS_PROXY=http://u:semicolon;canary@semicolon.example" +
                " FTP_PROXY='http://u:quoted&canary@quoted.example'" +
                " ALL_PROXY='http://u'&fallback-canary@fallback.example" +
                " HTTP_PROXY='unset';https://proxy.example" +
                " HTTP_PROXY='unset';https://after-assignment-canary@proxy.example" +
                " HTTP_PROXY='http://unset';https://after-authority-canary@proxy.example" +
                " FTP_PROXY=http://u:amp&comma,canary@punctuation.example" +
                " alice:HTTP_PROXY=opaque@proxy.example:123" +
                " @example.test:3128/path@other.test" +
                " overlap https://u:overlap-pass@overlap-host.message", fields, engine)
            var output string
            if file != nil {
                Finish(file.StopAsync())
                output = File.ReadAllText(file.ActivePath)
                Assert.StartsWith("1970-01-01T00:00:00.0100000+00:00 [INFO]", output)
            } else if sink == "stderr" {
                Finish(logger.StopStderrAsync())
                output = stderr.ToString()
            } else {
                Assert.True(engine.HostEvents.LogRecords!!.TryRead(out let record))
                Assert.Equal("log", record.Kind)
                Assert.Equal(session.PublicId, record.Scope.SessionId)
                Assert.Equal("session", record.Scope.Type)
                let payload = record.Payload
                Assert.Equal(session.PublicId, payload.GetProperty("sessionId").GetString())
                Assert.Equal("info", payload.GetProperty("level").GetString())
                Assert.Equal("test ******", payload.GetProperty("target").GetString())
                Assert.Equal(10, payload.GetProperty("timestampMs").GetInt64())
                Assert.Equal("******", payload.GetProperty("agentId").GetString())
                Assert.Equal("******", payload.GetProperty("sessionMessage").GetString())
                Assert.False(payload.GetProperty("sessionEvent").GetBoolean())
                Assert.True(payload.GetProperty("sessionPersist").GetBoolean())
                Assert.Equal("******", payload.GetProperty("fields").GetProperty("******").GetString())
                output = payload.GetRawText()
            }
            Assert.Contains("value ****** proxy https://******@proxy.example:123", output)
            Assert.DoesNotContain("pw-canary", output)
            Assert.Contains("bare http://******@proxy.example:123", output)
            Assert.Contains("quote https://******@proxy.example:123", output)
            Assert.Contains("username http://******@user.example:123", output)
            Assert.Contains("equals http://******@equals.example:123", output)
            Assert.Contains("\"proxyUrl\":\"http://******@known.example\"", output)
            Assert.Contains("HTTP_PROXY=******@proxy", output)
            Assert.Contains("https://outer.example/?https_proxy=http://******@query.example", output)
            Assert.Contains("q=keep", output)
            Assert.Contains("HTTP_PROXY=http://******@apostrophe.example", output)
            Assert.Contains("HTTPS_PROXY=http://******@semicolon.example", output)
            Assert.Contains("http://******@quoted.example", output)
            Assert.Contains("http://******@fallback.example", output)
            let message = if sink == "host" { JsonElement.Parse(output).GetProperty("message").GetString()!! } else { output }
            Assert.Contains("HTTP_PROXY='unset';https://proxy.example", message)
            Assert.Contains("HTTP_PROXY='unset';https://******@proxy.example", message)
            Assert.Contains("HTTP_PROXY='http://unset';https://******@proxy.example", message)
            Assert.DoesNotContain("after-assignment-canary", message)
            Assert.DoesNotContain("after-authority-canary", message)
            Assert.Contains(" ******@proxy.example:123", message)
            Assert.Contains("******@other.test", message)
            Assert.DoesNotContain("example.test:3128/path", message)
            Assert.Contains("\"detail\":\"******@field-proxy.example:123\"", output)
            Assert.DoesNotContain("alice", output)
            Assert.DoesNotContain("opaque", output)
            Assert.Contains("FTP_PROXY=http://******@punctuation.example", output)
            Assert.Contains("\"ALL_PROXY\":\"http://******@all.example\"", output)
            Assert.Contains("http://******@ftp.example", output)
            Assert.Contains("http://******@nested-array.example", output)
            Assert.DoesNotContain("ftp-field-canary", output)
            Assert.DoesNotContain("nested-array-canary", output)
            Assert.Contains("\"HTTPS_PROXY\":\"http://******@relative.example\"", output)
            Assert.Contains("http://******@nested.example", output)
            Assert.DoesNotContain("decoded-canary", output)
            Assert.Contains("overlap https://******.message", output)
            Assert.Contains("\"https://******.field\":\"overlap key\"", output)
            Assert.DoesNotContain("overlap-host", output)
            Assert.DoesNotContain("bare-canary", output)
            Assert.DoesNotContain("quote-canary", output)
            Assert.DoesNotContain("user-canary", output)
            Assert.DoesNotContain("left-canary", output)
            Assert.DoesNotContain("right-canary", output)
            Assert.DoesNotContain("known-canary", output)
            Assert.DoesNotContain("assignment-canary", output)
            Assert.DoesNotContain("query-canary", output)
            Assert.DoesNotContain("apostrophe'canary", output)
            Assert.DoesNotContain("semicolon;canary", output)
            Assert.DoesNotContain("quoted&canary", output)
            Assert.DoesNotContain("fallback-canary", output)
            Assert.Equal(0, logger.DroppedCount)
            return output
        })
    }

    @Fact
    public async func StandaloneCleanupDrainsStderrWithoutAFileSink() Task {
        using let dir = TestTempDirectory("standalone-stderr")
        let process = NewProcess()
        using let release = ManualResetEventSlim()
        let entered = TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously)
        using let writer = ActionWriter((line string) -> {
            if line.Contains("first", StringComparison.Ordinal) {
                let _ = entered.TrySetResult()
                release.Wait()
            }
        })
        // Disable file setup independently of the launcher environment.
        let close = RuntimeCore.OpenStandaloneLogging(process, dir.Path, nil, RuntimeLogLevel.None, writer, TimeProvider.System)
        Assert.NotNull(close)
        let stop = close!!
        process.Logging.SetCeiling(RuntimeLogLevel.Info)
        process.Logging.Write(RuntimeLogLevel.Info, "test", "first")
        try {
            await entered.Task.WaitAsync(watchdog)
            process.Logging.Write(RuntimeLogLevel.Info, "test", "queued")
            let completion = stop()
            Assert.False(completion.IsCompleted)
            release.Set()
            await completion.WaitAsync(watchdog)
            Assert.Equal(2, writer.Written)
        } finally {
            release.Set()
            await process.Logging.StopStderrAsync().WaitAsync(watchdog)
        }
    }

    @Fact
    public async func FencedWarningFollowsNormalDrainWithoutJoiningIt() Task {
        let logger = NewProcess().Logging
        let normalEntered = TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously)
        let finalizerWritten = TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously)
        let lateEntered = TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously)
        let sentinel = TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously)
        using let releaseNormal = ManualResetEventSlim()
        using let releaseLate = ManualResetEventSlim()
        using let writer = ActionWriter((line string) -> {
            if line.Contains("normal record", StringComparison.Ordinal) {
                normalEntered.SetResult()
                releaseNormal.Wait()
            } else if line.Contains("finalizer record", StringComparison.Ordinal) {
                finalizerWritten.SetResult()
            } else if line.Contains("fenced warning", StringComparison.Ordinal) {
                lateEntered.SetResult()
                releaseLate.Wait()
            } else if line.Contains("sentinel", StringComparison.Ordinal) { sentinel.SetResult() }
        })
        let host = logger.OpenHostStderr(writer)
        logger.Write(RuntimeLogLevel.Info, "test", "normal record")
        try {
            await normalEntered.Task.WaitAsync(watchdog)
            host.BeginClose()
            logger.WriteFencedWarning("fenced warning", host)
            logger.Write(RuntimeLogLevel.Info, "test", "finalizer record")
            let draining = logger.FlushHostLoggingAsync(host, TimeProvider.System)
            Assert.False(draining.IsCompleted)
            Assert.False(lateEntered.Task.IsCompleted)
            releaseNormal.Set()
            await lateEntered.Task.WaitAsync(watchdog)
            Assert.True(finalizerWritten.Task.IsCompleted)
            await draining.WaitAsync(watchdog)
        } finally {
            releaseNormal.Set()
            releaseLate.Set()
            logger.QueueStartDiagnostic(writer, "sentinel")
            await sentinel.Task.WaitAsync(watchdog)
        }
    }

    @Fact
    public async func ProcessStderrStopDiscardsBothHeldAndQueuedFencedWarnings() Task {
        let logger = NewProcess().Logging
        let entered = TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously)
        let sentinel = TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously)
        using let release = ManualResetEventSlim()
        using let writer = ActionWriter((line string) -> {
            if line.Contains("in-flight warning", StringComparison.Ordinal) {
                entered.SetResult()
                release.Wait()
            } else if line.Contains("sentinel", StringComparison.Ordinal) { sentinel.SetResult() }
        })
        let owner = logger.OpenHostStderr(writer)
        let other = logger.OpenHostStderr(writer)
        owner.BeginClose()
        await logger.FlushHostLoggingAsync(owner, TimeProvider.System).WaitAsync(watchdog)
        try {
            logger.WriteFencedWarning("in-flight warning", owner)
            await entered.Task.WaitAsync(watchdog)
            logger.WriteFencedWarning("queued warning", owner)
            other.BeginClose()
            logger.WriteFencedWarning("held warning", other)

            await logger.StopStderrAsync().WaitAsync(watchdog)
            Assert.Equal(2, logger.DroppedCount)
            await logger.FlushHostLoggingAsync(other, TimeProvider.System).WaitAsync(watchdog)
            logger.WriteFencedWarning("after explicit stop", other)
            Assert.Equal(3, logger.DroppedCount)
        } finally {
            release.Set()
            logger.QueueStartDiagnostic(writer, "sentinel")
            await sentinel.Task.WaitAsync(watchdog)
        }
        Assert.Equal(2, writer.Written)
    }

    @Fact
    public async func StandaloneFileSetupDoesNotHoldTheLoggingLockDuringFilesystemWork() Task {
        using let dir = TestTempDirectory("standalone-file-setup")
        using let release = ManualResetEventSlim()
        let entered = TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously)
        let limit = TestLiveness.Watchdog
        let clock = GatedFileSetupClock(entered, release, limit + limit)
        let logger = NewProcess().Logging
        let setup = TestLiveness.RunDedicated(() -> {
            Assert.True(logger.TryConfigureFile(dir.Path, nil, false, LogEnv("1"), clock, out let file))
            return file
        })
        try {
            await entered.Task.WaitAsync(limit)
            let register = TestLiveness.RunDedicated(() -> logger.TryRegisterStderr(TextWriter.Null))
            Assert.True(await register.WaitAsync(limit))
            Assert.False(setup.IsCompleted)
        } finally {
            release.Set()
            let file = await setup.WaitAsync(limit)
            await file.StopAsync().WaitAsync(limit)
            await logger.StopStderrAsync().WaitAsync(limit)
        }
    }

    @Fact
    public async func ABlockedSinkDropsWithoutWaitingOrRetryingAndReentryIsDropped() Task {
        let logger = NewProcess().Logging
        using let release = ManualResetEventSlim()
        let entered = TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously)
        using let writer = ActionWriter((line string) -> {
            if line.Contains("blocked", StringComparison.Ordinal) {
                logger.Write(RuntimeLogLevel.Info, "test", "recursive")
                let _ = entered.TrySetResult()
                release.Wait()
            }
        })
        Assert.True(logger.TryRegisterStderr(writer))
        logger.Write(RuntimeLogLevel.Info, "test", "blocked")
        try {
            await entered.Task.WaitAsync(watchdog)
            await Task.Run(() -> {
                for var i = 0; i < 100; i++ { logger.Write(RuntimeLogLevel.Info, "test", "after") }
            }).WaitAsync(watchdog)
            Assert.Equal(37, logger.DroppedCount)
        } finally {
            release.Set()
            await logger.StopStderrAsync().WaitAsync(watchdog)
        }
        Assert.Equal(65, writer.Written)
    }

    @Fact
    public async func OrdinaryStderrRecordsLeaveRoomForADiagnostic() Task {
        let release = TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously)
        let entered = TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously)
        let warned = TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously)
        using let writer = ActionWriter((line string) -> {
            if line == "blocked\n" {
                entered.SetResult()
                release.Task.Wait()
            }
            if line == "warning\n" { warned.SetResult() }
        })
        let dispatcher = StderrDispatcher(writer)
        var drops = 0
        let sink = StderrLogSink(dispatcher, () -> { let _ = Interlocked.Increment(ref drops) })
        Assert.True(sink.TryOffer("blocked\n"))
        try {
            await entered.Task.WaitAsync(watchdog)
            let large = String('x', 2 * ProcessLogFiles.SegmentBytes / 32 - 1) + "\n"
            var accepted = 0
            while accepted < 32 && sink.TryOffer(large) { accepted++ }
            Assert.InRange(accepted, 1, 31)
            Assert.True(dispatcher.TryOffer("warning\n", () -> { let _ = Interlocked.Increment(ref drops) }))
        } finally {
            let _ = release.TrySetResult()
            await sink.StopAsync().WaitAsync(watchdog)
        }
        await warned.Task.WaitAsync(watchdog)
        Assert.Equal(0, drops)
    }

    @Fact
    public func WrapperDiagnosticsRedactSlotsBeforeEscaping() {
        RedactionCanary.AssertSink(RuntimeHost.Process.Redaction, secret -> {
            using let stderr = StringWriter()
            let _ = WrapperDiagnostic("S01-027", "error", secret + "\nhttps://user:password@proxy", 2).Report(stderr)
            let text = stderr.ToString()
            Assert.Equal("galaxy-runtime: Native runtime process file logging disabled: ******\\nhttps://******@proxy" +
                Environment.NewLine, text)
            return text
        })
    }

    @Fact
    public async func TextSinksMaskSecretsSpanningTheMessageAndFields() Task {
        using let dir = TestTempDirectory("logging-assembled")
        let clock = ManualTimeProvider(DateTimeOffset.UnixEpoch)
        let process = NewProcess()
        let logger = process.Logging
        let secret = "cross-boundary {\"key\""
        using let lease = process.Redaction.Register(secret)
        using let stderr = StringWriter()
        Assert.True(logger.TryRegisterStderr(stderr))
        Assert.True(logger.TryConfigureFile(dir.Path, nil, false, LogEnv("1"), clock, out let file))
        logger.Write(RuntimeLogLevel.Info, "test", "before cross-boundary", JsonElement.Parse("{\"key\":\"after\"}"), clock: clock)
        await file.StopAsync().WaitAsync(watchdog)
        await logger.StopStderrAsync().WaitAsync(watchdog)
        let expected = "[INFO] before ******:\"after\"}\n"
        Assert.EndsWith(expected, File.ReadAllText(file.ActivePath))
        Assert.EndsWith(expected, stderr.ToString())
        Assert.Equal(0, logger.DroppedCount)
    }

    @Fact
    public async func ProcessLogDoesNotEmitSecretsFormedByEscaping() Task {
        let process = NewProcess()
        let logger = process.Logging
        using let lease = process.Redaction.Register("escaped-log\\nsecret")
        using let stderr = StringWriter()
        Assert.True(logger.TryRegisterStderr(stderr))
        Assert.True(logger.TryRegisterHostSink())
        await using let engine = process.OpenEngine(LaunchConfiguration(), captureHostLogs: true)
        using let session = engine.OpenSession(CancellationToken.None, suppressStart: true)
        let fields = SessionFields(session.PublicId)
        let logs = engine.HostEvents.LogRecords!!
        logger.Write(RuntimeLogLevel.Info, "test", "before escaped-log\nsecret after", fields, engine)
        Assert.Equal(1, logger.DroppedCount)
        Assert.False(logs.TryRead(out _))
        let emptyAssignment = "Missing value for --password="
        logger.Write(RuntimeLogLevel.Info, "test", emptyAssignment, fields, engine)
        Assert.True(logs.TryRead(out let record))
        Assert.Equal(emptyAssignment, record.Payload.GetProperty("message").GetString())
        Assert.Equal(1, logger.DroppedCount)
        await logger.StopStderrAsync().WaitAsync(watchdog)
        Assert.Contains("[INFO] before ****** after " + fields.GetRawText() + "\n", stderr.ToString())
    }

    @Fact
    public func WrapperDiagnosticsMaskSlotsWithoutSplittingEscapes() {
        using let lease = RuntimeHost.Process.Redaction.Register("nwrapper-escape-canary\\nsecond")
        using let stderr = StringWriter()
        let _ = WrapperDiagnostic("S01-027", "error", "before\nwrapper-escape-canary\nsecond after", 2).Report(stderr)
        let prefix = "galaxy-runtime: Native runtime process file logging disabled: "
        let line = stderr.ToString()
        Assert.StartsWith(prefix, line)
        let slot = line.Substring(prefix.Length, line.Length - prefix.Length - Environment.NewLine.Length)
        using let decoded = JsonDocument.Parse("\"" + slot + "\"")
        Assert.Equal("******", decoded.RootElement.GetString())
    }

    @Fact
    public func FileRotatesAtTenMiBAndKeepsFourNewestFirst() {
        using let dir = TestTempDirectory("logging-rotation")
        let clock = ManualTimeProvider()
        let files = ProcessLogFiles(dir.Path, nil, nil, clock)
        let prefix = files.ActivePath.Substring(0, files.ActivePath.Length - 4)
        files.Append([6 * 1024 * 1024]uint8)
        files.Append([5 * 1024 * 1024]uint8)
        Assert.Equal(5 * 1024 * 1024, FileInfo(files.ActivePath).Length)
        Assert.Equal(6 * 1024 * 1024, FileInfo(prefix + ".1.log").Length)
        Assert.False(File.Exists(prefix + ".2.log"))

        // Fill segments through the same locking path as rotation.
        let segment = [ProcessLogFiles.SegmentBytes]uint8
        for var i = 0; i < 5; i++ {
            segment[0] = uint8(40 + i)
            files.Append(segment)
        }
        files.Append([]uint8{0})

        for var i = 1; i <= 4; i++ {
            using let archive = File.OpenRead("${prefix}.${i}.log")
            Assert.Equal(45 - i, archive.ReadByte())
        }
        Assert.False(File.Exists(prefix + ".5.log"))
        Assert.True(File.Exists(dir.ChildPath("logs/.galaxy-log.lock")))
    }

    @Fact
    public func HeartbeatAndRetentionUseTheInjectedClockAndOnlyCanonicalPaths() {
        using let dir = TestTempDirectory("logging-retention")
        let clock = ManualTimeProvider(DateTimeOffset.UnixEpoch.AddDays(20))
        let logDir = dir.ChildPath("custom")
        let _ = Directory.CreateDirectory(logDir)
        let currentPid = Environment.ProcessId
        let livePid = currentPid == 1234 ? 1235 : 1234
        let deadPid = currentPid == 4321 ? 4322 : 4321
        let oldDead = Seed(logDir, "process-1000-$deadPid.log", clock.GetUtcNow().AddDays(-9))
        let recentLive = Seed(logDir, "process-1001-$livePid.log", clock.GetUtcNow().AddMinutes(-30))
        let protectedSidecar = Seed(logDir, "process-1001-$livePid-ext-vendor.example.log", clock.GetUtcNow().AddDays(-9))
        let liveOrphan = Seed(logDir, "process-1002-$livePid-ext-live.log", clock.GetUtcNow().AddMinutes(-40))
        let staleOrphan = Seed(logDir, "process-1002-$livePid-ext-stale.log", clock.GetUtcNow().AddHours(-2))
        let deadOrphan = Seed(logDir, "process-1003-$deadPid-ext-dead.log", clock.GetUtcNow().AddMinutes(-40))
        let archive = Seed(logDir, "process-1001-$livePid.1.log", clock.GetUtcNow().AddMinutes(-31))
        let untouched = Seed(logDir, "keep-me.log", clock.GetUtcNow().AddDays(-15))
        for var i = 0; i < 50; i++ {
            let _ = Seed(logDir, "process-${2000 + i}-$deadPid.log", clock.GetUtcNow().AddMinutes(-20))
        }
        let logger = NewProcess().Logging
        Assert.True(logger.TryConfigureFile(dir.Path, logDir, false, LogEnv("1", inherited: "/etc/passwd"), clock,
            out let file, (pid int32) -> pid == livePid || pid == currentPid))
        Assert.Equal(logDir, Path.GetDirectoryName(file.ActivePath))
        Assert.StartsWith("process-${clock.GetUtcNow().ToUnixTimeMilliseconds()}-", Path.GetFileName(file.ActivePath))
        Finish(file.RetentionCompletion)
        Assert.False(File.Exists(oldDead))
        Assert.False(File.Exists(archive))
        Assert.True(File.Exists(recentLive))
        Assert.True(File.Exists(protectedSidecar))
        Assert.True(File.Exists(liveOrphan))
        Assert.False(File.Exists(staleOrphan))
        Assert.False(File.Exists(deadOrphan))
        Assert.True(File.Exists(untouched))
        let created = clock.GetUtcNow().UtcDateTime
        clock.Advance(TimeSpan.FromMinutes(14))
        Assert.Equal(created, File.GetLastWriteTimeUtc(file.ActivePath))
        clock.Advance(TimeSpan.FromMinutes(1))
        Assert.Equal(clock.GetUtcNow().UtcDateTime, File.GetLastWriteTimeUtc(file.ActivePath))
        Finish(file.StopAsync())

        let inherited = ProcessLogFiles(dir.Path, logDir, recentLive, clock)
        Assert.Equal(recentLive, inherited.ActivePath)
        let rotated = ProcessLogFiles(dir.Path, logDir, archive, clock)
        Assert.NotEqual(archive, rotated.ActivePath)
    }

    @Fact
    public async func RetentionCanRunOnceWithoutCreatingAProcessLog() Task {
        using let dir = TestTempDirectory("logging-retention-without-writer")
        let clock = ManualTimeProvider(DateTimeOffset.UnixEpoch.AddDays(20))
        let logDir = dir.ChildPath("logs")
        let _ = Directory.CreateDirectory(logDir)
        let old = Seed(logDir, "process-1000-4321.log", clock.GetUtcNow().AddDays(-9))
        let logger = NewProcess().Logging
        await logger.PruneOnceAsync(logDir, clock, _ -> false).WaitAsync(watchdog)
        Assert.Empty(Directory.GetFiles(logDir, "process-*.log"))
        let _ = Seed(logDir, Path.GetFileName(old), clock.GetUtcNow().AddDays(-9))
        await logger.PruneOnceAsync(logDir, clock, _ -> false).WaitAsync(watchdog)
        Assert.True(File.Exists(old))
    }

    @OsFact(TestOs.Unix, "Uses a Unix directory symlink.")
    public func RetentionSkipsADirectoryReplacedByASymlink() {
        using let dir = TestTempDirectory("logging-retention-replaced-directory")
        let clock = ManualTimeProvider(DateTimeOffset.UnixEpoch.AddDays(20))
        let logDir = dir.ChildPath("logs")
        let target = dir.ChildPath("target")
        let files = ProcessLogFiles(dir.Path, logDir, nil, clock)
        let _ = Directory.CreateDirectory(target)
        let old = Seed(target, "process-1000-4321.log", clock.GetUtcNow().AddDays(-9))
        Directory.Move(logDir, dir.ChildPath("original"))
        let _ = Directory.CreateSymbolicLink(logDir, target)

        files.Prune(_ -> false)

        Assert.Equal("old", File.ReadAllText(old))
        Assert.Single(Directory.GetFileSystemEntries(target))
    }

    @Fact
    public func RetentionStaysInTheVerifiedDirectoryWhenThePathIsSwappedBeforeTheScan() {
        using let dir = TestTempDirectory("logging-retention-swapped-directory")
        let clock = ManualTimeProvider(DateTimeOffset.UnixEpoch.AddDays(20))
        let logDir = dir.ChildPath("logs")
        let original = dir.ChildPath("original")
        let target = dir.ChildPath("target")
        let _ = Directory.CreateDirectory(logDir)
        let _ = Directory.CreateDirectory(target)
        let _ = Seed(logDir, "process-1000-4321.log", clock.GetUtcNow().AddDays(-9))
        let old = Seed(target, "process-1001-4321.log", clock.GetUtcNow().AddDays(-9))
        var swapped = false

        ProcessLogFiles.PruneDirectory(logDir, clock, _ -> false, () -> {
            try {
                Directory.Move(logDir, original)
            } catch (Exception) when OperatingSystem.IsWindows() {
                return // The pinned directory handle denies renaming it on Windows.
            }
            LinkDirectory(logDir, target)
            swapped = true
        })

        Assert.Equal("old", File.ReadAllText(old))
        Assert.Single(Directory.GetFileSystemEntries(target))
        Assert.Empty(Directory.GetFiles(if swapped { original } else { logDir }, "process-*.log"))
        Assert.True(swapped || OperatingSystem.IsWindows())
    }

    @OsFact(TestOs.Unix, "Uses an unprivileged Unix file symlink.")
    public func AppendRefusesAnActiveLogReplacedByASymlink() {
        using let dir = TestTempDirectory("logging-replaced-active-log")
        let files = ProcessLogFiles(dir.Path, nil, nil, ManualTimeProvider())
        let target = dir.ChildPath("untouched")
        File.WriteAllText(target, "unchanged")
        let written = File.GetLastWriteTimeUtc(target)
        File.Delete(files.ActivePath)
        let _ = File.CreateSymbolicLink(files.ActivePath, target)

        let _ = Assert.Throws[IOException](() -> files.Append(Encoding.UTF8.GetBytes("must not append\n")))

        Assert.Equal(target, FileInfo(files.ActivePath).LinkTarget)
        Assert.Equal("unchanged", File.ReadAllText(target))
        Assert.Equal(written, File.GetLastWriteTimeUtc(target))
    }

    @Theory
    @InlineData(true)
    @InlineData(false)
    public func OversizedBatchEndsWithTheMarkerInsideTheSegment(multibyte bool) {
        using let dir = TestTempDirectory("logging-oversize")
        let clock = ManualTimeProvider()
        let files = ProcessLogFiles(dir.Path, nil, nil, clock)
        var discarded = 0
        let sink = ProcessFileLogSink(files, clock, () -> { discarded++ })
        let marker = "\n[oversized log batch truncated]\n"
        let prefix = String('x', ProcessLogFiles.SegmentBytes - marker.Length - 1)
        let line = if multibyte { prefix + "😀" + String('x', 256) } else { String('x', ProcessLogFiles.SegmentBytes) }
        Assert.True(sink.TryOffer(line))
        Finish(sink.StopAsync())
        Assert.Equal(ProcessLogFiles.SegmentBytes - (if multibyte { 1 } else { 0 }), FileInfo(files.ActivePath).Length)
        using let stream = File.OpenRead(files.ActivePath)
        let _ = stream.Seek(-64, SeekOrigin.End)
        using let tail = StreamReader(stream)
        Assert.EndsWith(marker, tail.ReadToEnd())
        Assert.Equal(1, discarded)
    }

    @Fact
    public func ExactlyFullPrefixStillGetsAMarkerAndTheNextBatchIsWritten() {
        using let dir = TestTempDirectory("logging-boundary")
        let clock = ManualTimeProvider()
        let files = ProcessLogFiles(dir.Path, nil, nil, clock)
        let marker = "\n[oversized log batch truncated]\n"
        let truncated = TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously)
        let sink = ProcessFileLogSink(files, clock, () -> {
            clock.Advance(TimeSpan.FromMilliseconds(25))
            let _ = truncated.TrySetResult()
        })
        Assert.True(sink.TryOffer(String('x', ProcessLogFiles.SegmentBytes - marker.Length)))
        Assert.True(sink.TryOffer(String('x', marker.Length + 1)))
        Finish(truncated.Task)
        Assert.True(sink.TryOffer("later\n"))
        Finish(sink.StopAsync())
        Assert.Equal("later\n", File.ReadAllText(files.ActivePath))
        let archive = Path.ChangeExtension(files.ActivePath, ".1.log")
        Assert.Equal(ProcessLogFiles.SegmentBytes, FileInfo(archive).Length)
        using let stream = File.OpenRead(archive)
        let _ = stream.Seek(-marker.Length, SeekOrigin.End)
        using let tail = StreamReader(stream)
        Assert.Equal(marker, tail.ReadToEnd())
    }

    @Fact
    public func SecondFileWriterSurvivesStartupLockContention() {
        using let dir = TestTempDirectory("logging-lock")
        let clock = ManualTimeProvider()
        let first = ProcessLogFiles(dir.Path, nil, nil, clock)
        first.Append(Encoding.UTF8.GetBytes("first\n"))
        let logDir = Path.GetDirectoryName(first.ActivePath)!!
        using let held = FileStream(Path.Combine(logDir, ".galaxy-log.lock"), FileMode.Open, FileAccess.ReadWrite, FileShare.None)
        var waited = false
        let second = ProcessLogFiles(dir.Path, logDir, first.ActivePath, clock, _ -> {
            Assert.False(waited)
            waited = true
            held.Dispose()
        })
        Assert.True(waited)
        second.Append(Encoding.UTF8.GetBytes("second\n"))
        Assert.Equal("first\nsecond\n", File.ReadAllText(first.ActivePath))
    }

    @OsFact(TestOs.Linux, "Uses procfs to locate the log lock descriptor.")
    public func DisposingDirectoryLockUnlocksEvenWhenADuplicateRemainsOpen() {
        using let dir = TestTempDirectory("logging-lock-release")
        using let opened = ProcessLogDirectory(dir.Path)
        let lockPath = Path.Combine(dir.Path, ".galaxy-log.lock")
        using let held = opened.OpenLock()
        let canonical = CanonicalPath(lockPath)
        let descriptor = Assert.Single(Directory.GetFileSystemEntries("/proc/self/fd")
            .Where(entry -> FileInfo(entry).LinkTarget == canonical))
        let fd = DuplicateCloseOnExec(Int32.Parse(Path.GetFileName(descriptor)), 1030, 0) // F_DUPFD_CLOEXEC
        Assert.True(fd >= 0, "Could not duplicate the log lock descriptor.")
        using let duplicate = SafeFileHandle(IntPtr(fd), true)
        Assert.Throws[IOException](() -> {
            using let _ = FileStream(lockPath, FileMode.Open, FileAccess.ReadWrite, FileShare.None)
        })

        held.Dispose()
        using let acquired = FileStream(lockPath, FileMode.Open, FileAccess.ReadWrite, FileShare.None)
    }

    @Fact
    public func BackgroundAppendSurvivesAnotherWriterHoldingTheDirectoryLock() {
        using let dir = TestTempDirectory("logging-append-lock")
        let clock = ManualTimeProvider()
        let first = ProcessLogFiles(dir.Path, nil, nil, clock)
        first.Append(Encoding.UTF8.GetBytes("first\n"))
        let logDir = Path.GetDirectoryName(first.ActivePath)!!
        var held FileStream? = nil
        var waits = 0
        let second = ProcessLogFiles(dir.Path, logDir, first.ActivePath, clock, _ -> {
            waits++
            held!!.Dispose()
        })
        var dropped = 0
        let sink = ProcessFileLogSink(second, clock, () -> { dropped++ })
        Finish(sink.RetentionCompletion)
        using let lockFile = FileStream(Path.Combine(logDir, ".galaxy-log.lock"), FileMode.Open, FileAccess.ReadWrite, FileShare.None)
        held = lockFile
        Assert.True(sink.TryOffer("second\n"))
        Finish(sink.StopAsync())
        Assert.Equal(1, waits)
        Assert.Equal(0, dropped)
        Assert.Equal("first\nsecond\n", File.ReadAllText(first.ActivePath))
    }

    @Fact
    public async func HostLoggingDropsRatherThanWaitingForTheSessionGate() Task {
        let process = NewProcess()
        let logger = process.Logging
        Assert.True(logger.TryRegisterHostSink())
        await using let engine = process.OpenEngine(LaunchConfiguration(), captureHostLogs: true)
        using let session = engine.OpenSession(CancellationToken.None)
        let fields = SessionFields(session.PublicId)
        lock engine.SessionGate {
            let finished = Task.Run(() -> logger.Write(RuntimeLogLevel.Info, "test", "contended", fields, engine))
            Finish(finished)
            Assert.Equal(1, logger.DroppedCount)
            Assert.False(engine.HostEvents.LogRecords!!.TryRead(out _))
        }
    }

    @Fact
    public async func HostLogOmitsRedactedSessionBooleansAndMasksNulls() Task {
        let process = NewProcess()
        let logger = process.Logging
        using let truth = process.Redaction.Register("true")
        using let falsity = process.Redaction.Register("false")
        using let absence = process.Redaction.Register("null")
        Assert.True(logger.TryRegisterHostSink())
        await using let engine = process.OpenEngine(LaunchConfiguration(), captureHostLogs: true)
        using let session = engine.OpenSession(CancellationToken.None, suppressStart: true)
        let id = JsonEncodedText.Encode(session.PublicId).ToString()
        let fields = JsonElement.Parse("{\"session_id\":\"$id\",\"session_event\":true,\"session_persist\":false,\"optional\":null}")
        logger.Write(RuntimeLogLevel.Info, "test", "scalars", fields, engine)
        Assert.True(engine.HostEvents.LogRecords!!.TryRead(out let record))
        let payload = record.Payload
        Assert.False(payload.TryGetProperty("sessionEvent", out _))
        Assert.False(payload.TryGetProperty("sessionPersist", out _))
        let safe = payload.GetProperty("fields")
        Assert.Equal("******", safe.GetProperty("session_event").GetString())
        Assert.Equal("******", safe.GetProperty("session_persist").GetString())
        Assert.Equal("******", safe.GetProperty("optional").GetString())
    }

    @Fact
    public async func HostLogsPreserveFieldsAcrossTheDefaultJsonDepthBoundary() Task {
        let process = NewProcess()
        let logger = process.Logging
        using let lease = process.Redaction.Register("depth-canary")
        Assert.True(logger.TryRegisterHostSink())
        await using let engine = process.OpenEngine(LaunchConfiguration(), captureHostLogs: true)
        using let session = engine.OpenSession(CancellationToken.None, suppressStart: true)
        let id = JsonEncodedText.Encode(session.PublicId).ToString()
        let logs = engine.HostEvents.LogRecords!!
        for depth in []int32{64, 65} {
            let opening = String('[', depth - 1)
            let closing = String(']', depth - 1)
            let fields = JsonElement.Parse("{\"session_id\":\"$id\",\"deep\":$opening\"depth-canary\"$closing}",
                JsonDocumentOptions{MaxDepth: depth})
            logger.Write(RuntimeLogLevel.Info, "test", "nested fields", fields, engine)
            Assert.True(logs.TryRead(out let record))
            Assert.Equal(opening + "\"******\"" + closing, record.Payload.GetProperty("fields").GetProperty("deep").GetRawText())
        }
    }

    @Theory
    @InlineData(false)
    @InlineData(true)
    public async func HostLoggingBoundsAllocationsForOversizedStructuredFields(manyItems bool) Task {
        let process = NewProcess()
        let logger = process.Logging
        Assert.True(logger.TryRegisterHostSink())
        await using let engine = process.OpenEngine(LaunchConfiguration(), captureHostLogs: true)
        using let session = engine.OpenSession(CancellationToken.None, suppressStart: true)
        let id = JsonEncodedText.Encode(session.PublicId).ToString()
        let prefix = "{\"session_id\":\"$id\",\"nested\":{\"items\":["
        let suffix = "]}}"
        let small = JsonElement.Parse(prefix + "\"ok\"" + suffix)
        let body = StringBuilder()
        if manyItems {
            let item = "\"" + String('x', 1024) + "\","
            for i in 0 ... 8192 { let _ = body.Append(item) }
            let _ = body.Append("0")
        } else {
            let _ = body.Append('"').Append('x', 8 * 1024 * 1024).Append('"')
        }
        let large = JsonElement.Parse(prefix + body.ToString() + suffix)
        let logs = engine.HostEvents.LogRecords!!
        logger.Write(RuntimeLogLevel.Info, "test", "warmup", small, engine)
        Assert.True(logs.TryRead(out _))

        let before = GC.GetAllocatedBytesForCurrentThread()
        logger.Write(RuntimeLogLevel.Info, "test", "oversized fields", large, engine)
        let allocated = GC.GetAllocatedBytesForCurrentThread() - before

        Assert.InRange(allocated, 0L, 2L * 1024 * 1024)
        Assert.Equal(1, logger.DroppedCount)
        Assert.False(logs.TryRead(out _))
    }

    @Fact
    public async func HostLoggingKeepsTheRedactedFieldSizeBoundary() Task {
        let process = NewProcess()
        let logger = process.Logging
        using let lease = process.Redaction.Register("field-canary")
        Assert.True(logger.TryRegisterHostSink())
        await using let engine = process.OpenEngine(LaunchConfiguration(), captureHostLogs: true)
        using let session = engine.OpenSession(CancellationToken.None, suppressStart: true)
        let id = JsonEncodedText.Encode(session.PublicId).ToString()
        let logs = engine.HostEvents.LogRecords!!
        let target = "test"
        let message = "structured fields"
        let prefix = "{\"session_id\":\"$id\",\"nested\":{\"items\":[{\"field-canary\":\"field-canary\"},\""
        let suffix = "\"]}}"
        let empty = process.Redaction.RedactLogFields(JsonElement.Parse(prefix + suffix))
        let envelope = 512 + 6 * (target.Length + message.Length + session.PublicId.Length) + 2 * session.PublicId.Length
        let remaining = HostLogMailbox.RecordBytes - envelope - Encoding.UTF8.GetByteCount(empty.GetRawText())
        for delta in []int32{-1, 0, 1} {
            let filler = if delta != 0 { String('x', remaining + delta) } else {
                let escaped = StringBuilder(6 * remaining)
                for i in 0 ... remaining { let _ = escaped.Append("\\u0078") }
                escaped.ToString()
            }
            let fields = JsonElement.Parse(prefix + filler + suffix)
            logger.Write(RuntimeLogLevel.Info, target, message, fields, engine)
            if delta <= 0 {
                Assert.True(logs.TryRead(out let record))
                let expected = process.Redaction.RedactLogFields(fields)
                let delivered = record.Payload.GetProperty("fields")
                Assert.Equal(expected.GetRawText(), delivered.GetRawText())
                Assert.Equal("******", delivered.GetProperty("nested").GetProperty("items")[0].GetProperty("******").GetString())
                Assert.Equal(0, logger.DroppedCount)
            } else {
                Assert.False(logs.TryRead(out _))
                Assert.Equal(1, logger.DroppedCount)
            }
        }
    }

    @Fact
    public async func HostLoggingCountsOversizedAndOverBudgetRecordsAndFreesSpaceOnRead() Task {
        let process = NewProcess()
        let logger = process.Logging
        Assert.True(logger.TryRegisterHostSink())
        await using let engine = process.OpenEngine(LaunchConfiguration(), captureHostLogs: true)
        using let session = engine.OpenSession(CancellationToken.None, suppressStart: true)
        let fields = SessionFields(session.PublicId)
        let logs = engine.HostEvents.LogRecords!!
        logger.Write(RuntimeLogLevel.Info, "test", String('x', 64 * 1024), fields, engine)
        Assert.Equal(1, logger.DroppedCount)
        Assert.False(logs.TryRead(out _))
        let message = String('x', 10_000)
        var offers = 0
        while logger.DroppedCount == 1 && offers < 106 {
            logger.Write(RuntimeLogLevel.Info, "test", message, fields, engine)
            offers++
        }
        Assert.InRange(offers, 100, 105)
        Assert.Equal(2, logger.DroppedCount)
        let record = await logs.ReadAsync().AsTask().WaitAsync(watchdog)
        Assert.Equal(message, record.Payload.GetProperty("message").GetString())
        logger.Write(RuntimeLogLevel.Info, "test", message, fields, engine)
        Assert.Equal(2, logger.DroppedCount)
    }

    private func SessionFields(id string) JsonElement ->
        JsonElement.Parse("{\"session_id\":\"" + JsonEncodedText.Encode(id).ToString() + "\"}")

    private func Finish(task Task) { task.WaitAsync(watchdog).GetAwaiter().GetResult() }

    private func LinkDirectory(link string, target string) {
        if !OperatingSystem.IsWindows() {
            let _ = Directory.CreateSymbolicLink(link, target)
            return
        }
        // A junction needs no symbolic-link privilege.
        let start = ProcessStartInfo("cmd.exe")
        start.UseShellExecute = false
        start.CreateNoWindow = true
        for argument in []string{"/d", "/c", "mklink", "/J", link, target} { start.ArgumentList.Add(argument) }
        using let process = Process.Start(start)!!
        Assert.True(process.WaitForExit(watchdog))
        Assert.Equal(0, process.ExitCode)
    }

    private func Seed(dir string, name string, modified DateTimeOffset) string {
        let path = Path.Combine(dir, name)
        File.WriteAllText(path, "old")
        File.SetLastWriteTimeUtc(path, modified.UtcDateTime)
        return path
    }

    private func NewProcess() ProcessScope -> ProcessScope(FeatureRegistrationCatalog.CreateRegistry())

    private func LogEnv(enabled string, debug string? = nil, inherited string? = nil) EnvironmentKnobRegistry {
        let values = Dictionary[string, string?]()
        values.Add("GALAXY_RUNTIME_PROCESS_FILE_LOGGING", enabled)
        values.Add("GALAXY_PROCESS_LOG_FILE", inherited)
        values.Add("DEBUG", debug)
        let env = LogEnvironment(values)
        return EnvironmentKnobRegistry(env, TimeProvider.System)
    }

    private class GatedFileSetupClock(entered TaskCompletionSource, release ManualResetEventSlim, limit TimeSpan) : TimeProvider {
        public override func GetUtcNow() DateTimeOffset {
            let _ = entered.TrySetResult()
            if !release.Wait(limit) { throw TimeoutException("File setup gate did not open.") }
            return DateTimeOffset.UnixEpoch
        }
    }

    shared {
        @DllImport("libc", EntryPoint: "fcntl")
        private func DuplicateCloseOnExec(fd int32, command int32, minimum int32) int32;

        @DllImport("libc", EntryPoint: "realpath")
        private func RealPath(path string, resolved IntPtr) IntPtr;

        @DllImport("libc", EntryPoint: "free")
        private func FreeNative(pointer IntPtr);

        // procfs reports descriptor targets with every symlink resolved, so a TMPDIR behind a symlink must be resolved too.
        private func CanonicalPath(path string) string {
            let resolved = RealPath(path, IntPtr.Zero)
            Assert.True(resolved != IntPtr.Zero, "Could not resolve the log lock path.")
            try {
                return Marshal.PtrToStringUTF8(resolved)!!
            } finally {
                FreeNative(resolved)
            }
        }
    }
}

internal class LogEnvironment(entries Dictionary[string, string?]) : IEnvironmentKnobSource {
    public func Read(name string) string? -> if entries.TryGetValue(name, out let value) { value } else { nil }
    public func TakeConnectionToken() string? -> nil
}

internal class ActionWriter(write Action[string]) : TextWriter {
    internal var Written int32
    public override prop Encoding Encoding -> Encoding.UTF8
    public override func Write(line string?) {
        Written++
        write(line!!)
    }
}
