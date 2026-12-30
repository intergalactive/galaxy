package Galaxy.Runtime.Core

import Galaxy.Base.Configuration
import Galaxy.Base.Strings
import Galaxy.Base.Tokens
import Galaxy.Base.Tools
import Galaxy.Runtime.Core.Events
import Galaxy.Shared
import System
import System.Buffers
import System.Collections.Generic
import System.Globalization
import System.IO
import System.Text
import System.Text.Encodings.Web
import System.Text.Json
import System.Threading
import System.Threading.Tasks

// One layer of large-output configuration; nil fields are unset. Invalid values are ignored (ADR-0199).
internal data class LargeOutputConfig(Enabled bool? = nil, MaxSizeBytes int64? = nil, OutputDir string? = nil,
                                      PathSeparator string? = nil) {
    shared {
        internal let Unset LargeOutputConfig = LargeOutputConfig()

        internal func Read(value JsonElement?) LargeOutputConfig {
            guard let config = value else { return Unset }
            if config.ValueKind != JsonValueKind.Object { return Unset }
            let enabled bool? = if config.TryGetProperty("enabled", out let flag) && (flag.ValueKind == JsonValueKind.True ||
                flag.ValueKind == JsonValueKind.False) { flag.GetBoolean() } else { nil }
            let size int64? = if config.TryGetProperty("maxSizeBytes", out let bytes) &&
                bytes.ValueKind == JsonValueKind.Number && bytes.TryGetInt64(out let parsed) && parsed > 0L { parsed } else { nil }
            let directory = if config.TryGetProperty("outputDir", out let dir) && dir.ValueKind == JsonValueKind.String &&
                Path.IsPathFullyQualified(dir.GetString()!!) { dir.GetString() } else { nil }
            let separator = if config.TryGetProperty("pathSeparator", out let sep) && sep.ValueKind == JsonValueKind.String &&
                (sep.GetString() == "/" || sep.GetString() == "\\") { sep.GetString() } else { nil }
            return LargeOutputConfig(enabled, size, directory, separator)
        }

        // The largeOutput member of session.create or session.resume options; nil when absent or null.
        internal func Option(options JsonElement) JsonElement? ->
            if options.ValueKind == JsonValueKind.Object && options.TryGetProperty("largeOutput", out let value) &&
                value.ValueKind != JsonValueKind.Null { value } else { nil }

        // Warm resume: an omitted option keeps the current overrides; a supplied object replaces them, so {} restores
        // the inherited defaults.
        internal func Resumed(current LargeOutputConfig, options JsonElement) LargeOutputConfig ->
            if let supplied = Option(options) { Read(supplied) } else { current }

        internal func FromSettings(settings SettingsSnapshot) LargeOutputConfig {
            guard let tools = settings.Get("tools") else { return Unset }
            if tools.ValueKind != JsonValueKind.Object || !tools.TryGetProperty("largeOutput", out let config) { return Unset }
            return Read(config) with { PathSeparator = nil }
        }
    }
}

// The effective spill policy for one tool batch.
internal data class LargeOutputPolicy(Enabled bool, ThresholdBytes int64, OutputDir string, PathSeparator string?,
                                      ContextProfile string, GrepToolName string) {
    shared {
        internal const DefaultThresholdBytes int64 = 20480L
        internal const LeanMinimumBytes int64 = 2048L
        internal const ThresholdKnob string = "GALAXY_LARGE_OUTPUT_THRESHOLD_BYTES"
        internal const KeepFilesKnob string = "GALAXY_KEEP_TEMP_FILES"

        // The process-wide knob, then the session option, then settings; lean applies only without any of them.
        // pathSeparator is a session option only; it changes the path shown to the model, never the file itself.
        internal func Resolve(session LargeOutputConfig, settings LargeOutputConfig, knob string?, contextProfile string?,
                              promptLimit int64, grepToolName string = "grep", tempDir string? = nil) LargeOutputPolicy {
            let profile = contextProfile ?? "full"
            let knobBytes int64? = if let raw = knob {
                if int64.TryParse(raw, NumberStyles.None, CultureInfo.InvariantCulture, out let value) && value > 0L { value } else { nil }
            } else { nil }
            let threshold = knobBytes ?? session.MaxSizeBytes ?? settings.MaxSizeBytes ??
                (if profile == "lean" { Math.Clamp(promptLimit * 32L / 100L, LeanMinimumBytes, DefaultThresholdBytes) }
                 else { DefaultThresholdBytes })
            return LargeOutputPolicy(session.Enabled ?? settings.Enabled ?? true, threshold,
                session.OutputDir ?? settings.OutputDir ?? tempDir ?? Path.GetTempPath(),
                session.PathSeparator, profile, grepToolName)
        }
    }
}

