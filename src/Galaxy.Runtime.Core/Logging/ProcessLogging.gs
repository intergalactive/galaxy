package Galaxy.Runtime.Core

import Galaxy.Base.Configuration
import Galaxy.Base.IO
import Galaxy.Base.Protocol
import Galaxy.Base.Redaction
import Galaxy.Contracts
import System
import System.Globalization
import System.IO
import System.Runtime.InteropServices
import System.Text
import System.Text.Json
import System.Threading
import System.Threading.Tasks

internal data class HostLoggingSettings(Level RuntimeLogLevel, Directory string, FileLogging bool)
internal data class LiveProcessLogging(Ceiling int32, File ProcessFileLogSink?, FileDebug bool)

internal class ProcessLogging {
    private const HostEnvelopeBytes int32 = 512
    // A JSON escape can represent one UTF-16 code unit in six input bytes.
    private const HostScalarBytes int32 = 6 * HostLogMailbox.RecordBytes
    private let gate object = Object()
    private let startGate object = Object()
    private let retentionGate object = Object()
    private let redaction RedactionFilter
    private let lateStderr LateStderrAdmission
    private var stderr StderrLogSink? = nil
    private var live LiveProcessLogging = LiveProcessLogging(RuntimeLogLevels.Rank(RuntimeLogLevel.Info), nil, false)
    private var settings HostLoggingSettings? = nil
    private var retention Task? = nil
    private var captureHost int32 = 0
    private var dropped int64 = 0

    internal init(redaction RedactionFilter) {
        this.redaction = redaction
        lateStderr = LateStderrAdmission(Drop)
    }

    internal prop DroppedCount int64 -> Interlocked.Read(in dropped)
    internal func Drop() { let _ = Interlocked.Increment(ref dropped) }
    internal func SetCeiling(level RuntimeLogLevel) {
        let rank = RuntimeLogLevels.Rank(level)
        while true {
            let current = Volatile.Read(in live)
            let next = LiveProcessLogging(rank, current.File, current.FileDebug)
            if Object.ReferenceEquals(Interlocked.CompareExchange(ref live, next, current), current) { return }
        }
    }
    internal func TryRegisterHostSink() bool -> Interlocked.CompareExchange(ref captureHost, 1, 0) == 0

    internal func TryRegisterStderr(writer TextWriter) bool -> RegisterStderr(writer) != nil

    internal func TryConfigureFile(dataDirectory string, logDirectory string?, requested bool,
                                  knobs EnvironmentKnobRegistry, clock TimeProvider,
                                  out sink ProcessFileLogSink?, pidAlive Func[int32, bool]? = nil) bool {
        sink = nil
        lock startGate {
            let current = Volatile.Read(in live)
            if settings != nil || current.File != nil || current.Ceiling == 0 ||
                (!requested && !knobs.ReadRuntimeProcessFileLogging()) { return false }
            let (file, debug) = ConfigureFile(dataDirectory, logDirectory, knobs, clock, pidAlive)
            while true {
                let latest = Volatile.Read(in live)
                let next = LiveProcessLogging(latest.Ceiling, file, debug)
                if Object.ReferenceEquals(Interlocked.CompareExchange(ref live, next, latest), latest) { break }
            }
            sink = file
            return true
        }
    }

    private func ConfigureFile(dataDirectory string, logDirectory string?, knobs EnvironmentKnobRegistry,
                               clock TimeProvider, pidAlive Func[int32, bool]?) (ProcessFileLogSink, bool) {
        let debug = knobs.ReadDebug() || knobs.ReadAgentDebug()
        let files = ProcessLogFiles(dataDirectory, logDirectory, knobs.ReadProcessLogFile(), clock)
        let sink = ProcessFileLogSink(files, clock, Drop,
            () -> PruneOnceAsync(files.DirectoryPath, clock, pidAlive, files))
        return (sink, debug)
    }

    internal func PruneOnceAsync(directory string, clock TimeProvider, pidAlive Func[int32, bool]? = nil) Task ->
        PruneOnceAsync(directory, clock, pidAlive, nil)

    private func PruneOnceAsync(directory string, clock TimeProvider, pidAlive Func[int32, bool]?, files ProcessLogFiles?) Task {
        lock retentionGate {
            if let existing = retention { return existing }
            let probe = pidAlive ?? ((pid int32) -> ProcessLogFiles.IsProcessAlive(pid))
            let run Action = () -> {
                if files != nil { files.Prune(probe) }
                else { ProcessLogFiles.PruneDirectory(directory, clock, probe) }
            }
            let started = HostEventWorkers.Start(() -> Task.Run(run))
            retention = started
            return started
        }
    }

