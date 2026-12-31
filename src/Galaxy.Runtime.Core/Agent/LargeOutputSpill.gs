package Galaxy.Runtime.Core

import Galaxy.Base.Configuration
import Galaxy.Base.Protocol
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
            let enabled bool? = if PersistenceJson.TryGetMember(config, "enabled", out let flag) && (flag.ValueKind == JsonValueKind.True ||
                flag.ValueKind == JsonValueKind.False) { flag.GetBoolean() } else { nil }
            let size int64? = if PersistenceJson.TryGetMember(config, "maxSizeBytes", out let bytes) &&
                bytes.ValueKind == JsonValueKind.Number && bytes.TryGetInt64(out let parsed) && parsed > 0L { parsed } else { nil }
            let directory = ReadString(config, "outputDir")
            let separator = ReadString(config, "pathSeparator")
            return LargeOutputConfig(enabled, size,
                if directory != nil && Path.IsPathFullyQualified(directory) { directory } else { nil },
                if separator is "/" or "\\" { separator } else { nil })
        }

        private func ReadString(config JsonElement, field string) string? {
            if !PersistenceJson.TryGetMember(config, field, out let value) || value.ValueKind != JsonValueKind.String {
                return nil
            }
            try { return value.GetString() }
            catch (InvalidOperationException) { throw SessionCreate.Invalid("$field must be a valid string.") }
        }

        // Warm resume: an omitted option keeps the current overrides; a supplied object replaces them, so {} restores
        // the inherited defaults.
        internal func PrepareOption(options JsonElement?,
                                    rawOptions ReadOnlyMemory[uint8] = default(ReadOnlyMemory[uint8])) LargeOutputConfig? {
            guard let supplied = options else { return nil }
            if supplied.ValueKind != JsonValueKind.Object || !supplied.TryGetProperty("largeOutput", out let value) ||
                value.ValueKind == JsonValueKind.Null { return nil }
            if rawOptions.IsEmpty || value.ValueKind != JsonValueKind.Object { return Read(value) }
            // Framing repairs unpaired escapes for general JSON handling. Validate this option against its original strings.
            using let original = JsonDocument.Parse(rawOptions, JsonDocumentOptions{MaxDepth: Limits.MaxJsonNestingDepth})
            return Read(original.RootElement.GetProperty("largeOutput"))
        }

        internal func FromSettings(settings SettingsSnapshot) LargeOutputConfig {
            guard let tools = settings.Get("tools") else { return Unset }
            if !PersistenceJson.TryGetMember(tools, "largeOutput", out let config) { return Unset }
            let configured = settings.ConfiguredTools
            let threshold = if PersistenceJson.TryGetMember(configured, "largeOutput", out let supplied) {
                Read(supplied).MaxSizeBytes
            } else { nil }
            return Read(config) with { MaxSizeBytes = threshold, PathSeparator = nil }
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
        let cap = hostByteCap ?? int64.MaxValue
        if cap <= 0L { return "" }
        if spillPath == nil && log.Length <= DisplayLimit {
            if sizeBytes <= cap { return log }
        }
        let size = LargeOutputMessage.FormatSize(sizeBytes)
        let suffix = if let path = spillPath { "[Truncated — full output ($size) temporarily saved to $path]" }
            else { InterfaceStrings.Format(StringKeys.S08_178, []StringSlot{StringSlot("size", size)}) }
        let head = Head(log, DisplayLimit)
        if hostByteCap == nil { return head + Separator + suffix }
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

internal data class LargeOutputSpillFile(NativePath string, JsonFormatted bool)

internal data class LargeOutputSpillEntry(NativePath string, CallId string, Target IWorkspaceFiles)

// Deletion retries retain only the filesystem and path, never a session or attribution.
internal sealed class LargeOutputCleanup(warnRetry Action[string]) {
    private data class Deletion(Target IWorkspaceFiles, Path string)
    private let gate object = Object()
    private let pending List[Deletion] = List[Deletion]()

    internal func DeleteAsync(target IWorkspaceFiles, path string, warn Action[string]) Task ->
        TryDeleteAsync(Deletion(target, path), warn)

    internal async func RetryAsync() Task {
        var batch = Array.Empty[Deletion]()
        lock gate {
            if pending.Count == 0 { return }
            batch = pending.ToArray()
            pending.Clear()
        }
        for entry in batch { await TryDeleteAsync(entry, warnRetry).ConfigureAwait(false) }
    }

    private async func TryDeleteAsync(entry Deletion, warn Action[string]) Task {
        try {
            await entry.Target.DeleteAsync(entry.Path, CancellationToken.None).ConfigureAwait(false)
        } catch (FileNotFoundException) {
        } catch (DirectoryNotFoundException) {
        } catch (error Exception) {
            lock gate { pending.Add(entry) }
            warn("Large output file '${entry.Path}' was not deleted: ${error.Message}")
        }
    }
}

// The root session's spill registry: attribution by call id and cleanup through the large-output hook.
internal sealed class LargeOutputRegistry(files Func[IWorkspaceFiles], clock TimeProvider, warn Action[string],
                                          keepFiles Func[bool], cleanup LargeOutputCleanup? = nil) {
    internal const JsonFormatLimitBytes int64 = 5L * 1024L * 1024L
    private let gate object = Object()
    private let entries Dictionary[string, LargeOutputSpillEntry] = Dictionary[string, LargeOutputSpillEntry](StringComparer.Ordinal)
    private let order List[LargeOutputSpillEntry] = List[LargeOutputSpillEntry]()
    private let deletions LargeOutputCleanup = cleanup ?? LargeOutputCleanup(warn)
    internal let Tokens SessionTokenCounts = SessionTokenCounts()

    // The session's largeOutput option layer; warm resume updates it only when the option is supplied.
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
        var native = policy.OutputDir
        var owned IWorkspaceFiles? = nil
        var formatted = false
        try {
            let name = clock.GetUtcNow().ToUnixTimeMilliseconds().ToString(CultureInfo.InvariantCulture) +
                "-galaxy-tool-output-" + Guid.NewGuid().ToString("N") + ".txt"
            native = Path.Combine(policy.OutputDir, name)
            let (body, json) = Pretty(content)
            formatted = json
            let target = files()
            guard let creator = target as IPrivateFileCreation else {
                throw IOException("The session filesystem cannot create private files.")
            }
            {
                let file = await creator.CreatePrivateAsync(native, token).ConfigureAwait(false)
                native = file.NativePath
                owned = target
                await using let handle = file.Stream
                await handle.WriteAsync(body, token).ConfigureAwait(false)
                await handle.FlushAsync(token).ConfigureAwait(false)
            }
            token.ThrowIfCancellationRequested()
        } catch (error Exception) {
            if let target = owned { await deletions.DeleteAsync(target, native, warn).ConfigureAwait(false) }
            if error is OperationCanceledException { rethrow }
            token.ThrowIfCancellationRequested()
            warn("Large output for tool call $callId was not saved to '$native': ${error.Message}")
            return nil
        }
        let entry = LargeOutputSpillEntry(native, callId, owned)
        lock gate {
            entries[native] = entry
            order.Add(entry)
        }
        return LargeOutputSpillFile(native, formatted)
    }

    // At teardown, transfer failed deletions out of the session before the route is removed.
    internal async func CleanupAsync() Task {
        var pending = Array.Empty[LargeOutputSpillEntry]()
        lock gate {
            if order.Count == 0 || keepFiles() { return }
            pending = order.ToArray()
            order.Clear()
            entries.Clear()
        }
        for entry in pending {
            await deletions.DeleteAsync(entry.Target, entry.NativePath, warn).ConfigureAwait(false)
        }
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
        } catch (error Exception) when (error is JsonException or InvalidOperationException) {
            return (raw, false)
        }
    }
}