// Session-log display of 08 §7.7.1 and 07 §8.5: a scalar-safe head and the truncation suffixes.
internal shared class SessionLogDisplay {
    internal const DisplayLimit int32 = 5000
    private let Separator string = "\n\n"

    // spillPath is set only after a successful log spill; hostByteCap is a host's separate UTF-8 byte cap.
    internal func Format(log string, sizeBytes int64, spillPath string? = nil, hostByteCap int64? = nil) string {
        if spillPath == nil && log.Length <= DisplayLimit {
            if hostByteCap == nil || Encoding.UTF8.GetByteCount(log) <= hostByteCap { return log }
        }
        let size = LargeOutputMessage.FormatSize(sizeBytes)
        let suffix = if let path = spillPath { "[Truncated — full output ($size) temporarily saved to $path]" }
            else { InterfaceStrings.Format(StringKeys.S08_178, []StringSlot{StringSlot("size", size)}) }
        let head = Head(log, DisplayLimit)
        guard let cap = hostByteCap else { return head + Separator + suffix }
        let tail = Separator + suffix
        let room = cap - int64(Encoding.UTF8.GetByteCount(tail))
        if room >= 0L {
            let shortened = HeadWithinBytes(head, room)
            return if shortened.Length == 0 && int64(Encoding.UTF8.GetByteCount(suffix)) <= cap { suffix }
                else { shortened + tail }
        }
        if int64(Encoding.UTF8.GetByteCount(suffix)) <= cap { return suffix }
        let marker = if spillPath != nil { "[Truncated; full output spilled]" }
            else { InterfaceStrings.Format(StringKeys.S08_178, 1) }
        return HeadWithinBytes(marker, cap)
    }

    // The longest run of at most units UTF-16 units that ends on a scalar boundary.
    internal func Head(text string, units int32) string {
        if text.Length <= units { return text }
        let end = if units > 0 && char.IsHighSurrogate(text[units - 1]) && char.IsLowSurrogate(text[units]) { units - 1 }
            else { units }
        return text.Substring(0, end)
    }

    internal func HeadWithinBytes(text string, bytes int64) string {
        var used = 0L
        var index = 0
        while index < text.Length {
            let width = if char.IsHighSurrogate(text[index]) && index + 1 < text.Length &&
                char.IsLowSurrogate(text[index + 1]) { 2 } else { 1 }
            let size = int64(Encoding.UTF8.GetByteCount(text.AsSpan(index, width)))
            if used + size > bytes { break }
            used += size
            index += width
        }
        return text.Substring(0, index)
    }
}

internal data class LargeOutputSpillFile(NativePath string, RenderedPath string, JsonFormatted bool)

internal data class LargeOutputSpillEntry(NativePath string, CallId string)

