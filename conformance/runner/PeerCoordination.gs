package Galaxy.Conformance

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
    public let ResultsFilePath string
    public let ExpectedIncarnations int32
    public let RequiresLaunch bool

    private let ownedDirectory string?
    private let stateGate Object = Object()
    private var disposed int32 = 0

    public init(options PeerLaunchOptions, scenario JsonElement, dataDirectory string, peerDirectory string?) {
        PeerPath = options.PeerPath

        let incarnations = ExtractIncarnations(scenario, out let requiresLaunch)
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
        ResultsFilePath = StateFilePath + ".results.ndjson"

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
        AppendStateLine(ms.ToArray())
    }

    public func SignalEndOfScenario() {
        AppendStateLine(Encoding.UTF8.GetBytes("{\"eof\":true}\n"))
    }

    public async func VerifyAsync(hadDriverError bool, clock TimeProvider) Task[string?] {
        // Allow a brief window if a peer incarnation recorded 'started' and is finishing its exit flush.
        let started = Dictionary[int32, bool]()
        let completed = Dictionary[int32, bool]()
        let failures = List[string]()

        for attempt in 0 ... 80 {
            started.Clear()
            completed.Clear()
            failures.Clear()
            ReadResults(started, completed, failures)
            if failures.Count > 0 || completed.Count >= started.Count {
                break
            }
            if attempt < 79 {
                await Task.Delay(TimeSpan.FromMilliseconds(25), clock)
            }
        }

        if failures.Count > 0 {
            return failures[0]
        }
        for idx, _ in started {
            if !completed.ContainsKey(idx) {
                return "peer incarnation $idx terminated without completing"
            }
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

    private func ReadResults(
        started Dictionary[int32, bool],
        completed Dictionary[int32, bool],
        failures List[string]
    ) {
        if !File.Exists(ResultsFilePath) {
            return
        }
        var raw = ""
        try {
            using let stream = FileStream(ResultsFilePath, FileMode.Open, FileAccess.Read, FileShare.ReadWrite | FileShare.Delete)
            using let reader = StreamReader(stream, UTF8Encoding(false, true))
            raw = reader.ReadToEnd()
        } catch (IOException) {
            return
        }
        for line in raw.Split('\n') {
            let trimmed = line.Trim()
            if trimmed.Length == 0 {
                continue
            }
            let entry = SuiteJson.Parse(trimmed)
            let idx = entry.GetProperty("incarnation").GetInt32()
            let ev = SuiteJson.Text(entry, "event")
            if ev == "started" {
                started[idx] = true
            } else if ev == "completed" {
                completed[idx] = true
                if SuiteJson.Text(entry, "status") == "failed" {
                    let err = if entry.TryGetProperty("error", out let e) && e.ValueKind == JsonValueKind.String {
                        e.GetString()!!
                    } else {
                        "unknown peer failure"
                    }
                    failures.Add("peer incarnation $idx: $err")
                }
            }
        }
    }

    private func AppendStateLine(bytes []uint8) {
        lock stateGate {
            using let stream = FileStream(StateFilePath, FileMode.Append, FileAccess.Write, FileShare.ReadWrite)
            stream.Write(bytes, 0, bytes.Length)
            stream.Flush(true)
        }
    }

    private func ExtractIncarnations(scenario JsonElement, out requiresLaunch bool) List[JsonElement] {
        let list = List[JsonElement]()
        if !scenario.TryGetProperty("peer", out let peerEl) {
            requiresLaunch = false
            return list
        }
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