// Result-shaping step 4 for one tool batch of the session.
internal sealed class LargeOutputProcessor(registry LargeOutputRegistry, policy LargeOutputPolicy,
                                           sourceName string = LargeOutputProcessor.DefaultSourceName,
                                           hostLogByteCap int64? = nil) : ITurnToolOutputProcessor {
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
                text = LargeOutputMessage.Build(output.Text, textBytes, ModelPath(file.NativePath), policy.GrepToolName,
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
            display = if let file = logFile { SessionLogDisplay.Format(log, logBytes, file.NativePath, hostLogByteCap) }
                else if let cap = hostLogByteCap { SessionLogDisplay.HeadWithinBytes(log, cap) } else { log }
            Fact(facts, "galaxy.tool.large_session_log_written_to_file", logFile != nil)
            Fact(facts, "galaxy.tool.large_session_log_original_size_bytes", logBytes)
            Fact(facts, "galaxy.tool.large_session_log_json_formatted", logFile?.JsonFormatted ?? false)
        } else {
            display = SessionLogDisplay.Format(log, logBytes, hostByteCap: hostLogByteCap)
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

    private func ModelPath(native string) string {
        guard let wanted = policy.PathSeparator else { return native }
        let other = if wanted == "/" { '\\' } else { '/' }
        return native.Replace(other, wanted[0])
    }

    private func Fact(facts List[KeyValuePair[string, object]], key string, value object) {
        facts.Add(KeyValuePair[string, object](key, value))
    }
}