// The root session's spill registry: attribution by call id and cleanup through the large-output hook.
internal sealed class LargeOutputRegistry(files Func[IWorkspaceFiles], clock TimeProvider, warn Action[string],
                                          keepFiles Func[bool]) {
    internal const JsonFormatLimitBytes int64 = 5L * 1024L * 1024L
    private let gate object = Object()
    private let entries Dictionary[string, LargeOutputSpillEntry] = Dictionary[string, LargeOutputSpillEntry](StringComparer.Ordinal)
    private let order List[LargeOutputSpillEntry] = List[LargeOutputSpillEntry]()
    internal let Tokens SessionTokenCounts = SessionTokenCounts()

    // The session's largeOutput option layer; see LargeOutputConfig.Resumed for warm resume.
    internal var Session LargeOutputConfig = LargeOutputConfig.Unset

    internal func SpillSource(path string) string? {
        lock gate { return if entries.TryGetValue(path, out let entry) { entry.CallId } else { nil } }
    }

    internal func Count() int32 {
        lock gate { return order.Count }
    }

    // Returns nil when the write fails; the failure is logged and the caller keeps the original output.
    internal async func WriteAsync(callId string, content string, policy LargeOutputPolicy,
                                   token CancellationToken) Task[LargeOutputSpillFile?] {
        let name = clock.GetUtcNow().ToUnixTimeMilliseconds().ToString(CultureInfo.InvariantCulture) +
            "-galaxy-tool-output-" + Guid.NewGuid().ToString("N") + ".txt"
        let native = Path.Combine(policy.OutputDir, name)
        let (body, json) = Pretty(content)
        try {
            guard let creator = files() as IPrivateFileCreation else {
                throw IOException("The session filesystem cannot create private files.")
            }
            await using let stream = await creator.CreatePrivateAsync(native, token).ConfigureAwait(false)
            await stream.WriteAsync(body, token).ConfigureAwait(false)
            await stream.FlushAsync(token).ConfigureAwait(false)
        } catch (error Exception) when (error is not OperationCanceledException) {
            warn("Large output for tool call $callId was not saved to '$native': ${error.Message}")
            return nil
        }
        let rendered = Render(native, policy.PathSeparator)
        let entry = LargeOutputSpillEntry(native, callId)
        lock gate {
            entries[native] = entry
            entries[rendered] = entry
            order.Add(entry)
        }
        return LargeOutputSpillFile(native, rendered, json)
    }

    // Deletes every spill file unless GALAXY_KEEP_TEMP_FILES=true; an entry stays until its deletion succeeds.
    internal async func CleanupAsync() Task {
        if keepFiles() { return }
        var pending = Array.Empty[LargeOutputSpillEntry]()
        lock gate { pending = order.ToArray() }
        if pending.Length == 0 { return }
        guard let target = Target() else { return }
        for entry in pending {
            try {
                await target.DeleteAsync(entry.NativePath, CancellationToken.None).ConfigureAwait(false)
            } catch (error Exception) {
                warn("Large output file '${entry.NativePath}' was not deleted: ${error.Message}")
                continue
            }
            lock gate {
                let _ = order.Remove(entry)
                let _ = entries.Remove(entry.NativePath)
                for key in List[string](entries.Keys) {
                    if Object.ReferenceEquals(entries[key], entry) { let _ = entries.Remove(key) }
                }
            }
        }
    }

    private func Target() IWorkspaceFiles? {
        try {
            return files()
        } catch (error Exception) {
            warn("Large output files were not deleted: ${error.Message}")
            return nil
        }
    }

    internal func Render(native string, separator string?) string {
        guard let wanted = separator else { return native }
        let other = if wanted == "/" { '\\' } else { '/' }
        return native.Replace(other, wanted[0])
    }

    private func Pretty(content string) ([]uint8, bool) {
        let raw = Encoding.UTF8.GetBytes(content)
        let trimmed = content.TrimStart()
        if raw.LongLength > JsonFormatLimitBytes || !(trimmed.StartsWith('{') || trimmed.StartsWith('[')) { return (raw, false) }
        try {
            using let document = JsonDocument.Parse(raw, JsonDocumentOptions{MaxDepth: JsonNesting.RuntimeLimit})
            let buffer = ArrayBufferWriter[uint8]()
            using let writer = Utf8JsonWriter(buffer, JsonWriterOptions{Indented: true, MaxDepth: JsonNesting.RuntimeLimit,
                Encoder: JavaScriptEncoder.UnsafeRelaxedJsonEscaping})
            document.WriteTo(writer)
            writer.Flush()
            return (buffer.WrittenSpan.ToArray(), true)
        } catch (JsonException) {
            return (raw, false)
        }
    }
}

