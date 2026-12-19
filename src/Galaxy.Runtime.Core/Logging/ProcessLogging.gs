package Galaxy.Runtime.Core

import Galaxy.Base.Configuration
import Galaxy.Base.IO
import Galaxy.Base.Redaction
import Galaxy.Contracts
import System
import System.Globalization
import System.IO
import System.Text
import System.Text.Json
import System.Threading
import System.Threading.Channels
import System.Threading.Tasks

internal class StagedHostLogging(level RuntimeLogLevel? = nil) {
    internal let Level RuntimeLogLevel? = level
    internal let FileActivation TaskCompletionSource[bool] = TaskCompletionSource[bool](TaskCreationOptions.RunContinuationsAsynchronously)
    internal var Stderr StderrLogSink? = nil
    internal var File ProcessFileLogSink? = nil
    internal var FileDebug bool = false
}

internal class ProcessLogging {
    private let gate object = Object()
    private let redaction RedactionFilter
    private let inSink AsyncLocal[bool] = AsyncLocal[bool]()
    private var stderr StderrLogSink? = nil
    private var file ProcessFileLogSink? = nil
    private var pendingStderr StagedHostLogging? = nil
    private var pendingFile StagedHostLogging? = nil
    private var fileDebug bool = false
    private var captureHost int32 = 0
    private var ceiling int32 = RuntimeLogLevels.Rank(RuntimeLogLevel.Info)
    private var dropped int64 = 0

    internal init(redaction RedactionFilter) { this.redaction = redaction }

    internal prop DroppedCount int64 -> Interlocked.Read(in dropped)
    internal func Drop() { let _ = Interlocked.Increment(ref dropped) }
    internal func SetCeiling(level RuntimeLogLevel) { Volatile.Write(ref ceiling, RuntimeLogLevels.Rank(level)) }
    internal func TryRegisterHostSink() bool -> Interlocked.CompareExchange(ref captureHost, 1, 0) == 0

    internal func TryRegisterStderr(writer TextWriter) bool {
        let staged = StagedHostLogging()
        if !TryStageStderr(staged, writer) { return false }
        PublishHostLogging(staged)
        return true
    }

    internal func TryConfigureFile(dataDirectory string, logDirectory string?, requested bool,
                                  knobs EnvironmentKnobRegistry, clock TimeProvider,
                                  out sink ProcessFileLogSink?, pidAlive Func[int32, bool]? = nil) bool {
        sink = nil
        if Volatile.Read(in ceiling) == 0 || (!requested && !knobs.ReadRuntimeProcessFileLogging()) { return false }
        let staged = StagedHostLogging()
        if !TryStageFile(staged, dataDirectory, logDirectory, knobs, clock, createDirectory: true, pidAlive: pidAlive) { return false }
        PublishHostLogging(staged)
        sink = staged.File
        return true
    }

    internal func StopStderrAsync() Task {
        if let sink = Volatile.Read(in stderr) { return sink.StopAsync() }
        return Task.CompletedTask
    }

    internal func TryStageStderr(staged StagedHostLogging, writer TextWriter) bool {
        lock gate {
            if stderr != nil || pendingStderr != nil { return false }
            pendingStderr = staged
        }
        try {
            staged.Stderr = StderrLogSink(writer, inSink, Drop)
            return true
        } catch (Exception) {
            lock gate { pendingStderr = nil }
            rethrow
        }
    }

    internal func EnqueueStartupWarning(staged StagedHostLogging, warning string) {
        let sink = staged.Stderr ?? Volatile.Read(in stderr)
        let text = redaction.RedactRegistered(warning + Environment.NewLine)
        let line = if text.EndsWith('\n') { text } else { text + Environment.NewLine }
        if sink == nil || !sink.TryOffer(line) { Drop() }
    }

    internal func TryStageFile(staged StagedHostLogging, dataDirectory string, logDirectory string?,
                               knobs EnvironmentKnobRegistry, clock TimeProvider, createDirectory bool,
                               pidAlive Func[int32, bool]? = nil) bool {
        lock gate {
            if file != nil || pendingFile != nil { return false }
            pendingFile = staged
        }
        try {
            staged.FileDebug = knobs.ReadDebug() || knobs.ReadAgentDebug()
            let files = ProcessLogFiles(dataDirectory, logDirectory, knobs.ReadProcessLogFile(), clock, createDirectory: createDirectory)
            staged.File = ProcessFileLogSink(files, clock, Drop, pidAlive ?? (pid -> ProcessLogFiles.IsProcessAlive(pid)),
                staged.FileActivation.Task)
            return true
        } catch (Exception) {
            lock gate { pendingFile = nil }
            rethrow
        }
    }

