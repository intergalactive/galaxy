package Galaxy.Base.Tests

import Galaxy.Base.Strings
import Galaxy.Base.Tools
import Galaxy.Runtime.Core
import Galaxy.Runtime.Core.Events
import Galaxy.Runtime.Tools
import Galaxy.Testing.Common
import System
import System.Collections.Concurrent
import System.Collections.Generic
import System.Diagnostics
import System.IO
import System.Linq
import System.Security.AccessControl
import System.Security.Principal
import System.Text
import System.Text.Json
import System.Threading
import System.Threading.Tasks
import Xunit

public class LargeOutputSpillTests {
    shared {
        // Mode 0600 on Linux and macOS; on Windows a protected DACL with one allow entry for the current user.
        internal func AssertPrivate(path string) {
            if OperatingSystem.IsWindows() {
                let security = FileSystemAclExtensions.GetAccessControl(FileInfo(path))
                Assert.True(security.AreAccessRulesProtected)
                let rules = security.GetAccessRules(true, true, typeof(SecurityIdentifier)).Cast[FileSystemAccessRule]().ToArray()
                let rule = Assert.Single(rules)
                Assert.Equal(WindowsIdentity.GetCurrent().User, rule.IdentityReference)
                Assert.Equal(AccessControlType.Allow, rule.AccessControlType)
            } else {
                Assert.Equal(UnixFileMode.UserRead | UnixFileMode.UserWrite, File.GetUnixFileMode(path))
            }
        }
    }

    private let warnings ConcurrentQueue[string] = ConcurrentQueue[string]()

    @Theory
    @InlineData(1023L, "1023 bytes")
    @InlineData(1536L, "1.5 KB")
    @InlineData(2097152L, "2.0 MB")
    @InlineData(6000L, "5.9 KB")
    @InlineData(1280L, "1.3 KB")
    public func SizeFormatGoldensRoundHalfAwayFromZero(bytes int64, expected string) {
        Assert.Equal(expected, LargeOutputMessage.FormatSize(bytes))
    }

    @Fact
    public async func ModelTextOverThresholdSpillsPrivatelyWithTheCatalogMessage() Task {
        using let directory = TestTempDirectory("large-output-text")
        let processor = Processor(Policy(directory.Path))
        let output = String('x', 20481)
        let shaped = await processor.ProcessAsync(TurnToolOutput("spill", "run_program", output, nil), CancellationToken.None)
        let path = Assert.Single(NativeFiles(directory.Path))
        Assert.Equal(LargeOutputMessage.Build(output, 20481L, path, "grep", "full", "Program output"), shaped.Text)
        Assert.StartsWith("Program output too large to read at once (20.0 KB). Saved to: $path\n", shaped.Text)
        Assert.EndsWith("Preview (first 500 chars):\n" + String('x', 500), shaped.Text)
        Assert.Equal(output, File.ReadAllText(path))
        AssertPrivate(path)
        Assert.Equal(String('x', 5000) + "\n\n[Truncated — full output (20.0 KB) temporarily saved to $path]", shaped.SessionLog)
        let facts = Facts(shaped)
        Assert.Equal(true, facts["galaxy.tool.large_output_written_to_file"])
        Assert.Equal(20481L, facts["galaxy.tool.large_output_original_size_bytes"])
        Assert.Equal(false, facts["galaxy.tool.large_output_json_formatted"])
        Assert.True(int64(facts["galaxy.tool.large_output_estimated_tokens"]) > 0L)
        Assert.Equal(true, facts["galaxy.tool.large_session_log_written_to_file"])

        let atThreshold = String('y', 20480)
        let kept = await processor.ProcessAsync(TurnToolOutput("kept", "lookup", atThreshold, nil), CancellationToken.None)
        Assert.Equal(atThreshold, kept.Text)
        Assert.Empty(Facts(kept))
        Assert.Single(Directory.GetFiles(directory.Path))
    }

    @Fact
    public async func JsonIsPrettyPrintedInTheFileAndSizedBeforeFormatting() Task {
        using let directory = TestTempDirectory("large-output-json")
        let processor = Processor(Policy(directory.Path) with { ThresholdBytes = 10L })
        let json = "  {\"items\":[1,2],\"name\":\"é\"}"
        let shaped = await processor.ProcessAsync(TurnToolOutput("json", "lookup", json, nil), CancellationToken.None)
        let path = Assert.Single(NativeFiles(directory.Path))
        let expected = "{\n  \"items\": [\n    1,\n    2\n  ],\n  \"name\": \"é\"\n}"
        Assert.Equal(expected, File.ReadAllText(path).Replace("\r\n", "\n"))
        let facts = Facts(shaped)
        Assert.Equal(true, facts["galaxy.tool.large_output_json_formatted"])
        Assert.Equal(int64(Encoding.UTF8.GetByteCount(json)), facts["galaxy.tool.large_output_original_size_bytes"])

        let notJson = "{not json at all"
        let _ = await processor.ProcessAsync(TurnToolOutput("text", "lookup", notJson, nil), CancellationToken.None)
        let raw = Assert.Single(NativeFiles(directory.Path).Where(file -> file != path))
        Assert.Equal(notJson, File.ReadAllText(raw))
    }