// Result-shaping step 4 for one tool batch of the session.
internal sealed class LargeOutputProcessor(registry LargeOutputRegistry, policy LargeOutputPolicy,
                                           sourceName string = LargeOutputProcessor.DefaultSourceName) : ITurnToolOutputProcessor {
    shared {
        internal const DefaultSourceName string = "galaxy"
        internal const SourceNameKnob string = "GALAXY_OTEL_SOURCE_NAME"

        internal func SourceName(knob string?) string ->
            if let name = knob { if string.IsNullOrWhiteSpace(name) { DefaultSourceName } else { name.Trim() } }
            else { DefaultSourceName }
    }

    private const TokenSampleUnits int32 = 4096

    internal prop Policy LargeOutputPolicy -> policy

    public prop TelemetrySourceName string -> sourceName

    public func SpillSource(path string) string? -> registry.SpillSource(path)

    public async func ProcessAsync(output TurnToolOutput, token CancellationToken) Task[TurnToolShapedOutput] {
        let facts = List[KeyValuePair[string, object]]()
        let textBytes = int64(Encoding.UTF8.GetByteCount(output.Text))
        var text = output.Text
        var textFile LargeOutputSpillFile? = nil
        if policy.Enabled && textBytes > policy.ThresholdBytes {
            textFile = await registry.WriteAsync(output.CallId, output.Text, policy, token).ConfigureAwait(false)
            if let file = textFile {
                text = LargeOutputMessage.Build(output.Text, textBytes, file.RenderedPath, policy.GrepToolName,
                    policy.ContextProfile, if output.ToolName == "run_program" { "Program output" } else { "Output" })
            }
            Fact(facts, "galaxy.tool.large_output_written_to_file", textFile != nil)
            Fact(facts, "galaxy.tool.large_output_original_size_bytes", textBytes)
            Fact(facts, "galaxy.tool.large_output_json_formatted", textFile?.JsonFormatted ?? false)
            Fact(facts, "galaxy.tool.large_output_estimated_tokens", EstimateTokens(output.Text))
        }

        let log = output.SessionLog ?? output.Text
        let logBytes = if output.SessionLog == nil { textBytes } else { int64(Encoding.UTF8.GetByteCount(log)) }
        var display string
        if policy.Enabled && logBytes > policy.ThresholdBytes {
            // Without a separate log, the log is the model text: reuse its spill file, and never retry a failed write.
            let logFile = if output.SessionLog == nil { textFile }
                else { await registry.WriteAsync(output.CallId, log, policy, token).ConfigureAwait(false) }
            display = if let file = logFile { SessionLogDisplay.Format(log, logBytes, file.RenderedPath) } else { log }
            Fact(facts, "galaxy.tool.large_session_log_written_to_file", logFile != nil)
            Fact(facts, "galaxy.tool.large_session_log_original_size_bytes", logBytes)
            Fact(facts, "galaxy.tool.large_session_log_json_formatted", logFile?.JsonFormatted ?? false)
        } else {
            display = SessionLogDisplay.Format(log, logBytes)
        }
        let unchanged = output.SessionLog == nil && display == log && text == output.Text
        return TurnToolShapedOutput(text, if unchanged { nil } else { display }, facts)
    }

    // Counts a scalar-safe head of at most TokenSampleUnits units and scales it by the full length.
    internal func EstimateTokens(text string) int64 {
        let sample = SessionLogDisplay.Head(text, TokenSampleUnits)
        if sample.Length == 0 { return 0L }
        let tokens = registry.Tokens.Count(sample).Tokens
        return int64(decimal.Ceiling(tokens * decimal(text.Length) / decimal(sample.Length)))
    }

    private func Fact(facts List[KeyValuePair[string, object]], key string, value object) {
        facts.Add(KeyValuePair[string, object](key, value))
    }
}