    internal func PublishHostLogging(staged StagedHostLogging) {
        lock gate {
            if Object.ReferenceEquals(pendingStderr, staged) {
                Volatile.Write(ref stderr, staged.Stderr)
                pendingStderr = nil
            }
            if Object.ReferenceEquals(pendingFile, staged) {
                fileDebug = staged.FileDebug
                Volatile.Write(ref file, staged.File)
                pendingFile = nil
            }
            if let level = staged.Level { SetCeiling(level) }
        }
        let _ = staged.FileActivation.TrySetResult(true)
    }

    internal func AbortHostLoggingAsync(staged StagedHostLogging) Task {
        // A retry can reserve immediately without waiting for the warning queue to drain.
        lock gate {
            if Object.ReferenceEquals(pendingStderr, staged) { pendingStderr = nil }
            if Object.ReferenceEquals(pendingFile, staged) { pendingFile = nil }
        }
        let _ = staged.FileActivation.TrySetResult(false)
        return StopStagedSinksAsync(staged)
    }

    internal func StopHostLoggingAsync(staged StagedHostLogging) Task {
        let completion = StopStagedSinksAsync(staged)
        return ReleaseHostSinksAsync(completion, staged)
    }

    private func StopStagedSinksAsync(staged StagedHostLogging) Task {
        let stderrCompletion = if let sink = staged.Stderr { sink.StopAsync() } else { Task.CompletedTask }
        return if let sink = staged.File { Task.WhenAll(stderrCompletion, sink.StopAsync()) } else { stderrCompletion }
    }

    private async func ReleaseHostSinksAsync(completion Task, staged StagedHostLogging) Task {
        try {
            await completion.ConfigureAwait(false)
        } finally {
            lock gate {
                if Object.ReferenceEquals(staged.Stderr, stderr) { Volatile.Write(ref stderr, nil) }
                if Object.ReferenceEquals(staged.File, file) { Volatile.Write(ref file, nil) }
            }
        }
    }

    internal func ReportDeliveryError(target string, error Exception, clock TimeProvider) {
        try {
            let kind = JsonEncodedText.Encode(error.GetType().Name).ToString()
            Write(RuntimeLogLevel.Error, target, "Delivery failed.", JsonElement.Parse("{\"errorType\":\"$kind\"}"), clock: clock)
        } catch (Exception) {
            Drop()
        }
    }

    internal func Write(level RuntimeLogLevel, target string, message string = "", fields JsonElement = default(JsonElement),
                        engine EngineScope? = nil, clock TimeProvider? = nil) {
        try {
            let rank = RuntimeLogLevels.Rank(level)
            let global = Volatile.Read(in ceiling)
            if rank == 0 || global == 0 { return }
            let fileSink = Volatile.Read(in file)
            let fileEnabled = fileSink != nil && rank <= (if fileDebug { RuntimeLogLevels.Rank(RuntimeLogLevel.Debug) } else { global })
            if !fileEnabled && rank > global { return }
            if inSink.Value {
                Drop()
                return
            }

            let eventFields = if fields.ValueKind == JsonValueKind.Object { fields } else { emptyFields }
            let sessionId = TextField(eventFields, "session_id")
            let processSink = if rank <= global { Volatile.Read(in stderr) } else { nil }
            let host = if rank <= global && sessionId != nil && Volatile.Read(in captureHost) != 0 &&
                engine != nil && Object.ReferenceEquals(engine.Process.Logging, this) { engine.HostEvents } else { nil }
            if host == nil && processSink == nil && !fileEnabled {
                Drop()
                return
            }
            let time = (clock ?? engine?.Clock ?? TimeProvider.System).GetUtcNow()
            let name = levelNames[rank]
            let safeMessage = redaction.RedactLogText(message)
            let safeFields = if eventFields.GetPropertyCount() == 0 { emptyFields } else { redaction.RedactLogFields(eventFields) }
            if processSink != nil || fileEnabled {
                let escaped = OneLine(safeMessage)
                let text = if escaped == safeMessage { escaped } else { redaction.Redact(escaped) }
                let suffix = if safeFields.GetPropertyCount() == 0 { "" } else { " " + safeFields.GetRawText() }
                let masked = redaction.RedactRegistered("${time.ToString("O", CultureInfo.InvariantCulture)} [${categories[rank]}] $text$suffix\n")
                let line = if masked.EndsWith('\n') { masked } else { masked + "\n" }
                if processSink != nil && !processSink.TryOffer(line) { Drop() }
                if fileEnabled && !fileSink!!.TryOffer(line) { Drop() }
            }
            if host != nil {
                let record = RuntimeLogRecord{
                    Level: RuntimeLogRecordLevel(name), Target: redaction.RedactLogText(target), Message: safeMessage,
                    Fields: safeFields, TimestampMs: time.ToUnixTimeMilliseconds(), SessionId: SafeText(sessionId),
                    AgentId: SafeText(TextField(eventFields, "agent_id")),
                    SessionEvent: BoolField(safeFields, "session_event"),
                    SessionMessage: SafeText(TextField(eventFields, "session_message")),
                    SessionPersist: BoolField(safeFields, "session_persist")
                }
                if !FitsHostRecord(record) {
                    Drop()
                    return
                }
                let payload = JsonSerializer.SerializeToUtf8Bytes(record, RpcJsonContext.Default.RuntimeLogRecord)
                if redaction.HasRegisteredMatch(Encoding.UTF8.GetString(payload)) ||
                    !host.TryPublishRuntimeLog(sessionId!!, record.SessionId!!, payload) { Drop() }
            }
        } catch (Exception) {
            Drop()
        }
    }