    @Fact
    public async func FailedWriteKeepsTheOriginalResultAndLogsTheFailure() Task {
        using let directory = TestTempDirectory("large-output-failed")
        let processor = Processor(Policy(Path.Combine(directory.Path, "missing")))
        let text = String('t', 30000)
        let log = String('l', 30000)
        let shaped = await processor.ProcessAsync(TurnToolOutput("failed", "lookup", text, log), CancellationToken.None)
        Assert.Equal(text, shaped.Text)
        Assert.Equal(log, shaped.SessionLog)
        Assert.Equal(2, warnings.Count)
        Assert.All(warnings, warning -> Assert.Contains("was not saved", warning))
        let facts = Facts(shaped)
        Assert.Equal(false, facts["galaxy.tool.large_output_written_to_file"])
        Assert.Equal(false, facts["galaxy.tool.large_session_log_written_to_file"])
        Assert.Empty(Directory.GetFiles(directory.Path))
    }

    @Fact
    public async func LongLogWithoutSpillUsesHeadBlankLineAndCatalogSuffix() Task {
        using let directory = TestTempDirectory("large-output-log")
        let registry = Registry()
        let processor = LargeOutputProcessor(registry, Policy(directory.Path))
        let exact = String('a', 5000)
        let unchanged = await processor.ProcessAsync(TurnToolOutput("exact", "lookup", "ok", exact), CancellationToken.None)
        Assert.Equal(exact, unchanged.SessionLog)

        let log = String('b', 6000)
        let suffix = InterfaceStrings.Format(StringKeys.S08_178, []StringSlot{StringSlot("size", "5.9 KB")})
        Assert.Equal("[Truncated — full output (5.9 KB)]", suffix)
        let shaped = await processor.ProcessAsync(TurnToolOutput("long", "lookup", "ok", log), CancellationToken.None)
        Assert.Equal(String('b', 5000) + "\n\n" + suffix, shaped.SessionLog)
        Assert.Equal("ok", shaped.Text)
        Assert.Empty(Facts(shaped))
        Assert.Empty(Directory.GetFiles(directory.Path))
        Assert.Equal(0, registry.Count())
        Assert.Null(registry.SpillSource(Path.Combine(directory.Path, "anything.txt")))

        let onlyText = await processor.ProcessAsync(TurnToolOutput("text", "lookup", String('c', 30000), log),
            CancellationToken.None)
        let path = Assert.Single(NativeFiles(directory.Path))
        Assert.Contains("Saved to: $path", onlyText.Text)
        Assert.Equal(String('b', 5000) + "\n\n" + suffix, onlyText.SessionLog)
        Assert.DoesNotContain(path, onlyText.SessionLog)
        Assert.False(Facts(onlyText).ContainsKey("galaxy.tool.large_session_log_written_to_file"))

        let disabled = LargeOutputProcessor(registry, Policy(directory.Path) with { Enabled = false })
        let off = await disabled.ProcessAsync(TurnToolOutput("off", "lookup", String('d', 30000), log), CancellationToken.None)
        Assert.Equal(String('d', 30000), off.Text)
        Assert.Equal(String('b', 5000) + "\n\n" + suffix, off.SessionLog)
        Assert.Empty(Facts(off))
        Assert.Single(Directory.GetFiles(directory.Path))
    }

    @Fact
    public func HeadNeverSplitsASurrogatePair() {
        let log = String('a', 4999) + "🙂" + String('a', 1000)
        let display = SessionLogDisplay.Format(log, int64(Encoding.UTF8.GetByteCount(log)))
        Assert.Equal(String('a', 4999) + "\n\n[Truncated — full output (5.9 KB)]", display)
        Assert.Equal(String('a', 4998) + "🙂", SessionLogDisplay.Head(String('a', 4998) + "🙂" + "tail", 5000))
        Assert.Equal("ab", SessionLogDisplay.HeadWithinBytes("ab🙂", 5L))
    }

    @Fact
    public func PreviewEndsOnAScalarBoundary() {
        let output = String('a', 499) + "🙂" + String('b', 30000)
        let message = LargeOutputMessage.Build(output, int64(Encoding.UTF8.GetByteCount(output)), "/spill.txt", "grep", "full")
        Assert.EndsWith("Preview (first 500 chars):\n" + String('a', 499), message)
        let lean = LargeOutputMessage.Build(String('a', 199) + "🙂", 204L, "/spill.txt", "grep", "lean")
        Assert.EndsWith("Preview (first 200 chars):\n" + String('a', 199), lean)
    }

    @Fact
    public async func FailedSpillWithoutASeparateLogIsWrittenOnce() Task {
        using let directory = TestTempDirectory("large-output-failed-once")
        let processor = Processor(Policy(Path.Combine(directory.Path, "missing")))
        let text = String('t', 30000)
        let shaped = await processor.ProcessAsync(TurnToolOutput("once", "lookup", text, nil), CancellationToken.None)
        Assert.Equal(text, shaped.Text)
        Assert.Null(shaped.SessionLog)
        Assert.Contains("was not saved", Assert.Single(warnings))
        Assert.Equal(false, Facts(shaped)["galaxy.tool.large_session_log_written_to_file"])
    }