    internal func CommitHostLogging(request HostLoggingSettings, dataDirectory string, knobs EnvironmentKnobRegistry,
                                    clock TimeProvider) (HostLoggingSettings, Exception?, bool) {
        lock startGate {
            if let published = settings { return (published, nil, false) }
            var failure Exception? = nil
            let current = Volatile.Read(in live)
            var file = current.File
            var debug = current.FileDebug
            if request.FileLogging {
                try {
                    if file != nil { throw InvalidOperationException("The process file logger is already configured.") }
                    let (opened, fileDebug) = ConfigureFile(dataDirectory, request.Directory, knobs, clock, nil)
                    file = opened
                    debug = fileDebug
                } catch (error Exception) {
                    failure = error
                }
            }
            let effective = HostLoggingSettings(request.Level, request.Directory, request.FileLogging && failure == nil)
            Volatile.Write(ref live, LiveProcessLogging(RuntimeLogLevels.Rank(effective.Level), file, debug))
            settings = effective
            return (effective, failure, true)
        }
    }

    internal func RegisterStderr(writer TextWriter) StderrLogSink? {
        lock gate {
            if stderr != nil { return nil }
            let sink = StderrLogSink(StderrDispatcher.ForWriter(writer), Drop)
            Volatile.Write(ref stderr, sink)
            return sink
        }
    }

    internal func OpenHostStderr(writer TextWriter) HostStderrDestination ->
        HostStderrDestination(StderrDispatcher.ForWriter(writer), RegisterStderr(writer), lateStderr, Drop)

    internal func QueueStartDiagnostic(writer TextWriter, warning string) {
        try {
            let text = redaction.RedactRegistered(warning + Environment.NewLine)
            let line = if text.EndsWith('\n') { text } else { text + Environment.NewLine }
            if !StderrDispatcher.ForWriter(writer).TryOffer(line, Drop) { Drop() }
        } catch (Exception) {
            Drop()
        }
    }

    internal func StopStderrAsync() Task {
        lateStderr.Stop()
        if let sink = Volatile.Read(in stderr) { return sink.StopAsync() }
        return Task.CompletedTask
    }

    internal func FlushHostLoggingAsync(hostStderr HostStderrDestination?, clock TimeProvider) Task {
        let currentFile = Volatile.Read(in live).File
        let draining = hostStderr?.Retire() ?? Task.CompletedTask
        let ownedStderr = hostStderr?.Owner
        if ownedStderr == nil {
            if currentFile == nil { return Task.CompletedTask }
            return currentFile.FlushAsync()
        }
        // A blocked caller-owned writer must not hold host shutdown indefinitely.
        let stopping = draining.WaitAsync(Limits.ServerShutdownTimeout, clock)
        let stderrCompletion = ReleaseStderrAsync(stopping, ownedStderr)
        if currentFile == nil { return stderrCompletion }
        let fileCompletion = currentFile.FlushAsync()
        return Task.WhenAll(stderrCompletion, fileCompletion)
    }