    private func SafeText(value string?) string? -> if value == nil { nil } else { redaction.RedactLogText(value) }

    private func FitsHostRecord(record RuntimeLogRecord) bool {
        // JSON can escape any UTF-16 code unit as six ASCII bytes. The field
        // object is already redacted JSON, and the schema's fixed overhead
        // (including the timestamp) fits in 512 bytes.
        let chars = int64(record.Target.Length) + record.Message.Length + (record.SessionId?.Length ?? 0) +
            (record.AgentId?.Length ?? 0) + (record.SessionMessage?.Length ?? 0)
        let envelope = 512 + 6 * chars + 2 * (record.SessionId?.Length ?? 0)
        return envelope <= HostLogMailbox.RecordBytes &&
            Encoding.UTF8.GetByteCount(record.Fields.GetRawText()) <= HostLogMailbox.RecordBytes - envelope
    }

    shared {
        private let emptyFields JsonElement = JsonElement.Parse("{}")
        private let levelNames []string = []string{"none", "error", "warn", "info", "debug", "trace"}
        private let categories []string = []string{"LOG", "ERROR", "WARNING", "INFO", "DEBUG", "DEBUG"}

        private func TextField(fields JsonElement, name string) string? ->
            if fields.TryGetProperty(name, out let field) && field.ValueKind == JsonValueKind.String { field.GetString() } else { nil }

        private func BoolField(fields JsonElement, name string) bool? {
            if fields.TryGetProperty(name, out let field) {
                if field.ValueKind == JsonValueKind.True { return true }
                if field.ValueKind == JsonValueKind.False { return false }
            }
            return nil
        }

        private func OneLine(text string) string -> text.Replace("\r", "\\r").Replace("\n", "\\n")
            .Replace("\u0085", "\\u0085").Replace("\u2028", "\\u2028").Replace("\u2029", "\\u2029")
    }
}

internal class StderrLogSink {
    private let queue Channel[string] = Channel.CreateBounded[string](BoundedChannelOptions(64))
    private let writer TextWriter
    private let inSink AsyncLocal[bool]
    private let dropped Action
    private let worker Task
    private var queuedChars int64

    internal init(writer TextWriter, inSink AsyncLocal[bool], dropped Action) {
        this.writer = writer
        this.inSink = inSink
        this.dropped = dropped
        worker = HostEventWorkers.Start(() -> Task.Run(DrainAsync))
    }

    internal func TryOffer(line string) bool {
        let size = int64(line.Length)
        if Interlocked.Add(ref queuedChars, size) <= 2 * ProcessLogFiles.SegmentBytes && queue.Writer.TryWrite(line) {
            return true
        }
        let _ = Interlocked.Add(ref queuedChars, -size)
        return false
    }

    internal func StopAsync() Task {
        let _ = queue.Writer.TryComplete()
        return worker
    }

    private async func DrainAsync() Task {
        while await queue.Reader.WaitToReadAsync().ConfigureAwait(false) {
            while queue.Reader.TryRead(out let line) {
                let _ = Interlocked.Add(ref queuedChars, -int64(line.Length))
                try {
                    inSink.Value = true
                    writer.Write(line)
                    writer.Flush()
                } catch (Exception) {
                    dropped()
                } finally {
                    inSink.Value = false
                }
            }
        }
    }
}