    @Fact
    public async func SeparateLogSpillsEvenIfTheModelWriteFails() Task {
        using let directory = TestTempDirectory("large-output-independent-log")
        var first = true
        let registry = LargeOutputRegistry(() -> {
            if first {
                first = false
                throw IOException("Model spill failed.")
            }
            return LocalWorkspaceFiles.Instance
        }, TimeProvider.System, warnings.Enqueue, () -> false)
        let processor = LargeOutputProcessor(registry, Policy(directory.Path), hostLogByteCap: 32L)
        let text = String('m', 30000)
        let log = String('l', 30000)
        let shaped = await processor.ProcessAsync(TurnToolOutput("independent", "lookup", text, log), CancellationToken.None)

        Assert.Equal(text, shaped.Text)
        Assert.Equal("[Truncated; full output spilled]", shaped.SessionLog)
        let path = Assert.Single(Directory.GetFiles(directory.Path))
        Assert.Equal(log, File.ReadAllText(path))
        Assert.Single(warnings)
        Assert.Equal(false, Facts(shaped)["galaxy.tool.large_output_written_to_file"])
        Assert.Equal(true, Facts(shaped)["galaxy.tool.large_session_log_written_to_file"])
    }

    @Fact
    public async func EscapedLoneSurrogateSpillsVerbatimAndDoesNotBlockTheSeparateLog() Task {
        using let directory = TestTempDirectory("large-output-surrogate")
        let text = "{\"value\":\"\\uD800" + String('x', 30000) + "\"}"
        let log = String('l', 30000)
        let shaped = await Processor(Policy(directory.Path)).ProcessAsync(
            TurnToolOutput("surrogate", "lookup", text, log), CancellationToken.None)

        Assert.Contains("Saved to:", shaped.Text)
        let saved = Directory.GetFiles(directory.Path).Select(path -> File.ReadAllText(path)).ToArray()
        Assert.Equal(2, saved.Length)
        Assert.Contains(text, saved)
        Assert.Contains(log, saved)
        Assert.Equal(false, Facts(shaped)["galaxy.tool.large_output_json_formatted"])
    }

    @Theory
    @InlineData("write")
    @InlineData("flush")
    @InlineData("dispose")
    @InlineData("cancel")
    public async func AnIncompleteSpillIsDeletedAndNeverAttributed(stage string) Task {
        using let directory = TestTempDirectory("large-output-partial")
        using let cancellation = CancellationTokenSource()
        var partial string? = nil
        let fs = SpillFaultFiles(create: (path string, token CancellationToken) -> {
            partial = path
            File.WriteAllText(path, "partial")
            return ValueTask.FromResult(PrivateFile(path, FailingSpillStream(stage, cancellation)))
        })
        let registry = LargeOutputRegistry(() -> fs, TimeProvider.System, warnings.Enqueue, () -> true)
        if stage == "cancel" {
            let _ = await Assert.ThrowsAnyAsync[OperationCanceledException](async () -> {
                let _ = await registry.WriteAsync("partial", "content", Policy(directory.Path), cancellation.Token)
            })
        } else {
            Assert.Null(await registry.WriteAsync("partial", "content", Policy(directory.Path), cancellation.Token))
            Assert.Single(warnings)
        }
        Assert.NotNull(partial)
        Assert.Empty(Directory.GetFiles(directory.Path))
        Assert.Null(registry.SpillSource(partial!!))
    }

    private sealed class FailingSpillStream(stage string, cancellation CancellationTokenSource) : MemoryStream {
        public override func WriteAsync(buffer ReadOnlyMemory[uint8], token CancellationToken) ValueTask {
            if stage == "write" { throw IOException("Write failed.") }
            if stage == "cancel" { cancellation.Cancel() }
            return base.WriteAsync(buffer, token)
        }

        public override func FlushAsync(token CancellationToken) Task {
            if stage == "flush" { throw IOException("Flush failed.") }
            return base.FlushAsync(token)
        }

        public override func DisposeAsync() ValueTask {
            let disposed = base.DisposeAsync()
            if stage == "dispose" { throw IOException("Disposal failed.") }
            return disposed
        }
    }

    @Fact
    public async func SpanFactsNeverLandOnAnAmbientForeignSpan() Task {
        using let directory = TestTempDirectory("large-output-ambient")
        using let source = ActivitySource("large-output-foreign-" + Guid.NewGuid().ToString("N"))
        using let listener = ActivityListener()
        listener.ShouldListenTo = candidate -> candidate.Name == source.Name
        listener.Sample = (ref _ ActivityCreationOptions[ActivityContext]) -> ActivitySamplingResult.AllDataAndRecorded
        ActivitySource.AddActivityListener(listener)
        using let foreign = source.StartActivity("foreign")!!
        Assert.Same(foreign, Activity.Current)

        let output = Galaxy.Runtime.TurnOutputProcessor.Adapt(Processor(Policy(directory.Path)))!!
        using let occurrence = output.StartCall("ambient", "lookup")
        let spilled = await occurrence.ProcessAsync(String('x', 30000), nil, CancellationToken.None)
        Assert.Contains("Saved to:", spilled.Text)
        occurrence.RecordRead(Assert.Single(NativeFiles(directory.Path)))
        let invoker = SessionToolInvoker(AllowAllFixtureGate(), output)
        let _ = await Dispatch(invoker, ReadingBackend(), "ambient-writer", "{\"emit\":30000}")

        Assert.Same(foreign, Activity.Current)
        Assert.False(foreign.TagObjects.Any(tag -> tag.Key.StartsWith("galaxy.tool.", StringComparison.Ordinal)))
    }

