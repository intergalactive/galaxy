package Galaxy.Conformance

import Galaxy.Conformance.Patterns
import System
import System.Collections.Generic
import System.IO
import System.Text
import System.Text.Json
import System.Threading
import System.Threading.Tasks

public class PeerLaunchOptions {
    public let PeerPath string
    public let SchemaBundlePath string?

    public init(peerPath string, schemaBundlePath string?) {
        PeerPath = Path.GetFullPath(peerPath)
        SchemaBundlePath = if let bundle = schemaBundlePath { Path.GetFullPath(bundle) } else { nil }
    }
}

public class PeerRunSession : IDisposable {
    public let PeerPath string
    public let PeerArgs List[string]
    public let StateFilePath string
    public let VerdictsDirectory string
    public let ExpectedIncarnations int32
    public let RequiresLaunch bool

    private let ownedDirectory string?
    private let stateGate Object = Object()
    private var disposed int32 = 0
    private var outcomesEnded bool = false

    private let observationGate Object = Object()
    private let firstObserved Dictionary[(string, string), int64] = Dictionary[(string, string), int64]()
    private var observationClock TimeProvider? = nil
    private var observationCutoff int64 = 0L
    private var observationTimer ITimer? = nil

    shared {
        public func ScenarioRequiresPeer(scenario JsonElement) bool {
            if !scenario.TryGetProperty("tier", out let tierEl) || tierEl.ValueKind != JsonValueKind.String || tierEl.GetString() != "wire" {
                return false
            }
            let _ = ExtractIncarnationsStatic(scenario, out let requiresLaunch)
            return requiresLaunch
        }

        private func ExtractIncarnationsStatic(scenario JsonElement, out requiresLaunch bool) List[JsonElement] {
            let list = List[JsonElement]()
            let peerEl = if scenario.TryGetProperty("peer", out let explicitPeer) { explicitPeer } else { SuiteJson.Parse("[]") }
            if peerEl.ValueKind == JsonValueKind.Array {
                list.Add(peerEl)
                requiresLaunch = peerEl.GetArrayLength() > 0
                return list
            }
            if peerEl.ValueKind == JsonValueKind.Object && peerEl.TryGetProperty("incarnations", out let arr) && arr.ValueKind == JsonValueKind.Array {
                for item in arr.EnumerateArray() {
                    list.Add(item)
                }
                requiresLaunch = list.Count > 1 || (list.Count == 1 && list[0].GetArrayLength() > 0)
                return list
            }
            throw InvalidDataException("scenario 'peer' must be a PeerScript array or an object with 'incarnations'")
        }
    }

    public init(options PeerLaunchOptions, scenario JsonElement, dataDirectory string, peerDirectory string? = nil) {
        PeerPath = options.PeerPath

        let incarnations = ExtractIncarnationsStatic(scenario, out let requiresLaunch)
        ExpectedIncarnations = incarnations.Count
        RequiresLaunch = requiresLaunch

        var dir = ""
        if let explicitDir = peerDirectory {
            dir = Path.GetFullPath(explicitDir)
            ownedDirectory = nil
        } else {
            let fullData = Path.GetFullPath(dataDirectory)
            let parent = Path.GetDirectoryName(fullData) ?? fullData
            dir = Path.Combine(parent, ".galaxy-peer-${Guid.NewGuid():N}")
            ownedDirectory = dir
        }

        if OperatingSystem.IsWindows() {
            let _ = Directory.CreateDirectory(dir)
        } else {
            let _ = Directory.CreateDirectory(dir, UnixFileMode.UserRead | UnixFileMode.UserWrite | UnixFileMode.UserExecute)
        }

        let scriptPath = Path.Combine(dir, "peer-script.json")
        StateFilePath = Path.Combine(dir, "peer-state.ndjson")
        VerdictsDirectory = StateFilePath + ".verdicts"

        if OperatingSystem.IsWindows() {
            let _ = Directory.CreateDirectory(VerdictsDirectory)
        } else {
            let _ = Directory.CreateDirectory(VerdictsDirectory, UnixFileMode.UserRead | UnixFileMode.UserWrite | UnixFileMode.UserExecute)
        }

        WriteIncarnationsScript(scriptPath, incarnations)
        File.WriteAllBytes(StateFilePath, Array.Empty[uint8]())

        PeerArgs = List[string]{
            "--script", scriptPath,
            "--state-file", StateFilePath
        }
        if let bundle = options.SchemaBundlePath {
            PeerArgs.Add("--schema-bundle")
            PeerArgs.Add(bundle)
        }
    }