    private async func ReleaseStderrAsync(completion Task, sink StderrLogSink) Task {
        try {
            await completion.ConfigureAwait(false)
        } finally {
            lock gate {
                if Object.ReferenceEquals(sink, stderr) { Volatile.Write(ref stderr, nil) }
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

    internal func WriteFencedWarning(message string, destination HostStderrDestination?, clock TimeProvider? = nil) ->
        WriteCore(RuntimeLogLevel.Warn, "Galaxy.Runtime.Core.ServerShutdown", message, emptyFields, nil, clock, destination)

    internal func Write(level RuntimeLogLevel, target string, message string = "", fields JsonElement = default(JsonElement),
                        engine EngineScope? = nil, clock TimeProvider? = nil) ->
        WriteCore(level, target, message, fields, engine, clock, nil)

    private func WriteCore(level RuntimeLogLevel, target string, message string, fields JsonElement,
                          engine EngineScope?, clock TimeProvider?, fencedHost HostStderrDestination?) {
        try {
            let rank = RuntimeLogLevels.Rank(level)
            let current = Volatile.Read(in live)
            let global = current.Ceiling
            if rank == 0 || global == 0 { return }
            let fileSink = current.File
            let fileEnabled = fileSink != nil && rank <= (if current.FileDebug { RuntimeLogLevels.Rank(RuntimeLogLevel.Debug) } else { global })
            if !fileEnabled && rank > global { return }
            if StderrDispatcher.InCallback {
                Drop()
                return
            }

            let eventFields = if fields.ValueKind == JsonValueKind.Object { fields } else { emptyFields }
            let sameEngine = engine != nil && Object.ReferenceEquals(engine.Process.Logging, this)
            let bridgeCandidate = rank <= global && sameEngine && BoolField(eventFields, "session_event") == true
            let processSink = if rank <= global { Volatile.Read(in stderr) } else { nil }
            let fencedSink = if rank <= global { fencedHost } else { nil }
            let hasStderr = processSink != nil || fencedSink != nil
            let hostOnly = !hasStderr && !fileEnabled && !bridgeCandidate
            let sessionId = TextField(eventFields, "session_id", if hostOnly { HostScalarBytes } else { Int32.MaxValue })
            let bridge = bridgeCandidate && sessionId != nil
            let host = if rank <= global && sessionId != nil && Volatile.Read(in captureHost) != 0 &&
                sameEngine { engine!!.HostEvents } else { nil }
            if host == nil && !hasStderr && !fileEnabled && !bridge {
                Drop()
                return
            }
            let time = (clock ?? engine?.Clock ?? TimeProvider.System).GetUtcNow()
            let name = levelNames[rank]
            let safeMessage = redaction.RedactLogText(message)
            var safeFields = emptyFields
            if eventFields.GetPropertyCount() != 0 {
                if !hostOnly {
                    safeFields = redaction.RedactLogFields(eventFields)
                } else if !redaction.TryRedactLogFields(eventFields, HostLogMailbox.RecordBytes - HostEnvelopeBytes,
                    HostScalarBytes, out safeFields) {
                    Drop()
                    return
                }
            }
            let sessionEvent = BoolField(safeFields, "session_event")
            let sessionMessage = SafeText(TextField(eventFields, "session_message"))
            let sessionPersist = BoolField(safeFields, "session_persist")
            let agentId = SafeText(TextField(eventFields, "agent_id"))
            if bridge && sessionEvent == true && !engine!!.TryBridgeSessionLog(sessionId!!,
                SessionLogNotice(level, sessionMessage ?? "", agentId, sessionPersist == true)) { Drop() }
            if hasStderr || fileEnabled {
                let escaped = OneLine(safeMessage)
                let text = if escaped == safeMessage { escaped } else { redaction.Redact(escaped) }
                let suffix = if safeFields.GetPropertyCount() == 0 { "" } else { " " + safeFields.GetRawText() }
                let masked = redaction.RedactRegistered("${time.ToString("O", CultureInfo.InvariantCulture)} [${categories[rank]}] $text$suffix\n")
                let line = if masked.EndsWith('\n') { masked } else { masked + "\n" }
                if let sink = fencedSink {
                    if !sink.TryOfferFenced(line, processSink) { Drop() }
                } else if processSink != nil && !processSink.TryOffer(line) { Drop() }
                if fileEnabled && !fileSink!!.TryOffer(line) { Drop() }
            }
            if host != nil {
                let record = RuntimeLogRecord{
                    Level: RuntimeLogRecordLevel(name), Target: redaction.RedactLogText(target), Message: safeMessage,
                    Fields: safeFields, TimestampMs: time.ToUnixTimeMilliseconds(), SessionId: SafeText(sessionId),
                    AgentId: agentId, SessionEvent: sessionEvent, SessionMessage: sessionMessage, SessionPersist: sessionPersist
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
        let envelope = HostEnvelopeBytes + 6 * chars + 2 * (record.SessionId?.Length ?? 0)
        return envelope <= HostLogMailbox.RecordBytes &&
            Encoding.UTF8.GetByteCount(record.Fields.GetRawText()) <= HostLogMailbox.RecordBytes - envelope
    }

    shared {
        private let emptyFields JsonElement = JsonElement.Parse("{}")
        private let levelNames []string = []string{"none", "error", "warn", "info", "debug", "trace"}
        private let categories []string = []string{"LOG", "ERROR", "WARNING", "INFO", "DEBUG", "DEBUG"}

        private func TextField(fields JsonElement, name string, maxRawBytes int32 = Int32.MaxValue) string? {
            if fields.TryGetProperty(name, out let field) && field.ValueKind == JsonValueKind.String &&
                (maxRawBytes == Int32.MaxValue || JsonMarshal.GetRawUtf8Value(field).Length <= maxRawBytes) {
                return field.GetString()
            }
            return nil
        }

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