    internal sealed class SpillFaultFiles(
        create Func[string, CancellationToken, ValueTask[PrivateFile]]? = nil,
        delete Func[string, CancellationToken, ValueTask]? = nil) : IWorkspaceFiles, IPrivateFileCreation {
        private let local LocalWorkspaceFiles = LocalWorkspaceFiles.Instance
        public func CreatePrivateAsync(path string, token CancellationToken) ValueTask[PrivateFile] ->
            if let fail = create { fail(path, token) } else { local.CreatePrivateAsync(path, token) }
        public func DeleteAsync(path string, token CancellationToken) ValueTask ->
            if let fail = delete { fail(path, token) } else { local.DeleteAsync(path, token) }
        public func StatAsync(path string, token CancellationToken) ValueTask[WorkspaceStat?] -> local.StatAsync(path, token)
        public func OpenReadAsync(path string, token CancellationToken) ValueTask[Stream] -> local.OpenReadAsync(path, token)
        public func OpenWriteAsync(path string, overwrite bool, token CancellationToken) ValueTask[Stream] ->
            local.OpenWriteAsync(path, overwrite, token)
        public func ListAsync(path string, token CancellationToken) ValueTask[IReadOnlyList[string]] -> local.ListAsync(path, token)
        public func RenameAsync(source string, destination string, overwrite bool, token CancellationToken) ValueTask ->
            local.RenameAsync(source, destination, overwrite, token)
        public func ReadLinkAsync(path string, token CancellationToken) ValueTask[string?] -> local.ReadLinkAsync(path, token)
        public func RealPathAsync(path string, token CancellationToken) ValueTask[string] -> local.RealPathAsync(path, token)
        public func ProbeChangeAsync(path string, token CancellationToken) ValueTask[string?] -> local.ProbeChangeAsync(path, token)
    }

    @Fact
    public async func OnlyASuccessfulLogSpillNamesItsPathAndAFailedLogWriteKeepsTheOriginal() Task {
        using let directory = TestTempDirectory("large-output-log-spill")
        let processor = Processor(Policy(directory.Path))
        let log = String('s', 30000)
        let shaped = await processor.ProcessAsync(TurnToolOutput("log", "lookup", "short", log), CancellationToken.None)
        let path = Assert.Single(NativeFiles(directory.Path))
        Assert.Equal("short", shaped.Text)
        Assert.Equal(String('s', 5000) + "\n\n[Truncated — full output (29.3 KB) temporarily saved to $path]", shaped.SessionLog)
        Assert.Equal(log, File.ReadAllText(path))
        Assert.False(Facts(shaped).ContainsKey("galaxy.tool.large_output_written_to_file"))
        Assert.Equal(true, Facts(shaped)["galaxy.tool.large_session_log_written_to_file"])

        let failing = Processor(Policy(Path.Combine(directory.Path, "missing")))
        let kept = await failing.ProcessAsync(TurnToolOutput("kept", "lookup", "short", log), CancellationToken.None)
        Assert.Equal(log, kept.SessionLog)
        Assert.DoesNotContain("[Truncated", kept.SessionLog)

        let capped = LargeOutputProcessor(Registry(), failing.Policy, hostLogByteCap: 5L)
        let cappedFailure = await capped.ProcessAsync(
            TurnToolOutput("failed-with-cap", "lookup", "short", "🙂🙂" + log), CancellationToken.None)
        Assert.Equal("🙂", cappedFailure.SessionLog)
    }

    @OsFact(TestOs.Unix, "Uses a Unix directory symbolic link.")
    public async func SpillUsesTheResolvedDestinationForDisplayReadsAndCleanup() Task {
        using let directory = TestTempDirectory("large-output-link")
        let actual = Directory.CreateDirectory(directory.ChildPath("actual")).FullName
        let _ = Directory.CreateDirectory(Path.Combine(actual, "nested"))
        let alias = directory.ChildPath("link")
        let _ = Directory.CreateSymbolicLink(alias, "actual/nested")
        let registry = Registry()
        let processor = LargeOutputProcessor(registry, Policy(alias + "/.."))
        let text = String('x', 30000)
        let shaped = await processor.ProcessAsync(TurnToolOutput("linked", "lookup", text, nil), CancellationToken.None)
        let path = Assert.Single(NativeFiles(actual))
        Assert.Contains("Saved to: $path", shaped.Text)
        Assert.EndsWith("temporarily saved to $path]", shaped.SessionLog)
        Assert.Equal(text, File.ReadAllText(path))
        Assert.Equal("linked", registry.SpillSource(path))
        Assert.Empty(Directory.GetFiles(directory.Path))

        await registry.CleanupAsync()
        Assert.False(File.Exists(path))
        Assert.Empty(warnings)
    }