    public func RecordStepOutcome(stepId string, outcome JsonElement) {
        using let ms = MemoryStream()
        using let writer = Utf8JsonWriter(ms, JsonWriterOptions{MaxDepth: 1100})
        writer.WriteStartObject()
        writer.WriteString("step", stepId)
        writer.WritePropertyName("outcome")
        outcome.WriteTo(writer)
        writer.WriteEndObject()
        writer.Flush()
        ms.WriteByte(10)
        lock stateGate {
            if !outcomesEnded {
                AppendStateLine(ms.ToArray())
            }
        }
    }

    public func SignalEndOfScenario() {
        lock stateGate {
            EndOutcomesLocked()
        }
    }

    private func EndOutcomesLocked() {
        if !outcomesEnded {
            AppendStateLine(Encoding.UTF8.GetBytes("{\"eof\":true}\n"))
            outcomesEnded = true
        }
    }

    internal func StartVerdictObservation(clock TimeProvider, cutoff int64) {
        lock observationGate {
            if observationClock != nil || Volatile.Read(in disposed) != 0 {
                return
            }
            observationClock = clock
            observationCutoff = cutoff
            observationTimer = clock.CreateTimer(_ -> PollVerdicts(), nil, TimeSpan.FromMilliseconds(25), Timeout.InfiniteTimeSpan)
        }
    }

    private func PollVerdicts() {
        lock observationGate {
            if observationTimer == nil || Volatile.Read(in disposed) != 0 {
                return
            }
            ObserveVerdictsLocked()
            // Rearm after the scan so slow file reads cannot queue overlapping polls.
            let _ = observationTimer!!.Change(TimeSpan.FromMilliseconds(25), Timeout.InfiniteTimeSpan)
        }
    }

    internal func StopVerdictObservation() {
        lock observationGate {
            observationTimer?.Dispose()
            observationTimer = nil
        }
    }

    private func ObserveVerdictsLocked() {
        var files []string
        try {
            files = Directory.GetFiles(VerdictsDirectory, "*.verdict.json")
        } catch (IOException) {
            return
        } catch (UnauthorizedAccessException) {
            return
        }
        for file in files {
            try {
                if let line = ReadVerdictLine(file) {
                    if !firstObserved.ContainsKey((file, line)) && IsTerminalVerdict(line) {
                        let _ = RecordObservationLocked(file, line)
                    }
                }
            } catch (IOException) {
            } catch (UnauthorizedAccessException) {
            } catch (DecoderFallbackException) {
            }
        }
    }

    private func RecordObservationLocked(file string, line string) bool {
        if let clock = observationClock {
            let key = (file, line)
            if firstObserved.TryGetValue(key, out let observed) {
                return observed > observationCutoff
            }
            let now = clock.GetTimestamp()
            firstObserved.Add(key, now)
            return now > observationCutoff
        }
        return false
    }

    internal func Verify(hadDriverError bool) string? {
        let started = Dictionary[int32, bool]()
        let completed = Dictionary[int32, bool]()
        let failures = List[string]()
        ReadVerdicts(started, completed, failures)
        return VerifyVerdicts(hadDriverError, started, completed, failures)
    }

    public async func VerifyAsync(hadDriverError bool, clock TimeProvider) Task[string?] {
        // Allow a brief window if a peer incarnation recorded 'started' and is finishing its exit verdict.
        let started = Dictionary[int32, bool]()
        let completed = Dictionary[int32, bool]()
        let failures = List[string]()

        for attempt in 0 ... 80 {
            started.Clear()
            completed.Clear()
            failures.Clear()
            ReadVerdicts(started, completed, failures)
            if completed.Count >= started.Count {
                break
            }
            if attempt < 79 {
                await Task.Delay(TimeSpan.FromMilliseconds(25), clock)
            }
        }

        return VerifyVerdicts(hadDriverError, started, completed, failures)
    }

    private func VerifyVerdicts(hadDriverError bool, started Dictionary[int32, bool],
                                completed Dictionary[int32, bool], failures List[string]) string? {
        for idx, _ in started {
            if !completed.ContainsKey(idx) {
                failures.Add("peer incarnation $idx terminated without completing")
            }
        }
        if failures.Count > 0 {
            return string.Join("; ", failures)
        }
        if !hadDriverError {
            if RequiresLaunch && completed.Count != ExpectedIncarnations {
                return "peer ran ${completed.Count} incarnation(s), expected $ExpectedIncarnations"
            }
            if !RequiresLaunch && completed.Count > 1 {
                return "peer ran ${completed.Count} incarnation(s), expected at most 1"
            }
        }
        return nil
    }