    @Fact
    public func HostByteCapShortensTheHeadThenFallsBackToTheShortMarkers() {
        let log = String('h', 6000)
        let path = "/spill/1-galaxy-tool-output-0.txt"
        let spilled = "[Truncated — full output (5.9 KB) temporarily saved to $path]"
        let plain = "[Truncated — full output (5.9 KB)]"
        let spilledBytes = int64(Encoding.UTF8.GetByteCount(spilled))
        let plainBytes = int64(Encoding.UTF8.GetByteCount(plain))
        Assert.Equal(String('h', 10) + "\n\n" + spilled, SessionLogDisplay.Format(log, 6000L, path, spilledBytes + 12L))
        Assert.Equal(String('h', 10) + "\n\n" + plain, SessionLogDisplay.Format(log, 6000L, nil, plainBytes + 12L))
        Assert.Equal(spilled, SessionLogDisplay.Format(log, 6000L, path, spilledBytes))
        Assert.Equal("[Truncated; full output spilled]", SessionLogDisplay.Format(log, 6000L, path, spilledBytes - 1L))
        Assert.Equal("[Truncated", SessionLogDisplay.Format(log, 6000L, path, 10L))
        Assert.Equal(InterfaceStrings.Format(StringKeys.S08_178, 1), SessionLogDisplay.Format(log, 6000L, nil, plainBytes - 1L))
        Assert.Equal("[Truncated]", SessionLogDisplay.Format(log, 6000L, nil, 11L))
        Assert.Equal("[Trun", SessionLogDisplay.Format(log, 6000L, nil, 5L))

        let small = String('é', 100)
        Assert.Equal(small, SessionLogDisplay.Format(small, 200L, nil, 200L))
        let smallSuffix = "[Truncated — full output (200 bytes)]"
        let smallBytes = int64(Encoding.UTF8.GetByteCount(smallSuffix))
        Assert.Equal(smallSuffix, SessionLogDisplay.Format(small, 200L, nil, smallBytes))
        let headed = SessionLogDisplay.Format(small, 200L, nil, 100L)
        Assert.Equal(String('é', int32((100L - smallBytes - 2L) / 2L)) + "\n\n" + smallSuffix, headed)
        Assert.StartsWith("éé", headed)
    }

    @Fact
    public async func LeanProfileUsesAScaledThresholdAndAShortPreview() Task {
        let unset = LargeOutputConfig.Unset
        let lean = LargeOutputPolicy.Resolve(unset, unset, nil, "lean", 32768L)
        Assert.Equal(10485L, lean.ThresholdBytes)
        Assert.Equal(2048L, LargeOutputPolicy.Resolve(unset, unset, nil, "lean", 1000L).ThresholdBytes)
        Assert.Equal(20480L, LargeOutputPolicy.Resolve(unset, unset, nil, "lean", 1000000L).ThresholdBytes)
        Assert.Equal(20480L, LargeOutputPolicy.Resolve(unset, unset, nil, "full", 32768L).ThresholdBytes)
        Assert.Equal(4096L, LargeOutputPolicy.Resolve(unset, LargeOutputConfig(MaxSizeBytes: 4096L), nil, "lean", 32768L).ThresholdBytes)
        Assert.Equal(3000L, LargeOutputPolicy.Resolve(unset, unset, "3000", "lean", 32768L).ThresholdBytes)
        Assert.Equal(10485L, LargeOutputPolicy.Resolve(unset, unset, "-1", "lean", 32768L).ThresholdBytes)
        Assert.Equal(3000L, LargeOutputPolicy.Resolve(LargeOutputConfig(MaxSizeBytes: 5000L),
            LargeOutputConfig(MaxSizeBytes: 4096L), "3000", "full", 32768L).ThresholdBytes)
        Assert.Equal(5000L, LargeOutputPolicy.Resolve(LargeOutputConfig(MaxSizeBytes: 5000L),
            LargeOutputConfig(MaxSizeBytes: 4096L), "abc", "full", 32768L).ThresholdBytes)
        Assert.Equal(4096L, LargeOutputPolicy.Resolve(unset, LargeOutputConfig(MaxSizeBytes: 4096L), "0", "full", 32768L).ThresholdBytes)
        Assert.Equal(LargeOutputConfig.Unset, LargeOutputConfig.Read(JsonElement.Parse("{\"maxSizeBytes\":0}")))
        Assert.False(LargeOutputPolicy.Resolve(unset, LargeOutputConfig(Enabled: false), nil, "full", 1L).Enabled)
        Assert.True(LargeOutputPolicy.Resolve(LargeOutputConfig(Enabled: true), LargeOutputConfig(Enabled: false), nil, "full", 1L).Enabled)

        using let directory = TestTempDirectory("large-output-lean")
        let processor = Processor(lean with { OutputDir = directory.Path })
        let below = String('l', 10485)
        Assert.Equal(below, (await processor.ProcessAsync(TurnToolOutput("below", "lookup", below, nil), CancellationToken.None)).Text)
        let over = String('l', 10486)
        let shaped = await processor.ProcessAsync(TurnToolOutput("over", "lookup", over, nil), CancellationToken.None)
        Assert.EndsWith("Preview (first 200 chars):\n" + String('l', 200), shaped.Text)
        Assert.Single(Directory.GetFiles(directory.Path))
    }

    @Fact
    public async func CleanupDeletesSpillsUnlessKeepTempFilesIsSet() Task {
        using let directory = TestTempDirectory("large-output-cleanup")
        var keep = true
        let registry = LargeOutputRegistry(() -> LocalWorkspaceFiles.Instance, TimeProvider.System, warnings.Enqueue, () -> keep)
        let processor = LargeOutputProcessor(registry, Policy(directory.Path))
        let _ = await processor.ProcessAsync(TurnToolOutput("one", "lookup", String('o', 30000), nil), CancellationToken.None)
        let path = Assert.Single(NativeFiles(directory.Path))
        await registry.CleanupAsync()
        Assert.True(File.Exists(path))
        keep = false
        File.Delete(path)
        let _ = await processor.ProcessAsync(TurnToolOutput("two", "lookup", String('p', 30000), nil), CancellationToken.None)
        await registry.CleanupAsync()
        Assert.Empty(Directory.GetFiles(directory.Path))
        Assert.Equal(0, registry.Count())
        Assert.Null(registry.SpillSource(path))
        Assert.Empty(warnings)
    }

    @Fact
    public async func ReadingASpillFileRecordsTheSpillingCallOnTheExecuteToolSpan() Task {
        using let directory = TestTempDirectory("large-output-attribution")
        let prefix = Guid.NewGuid().ToString("N")
        let spans = ConcurrentQueue[Activity]()
        using let listener = ActivityListener()
        let sourceName = "galaxy-test-$prefix"
        listener.ShouldListenTo = source -> source.Name == sourceName
        listener.Sample = (ref _ ActivityCreationOptions[ActivityContext]) -> ActivitySamplingResult.AllDataAndRecorded
        listener.ActivityStopped = span -> {
            if (span.GetTagItem("gen_ai.tool.call.id") as string)?.StartsWith(prefix) == true { spans.Enqueue(span) }
        }
        ActivitySource.AddActivityListener(listener)
        let output = Galaxy.Runtime.TurnOutputProcessor.Adapt(
            LargeOutputProcessor(Registry(), Policy(directory.Path), sourceName))!!
        let invoker = SessionToolInvoker(AllowAllFixtureGate(), output)
        let backend = ReadingBackend()

        let writer = await Dispatch(invoker, backend, "$prefix-writer", "{\"emit\":30000}")
        let path = Assert.Single(NativeFiles(directory.Path))
        Assert.Contains("Saved to: $path", writer.ToolResult.TextResultForLlm)
        let _ = await Dispatch(invoker, backend, "$prefix-reader", JsonSerializer.Serialize(Dictionary[string, string]{["path"] = path}))
        let ordinary = Path.Combine(directory.Path, "plain.txt")
        File.WriteAllText(ordinary, "ordinary text")
        let _ = await Dispatch(invoker, backend, "$prefix-other", JsonSerializer.Serialize(
            Dictionary[string, string]{["path"] = ordinary}))
        let _ = await Dispatch(invoker, backend, "$prefix-mention", JsonSerializer.Serialize(
            Dictionary[string, string]{["mention"] = path}))

        let byId = spans.ToDictionary(span -> span.GetTagItem("gen_ai.tool.call.id") as string ?? "")
        Assert.Equal("execute_tool reader", byId["$prefix-reader"].DisplayName)
        Assert.Equal("$prefix-writer", byId["$prefix-reader"].GetTagItem(Galaxy.Runtime.ToolTelemetry.SpillSourceCallIdAttribute))
        Assert.Null(byId["$prefix-other"].GetTagItem(Galaxy.Runtime.ToolTelemetry.SpillSourceCallIdAttribute))
        Assert.Null(byId["$prefix-mention"].GetTagItem(Galaxy.Runtime.ToolTelemetry.SpillSourceCallIdAttribute))
        Assert.Null(byId["$prefix-writer"].GetTagItem(Galaxy.Runtime.ToolTelemetry.SpillSourceCallIdAttribute))
        Assert.Equal(true, byId["$prefix-writer"].GetTagItem("galaxy.tool.large_output_written_to_file"))
        Assert.Equal(30000L, byId["$prefix-writer"].GetTagItem("galaxy.tool.large_output_original_size_bytes"))
    }