    private func ReadVerdicts(
        started Dictionary[int32, bool],
        completed Dictionary[int32, bool],
        failures List[string]
    ) {
        lock observationGate {
            ReadVerdictsLocked(started, completed, failures)
        }
    }

    private func ReadVerdictsLocked(
        started Dictionary[int32, bool],
        completed Dictionary[int32, bool],
        failures List[string]
    ) {
        if !Directory.Exists(VerdictsDirectory) {
            return
        }
        let files = Directory.GetFiles(VerdictsDirectory, "*.verdict.json")
        Array.Sort(files, StringComparer.Ordinal)
        for file in files {
            var record string? = nil
            try {
                record = ReadVerdictLine(file)
            } catch (IOException) {
                continue
            } catch (UnauthorizedAccessException) {
                continue
            } catch (DecoderFallbackException) {
                failures.Add("invalid peer verdict")
                continue
            }
            if record == nil {
                continue
            }
            let line = record
            var entry JsonElement
            try {
                entry = SuiteJson.Parse(line)
            } catch (JsonException) {
                failures.Add("invalid peer verdict")
                continue
            }
            if entry.ValueKind != JsonValueKind.Object || !entry.TryGetProperty("incarnation", out let incarnation) ||
               !ExactJsonNumber.TryGetInt32(incarnation, out let idx) || idx < -1 ||
               !entry.TryGetProperty("status", out let state) || state.ValueKind != JsonValueKind.String {
                failures.Add("invalid peer verdict")
                continue
            }
            let status = state.GetString()
            if (status != "started" && status != "ok" && status != "failed") || (idx < 0 && status != "failed") {
                failures.Add("invalid peer verdict")
                continue
            }
            if idx >= ExpectedIncarnations {
                failures.Add("peer ran an unexpected incarnation")
                continue
            }
            if idx >= 0 {
                started[idx] = true
            }
            if status == "started" {
                continue
            }
            if idx >= 0 {
                completed[idx] = true
            }
            if RecordObservationLocked(file, line) {
                failures.Add(if idx >= 0 { "peer incarnation $idx published its verdict after the scenario deadline" }
                             else { "peer startup failure was published after the scenario deadline" })
            }
            if status == "failed" {
                failures.Add(if idx >= 0 { "peer incarnation $idx: script failed" } else { "peer startup failed" })
            }
        }
    }

    // Returns the first complete newline-terminated verdict record, or nil while it is incomplete.
    private func ReadVerdictLine(file string) string? {
        using let stream = FileStream(file, FileMode.Open, FileAccess.Read, FileShare.ReadWrite | FileShare.Delete)
        using let reader = StreamReader(stream, UTF8Encoding(false, true))
        let raw = reader.ReadToEnd()
        let nl = raw.IndexOf('\n')
        if nl < 0 {
            return nil
        }
        let line = raw.Substring(0, nl).Trim()
        return if line.Length == 0 { nil } else { line }
    }

    private func IsTerminalVerdict(line string) bool {
        try {
            let entry = SuiteJson.Parse(line)
            if entry.ValueKind == JsonValueKind.Object && entry.TryGetProperty("status", out let state) &&
               state.ValueKind == JsonValueKind.String {
                let status = state.GetString()
                return status == "ok" || status == "failed"
            }
        } catch (JsonException) {
        }
        return false
    }

    private func AppendStateLine(bytes []uint8) {
        using let stream = FileStream(StateFilePath, FileMode.Append, FileAccess.Write, FileShare.ReadWrite)
        stream.Write(bytes, 0, bytes.Length)
        stream.Flush(true)
    }

    private func WriteIncarnationsScript(path string, incarnations List[JsonElement]) {
        using let ms = MemoryStream()
        using let writer = Utf8JsonWriter(ms, JsonWriterOptions{MaxDepth: 1100})
        writer.WriteStartObject()
        writer.WriteStartArray("incarnations")
        for script in incarnations {
            script.WriteTo(writer)
        }
        writer.WriteEndArray()
        writer.WriteEndObject()
        writer.Flush()
        File.WriteAllBytes(path, ms.ToArray())
    }

    public func Dispose() {
        if Interlocked.Exchange(ref disposed, 1) != 0 {
            return
        }
        StopVerdictObservation()
        if let dir = ownedDirectory {
            try {
                if Directory.Exists(dir) {
                    Directory.Delete(dir, true)
                }
            } catch (Exception) {
            }
        }
    }
}