    @Fact
    public async func OverlappingSameIdOccurrencesTagOnlyTheirOwnReadsAndSpills() Task {
        using let directory = TestTempDirectory("large-output-occurrences")
        let registry = Registry()
        let policy = Policy(directory.Path)
        let token = CancellationToken.None
        let first = (await registry.WriteAsync("first-source", "first", policy, token))!!
        let second = (await registry.WriteAsync("second-source", "second", policy, token))!!
        let sourceName = "galaxy-test-" + Guid.NewGuid().ToString("N")
        let spans = ConcurrentQueue[Activity]()
        using let listener = ActivityListener()
        listener.ShouldListenTo = source -> source.Name == sourceName
        listener.Sample = (ref _ ActivityCreationOptions[ActivityContext]) -> ActivitySamplingResult.AllDataAndRecorded
        listener.ActivityStopped = spans.Enqueue
        ActivitySource.AddActivityListener(listener)

        let output = Galaxy.Runtime.TurnOutputProcessor.Adapt(LargeOutputProcessor(registry, policy, sourceName))!!
        let invoker = SessionToolInvoker(AllowAllFixtureGate(), output)
        let firstStarted = TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously)
        let secondStarted = TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously)
        let releaseFirst = TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously)
        let releaseSecond = TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously)
        let backend = ReadingBackend(before: (size int32) -> {
            if size == 30001 {
                let _ = firstStarted.TrySetResult()
                return releaseFirst.Task.WaitAsync(TestLiveness.Watchdog)
            }
            let _ = secondStarted.TrySetResult()
            return releaseSecond.Task.WaitAsync(TestLiveness.Watchdog)
        })
        let one = Dispatch(invoker, backend, "repeated", "{\"emit\":30001,\"path\":${JsonSerializer.Serialize(first.NativePath)}}")
        await firstStarted.Task.WaitAsync(TestLiveness.Watchdog)
        let two = Dispatch(invoker, backend, "repeated", "{\"emit\":31001,\"path\":${JsonSerializer.Serialize(second.NativePath)}}")
        await secondStarted.Task.WaitAsync(TestLiveness.Watchdog)
        releaseFirst.SetResult()
        let _ = await one.WaitAsync(TestLiveness.Watchdog)
        releaseSecond.SetResult()
        let _ = await two.WaitAsync(TestLiveness.Watchdog)

        let bySource = spans.ToDictionary(span -> (span.GetTagItem("galaxy.tool.spill_source_call_id") as string) ?? "")
        Assert.Equal(2, bySource.Count)
        Assert.Equal("repeated", bySource["first-source"].GetTagItem("gen_ai.tool.call.id"))
        Assert.Equal("repeated", bySource["second-source"].GetTagItem("gen_ai.tool.call.id"))
        Assert.Equal(30001L, bySource["first-source"].GetTagItem("galaxy.tool.large_output_original_size_bytes"))
        Assert.Equal(31001L, bySource["second-source"].GetTagItem("galaxy.tool.large_output_original_size_bytes"))
    }

    @Fact
    public async func McpInlineBlocksStayVerbatimWhileTheTextSpills() Task {
        using let directory = TestTempDirectory("large-output-mcp")
        let output = Galaxy.Runtime.TurnOutputProcessor.Adapt(Processor(Policy(directory.Path)))!!
        let blocks = "[{\"type\":\"text\",\"text\":\"${String('m', 30000)}\"}]"
        let result = await Dispatch(SessionToolInvoker(AllowAllFixtureGate(), output), ReadingBackend(), "mcp",
            "{\"emit\":30000,\"contents\":$blocks}")
        Assert.StartsWith("Output too large to read at once", result.ToolResult.TextResultForLlm)
        Assert.Equal(blocks, result.ToolResult.Contents!!.GetRawText())
        Assert.Single(Directory.GetFiles(directory.Path))
    }

    @Fact
    public func RuntimeSourceNameDefaultsToGalaxy() {
        Assert.Equal("galaxy", LargeOutputProcessor.SourceName(nil))
        Assert.Equal("galaxy", LargeOutputProcessor.SourceName(" "))
        Assert.Equal("custom", LargeOutputProcessor.SourceName("custom"))
        Assert.Equal("galaxy", Processor(Policy("/")).TelemetrySourceName)
    }

    @Fact
    public async func TokenEstimateExtrapolatesAScalarSafeHeadOfTheModelText() Task {
        using let directory = TestTempDirectory("large-output-tokens")
        let processor = Processor(Policy(directory.Path))
        let head = String('a', 4095)
        let text = head + "🙂" + String('b', 30000)
        let expected = int64(decimal.Ceiling(decimal(Galaxy.Base.Tokens.O200kTokenizer.Count(head)) * decimal(text.Length) / 4095m))
        Assert.Equal(expected, processor.EstimateTokens(text))
        let shaped = await processor.ProcessAsync(TurnToolOutput("tokens", "lookup", text, nil), CancellationToken.None)
        Assert.Equal(expected, Facts(shaped)["galaxy.tool.large_output_estimated_tokens"])
        let small = "hello world"
        Assert.Equal(int64(Galaxy.Base.Tokens.O200kTokenizer.Count(small)), processor.EstimateTokens(small))
    }

    @Fact
    public async func PathSeparatorChangesOnlyThePathShownToTheModel() Task {
        using let directory = TestTempDirectory("large-output-separator")
        let separator = if Path.DirectorySeparatorChar == '/' { "\\" } else { "/" }
        let registry = Registry()
        let policy = LargeOutputPolicy.Resolve(LargeOutputConfig(OutputDir: directory.Path, PathSeparator: separator),
            LargeOutputConfig.Unset, nil, nil, 128000L)
        Assert.Null(LargeOutputPolicy.Resolve(LargeOutputConfig.Unset, LargeOutputConfig(PathSeparator: separator), nil, nil, 128000L)
            .PathSeparator)
        let shaped = await LargeOutputProcessor(registry, policy).ProcessAsync(
            TurnToolOutput("sep", "lookup", String('s', 30000), nil), CancellationToken.None)
        let native = Assert.Single(NativeFiles(directory.Path))
        let rendered = native.Replace(Path.DirectorySeparatorChar, separator[0])
        Assert.NotEqual(native, rendered)
        Assert.Contains("Saved to: $rendered\n", shaped.Text)
        Assert.DoesNotContain(native, shaped.Text)
        Assert.EndsWith("temporarily saved to $native]", shaped.SessionLog)
        Assert.Equal("sep", registry.SpillSource(native))
        Assert.Null(registry.SpillSource(rendered))
        await registry.CleanupAsync()
        Assert.False(File.Exists(native))
        Assert.Equal(0, registry.Count())
    }

    @Fact
    public func WarmResumeKeepsOmittedOverridesAndEmptyObjectRestoresDefaults() {
        Assert.Null(LargeOutputConfig.PrepareOption(JsonElement.Parse("{}")))
        Assert.Null(LargeOutputConfig.PrepareOption(JsonElement.Parse("{\"largeOutput\":null}")))
        Assert.Equal(LargeOutputConfig.Unset, LargeOutputConfig.PrepareOption(JsonElement.Parse("{\"largeOutput\":{}}")))
        Assert.Equal(LargeOutputConfig(MaxSizeBytes: 9000L),
            LargeOutputConfig.PrepareOption(JsonElement.Parse("{\"largeOutput\":{\"maxSizeBytes\":9000}}")))
    }

    @Fact
    public async func SkipLargeOutputProcessingAndProgramChildrenKeepRawResults() Task {
        using let directory = TestTempDirectory("large-output-skip")
        let output = Galaxy.Runtime.TurnOutputProcessor.Adapt(Processor(Policy(directory.Path)))!!
        let invoker = SessionToolInvoker(AllowAllFixtureGate(), output)
        let big = String('r', 30000)
        let skipped = await Dispatch(invoker, ReadingBackend(skip: true), "skip", "{\"emit\":30000}")
        Assert.Equal(big, skipped.ToolResult.TextResultForLlm)
        Assert.Null(skipped.ToolResult.SessionLog)
        let child = Galaxy.Runtime.Tools.ToolCall("child", FunctionInput("reader", "{\"emit\":30000}"), ProgramCaller("parent"))
        let raw = await invoker.DispatchAsync(child, ToolDispatchRequest(child, ToolDispatchRoute.External, JsonElement.Parse("{\"emit\":30000}"), nil),
            ReadingBackend(), CancellationToken.None)
        Assert.Equal(big, raw.ToolResult.TextResultForLlm)
        Assert.Empty(Directory.GetFiles(directory.Path))
    }

    private func Dispatch(invoker SessionToolInvoker, backend IToolDispatchBackend, id string,
                          arguments string) Task[ToolExecutionEnvelope] {
        let call = Galaxy.Runtime.Tools.ToolCall(id, FunctionInput("reader", arguments))
        return invoker.DispatchAsync(call, ToolDispatchRequest(call, ToolDispatchRoute.External, JsonElement.Parse(arguments), nil),
            backend, CancellationToken.None)
    }

    private func Registry() LargeOutputRegistry ->
        LargeOutputRegistry(() -> LocalWorkspaceFiles.Instance, TimeProvider.System, warnings.Enqueue, () -> false)

    private func NativeFiles(directory string) []string ->
        Directory.GetFiles(LocalWorkspaceFiles.Instance.RealPathAsync(directory, CancellationToken.None).Result)

    private func Processor(policy LargeOutputPolicy) LargeOutputProcessor -> LargeOutputProcessor(Registry(), policy)

    private func Policy(directory string) LargeOutputPolicy ->
        LargeOutputPolicy.Resolve(LargeOutputConfig(OutputDir: directory), LargeOutputConfig.Unset, nil, nil, 128000L)

    private func Facts(shaped TurnToolShapedOutput) Dictionary[string, object] ->
        shaped.Facts.ToDictionary(fact -> fact.Key, fact -> fact.Value)

    // A fixture reading tool: emits a large result on request, and reports each path it reads to the spill registry.
    private sealed class ReadingBackend(skip bool = false, before Func[int32, Task]? = nil) : IToolDispatchBackend {
        public func PreparePermission(request ToolDispatchRequest) ToolPermissionRequest ->
            CustomToolPermissionRequest("reader", "", request.Arguments)

        public async func DispatchAsync(request ToolDispatchRequest, token CancellationToken) Task[ToolBackendResult] {
            let arguments = request.Arguments!!
            let size = if arguments.TryGetProperty("emit", out let count) { count.GetInt32() } else { 0 }
            if let pause = before { await pause(size) }
            if arguments.TryGetProperty("path", out let path) {
                let fullPath = Path.GetFullPath(path.GetString()!!)
                using let reader = File.OpenRead(fullPath)
                let _ = reader.ReadByte()
                request.ReadObserver?.RecordRead(fullPath)
                if size == 0 { return ToolBackendResult(0L, ToolResult("read", ToolResultType.Success)) }
            }
            if arguments.TryGetProperty("mention", out let mention) {
                return ToolBackendResult(0L, ToolResult(mention.GetString()!!, ToolResultType.Success))
            }
            let text = String('r', size)
            let contents JsonElement? = if arguments.TryGetProperty("contents", out let blocks) { blocks.Clone() } else { nil }
            return ToolBackendResult(0L, ToolResult(text, ToolResultType.Success, Contents: contents, SkipLargeOutputProcessing: skip))
        }
    }
}
