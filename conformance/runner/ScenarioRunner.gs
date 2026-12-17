package Galaxy.Conformance

import Galaxy.Conformance.Patterns
import System
import System.Collections.Generic
import System.IO
import System.Text.Json
import System.Threading
import System.Threading.Tasks

public class ScenarioRunner {
    private let sdk string
    private let clock TimeProvider
    private let peer PeerLaunchOptions?

    public init(sdk string) {
        this.sdk = sdk
        this.clock = TimeProvider.System
        this.peer = nil
    }

    public init(sdk string, clock TimeProvider) {
        this.sdk = sdk
        this.clock = clock
        this.peer = nil
    }

    public init(sdk string, clock TimeProvider, peer PeerLaunchOptions?) {
        this.sdk = sdk
        this.clock = clock
        this.peer = peer
    }

    public func RunAsync(scenario JsonElement, driver IDriver, dataDirectory string) Task[ScenarioResult] {
        return RunAsync(scenario, driver, dataDirectory, nil)
    }

    public async func RunAsync(scenario JsonElement, driver IDriver, dataDirectory string, peerDirectory string?) Task[ScenarioResult] {
        let start = clock.GetTimestamp()
        if peer == nil && PeerRunSession.ScenarioRequiresPeer(scenario) {
            return ScenarioResult(
                SuiteJson.Text(scenario, "id"),
                SuiteJson.Text(scenario, "title"),
                clock.GetElapsedTime(start),
                "wire scenario requires a peer executable (--peer)",
                nil
            )
        }
        let peerSession PeerRunSession? = if let peerOpts = peer {
            if SuiteJson.Text(scenario, "tier") == "wire" {
                PeerRunSession(peerOpts, scenario, dataDirectory, peerDirectory)
            } else {
                nil
            }
        } else {
            nil
        }

        let execution = Execution(sdk, clock, driver, dataDirectory, peerSession)
        var error string? = nil
        try {
            await execution.RunAsync(scenario)
        } catch (e Exception) {
            error = "${execution.Current}: ${e.Message}"
        } finally {
            if let ps = peerSession {
                ps.SignalEndOfScenario()
                let peerFailure = await ps.VerifyAsync(error != nil, clock)
                if let pf = peerFailure {
                    if let existing = error {
                        error = "$existing; $pf"
                    } else {
                        error = pf
                    }
                }
                ps.Dispose()
            }
        }
        return ScenarioResult(SuiteJson.Text(scenario, "id"), SuiteJson.Text(scenario, "title"),
                              clock.GetElapsedTime(start), error, nil)
    }
}

internal class Execution {
    private let sdk string
    private let clock TimeProvider
    private let driver IDriver
    private let dataDirectory string
    private let peerSession PeerRunSession?
    private let matcher PatternMatcher = PatternMatcher()
    private let pending Dictionary[string, JsonElement] = Dictionary[string, JsonElement](StringComparer.Ordinal)
    private let outcomes Dictionary[string, JsonElement] = Dictionary[string, JsonElement](StringComparer.Ordinal)
    private let notifications Queue[JsonElement] = Queue[JsonElement]()
    internal var Current string = "driver"

    internal init(sdk string, clock TimeProvider, driver IDriver, dataDirectory string, peerSession PeerRunSession?) {
        this.sdk = sdk
        this.clock = clock
        this.driver = driver
        this.dataDirectory = dataDirectory
        this.peerSession = peerSession
    }

    internal async func RunAsync(scenario JsonElement) Task {
        let steps = scenario.GetProperty("steps")
        let names = HashSet[string](StringComparer.Ordinal)
        for step in steps.EnumerateArray() {
            if step.TryGetProperty("id", out let field) && !names.Add(field.GetString()!!) {
                throw InvalidDataException("duplicate step id")
            }
        }
        for i in 0 ... steps.GetArrayLength() {
            let step = steps[i]
            let op = SuiteJson.Text(step, "op")
            var id = "#${i + 1}"
            if step.TryGetProperty("id", out let field) {
                id = field.GetString()!!
            } else {
                while !names.Add(id) {
                    id = "#" + id
                }
            }
            Current = "$id ($op)"
            if op == "observe" {
                await ObserveAsync(step.GetProperty("args"))
                continue
            }
            using let budget = CancellationTokenSource(TimeSpan.FromMinutes(5), clock)
            let token = budget.Token
            if op == "await" {
                let target = SuiteJson.Text(step.GetProperty("args"), "step")
                await FinishAsync(target, step, token)
            } else {
                if op == "cancel" && !pending.ContainsKey(SuiteJson.Text(step.GetProperty("args"), "step")) {
                    throw InvalidDataException("cancel requires a pending step")
                }
                pending.Add(id, step)
                await driver.SendAsync(Command(scenario, step, op, id), token)
                if !step.TryGetProperty("async", out let start) || !start.GetBoolean() {
                    await FinishAsync(id, step, token)
                }
            }
        }
        // An unawaited operation still has to meet its own expectation.
        for id in List[string](pending.Keys) {
            Current = id
            using let budget = CancellationTokenSource(TimeSpan.FromMinutes(5), clock)
            await FinishAsync(id, pending[id], budget.Token)
        }
        Current = "driver shutdown"
        driver.CloseInput()
        using let drain = CancellationTokenSource(TimeSpan.FromSeconds(5), clock)
        while await ReceiveAsync(drain.Token) { }
    }

    private func Command(scenario JsonElement, step JsonElement, op string, id string) JsonElement {
        let args = Dictionary[string, JsonElement](StringComparer.Ordinal)
        if op == "client.new" && scenario.TryGetProperty("client", out let client) {
            for item in client.EnumerateObject() {
                args[item.Name] = item.Value
            }
        }
        if step.TryGetProperty("args", out let supplied) {
            for item in supplied.EnumerateObject() {
                args[item.Name] = item.Value
            }
        }
        using let stream = MemoryStream()
        using let writer = Utf8JsonWriter(stream, JsonWriterOptions{MaxDepth: 1100})
        writer.WriteStartObject()
        writer.WriteString("id", id)
        writer.WriteString("op", op)
        writer.WriteBoolean("async", step.TryGetProperty("async", out let start) && start.GetBoolean())
        writer.WriteStartObject("args")
        if op == "client.new" && !args.ContainsKey("dataDirectory") {
            let external = args.TryGetValue("connection", out let conn) && conn.ValueKind == JsonValueKind.Object &&
                           conn.TryGetProperty("kind", out let kind) && kind.ValueKind == JsonValueKind.String &&
                           (kind.GetString() == "uri" || kind.GetString() == "parent-process")
            if !external {
                writer.WriteString("dataDirectory", dataDirectory)
            }
        }
        for key, value in args {
            if op == "client.new" && key == "connection" && peerSession != nil {
                continue
            }
            writer.WritePropertyName(key)
            value.WriteTo(writer)
        }
        if op == "client.new" {
            if let ps = peerSession {
                WriteWireConnection(writer, if args.TryGetValue("connection", out let connVal) { connVal } else { JsonElement() }, ps)
            }
        }
        writer.WriteEndObject()
        writer.WriteEndObject()
        writer.Flush()
        return SuiteJson.Parse(System.Text.Encoding.UTF8.GetString(stream.ToArray()))
    }

    private func WriteWireConnection(writer Utf8JsonWriter, existing JsonElement, ps PeerRunSession) {
        writer.WritePropertyName("connection")
        if existing.ValueKind != JsonValueKind.Object {
            writer.WriteStartObject()
            writer.WriteString("kind", "stdio")
            writer.WriteString("path", ps.PeerPath)
            writer.WriteStartArray("args")
            for a in ps.PeerArgs {
                writer.WriteStringValue(a)
            }
            writer.WriteEndArray()
            writer.WriteEndObject()
            return
        }
        if existing.TryGetProperty("kind", out let kindEl) && kindEl.ValueKind == JsonValueKind.String {
            let kind = kindEl.GetString()
            if kind == "uri" || kind == "parent-process" || kind == "inprocess" {
                existing.WriteTo(writer)
                return
            }
        }
        writer.WriteStartObject()
        let hasPath = existing.TryGetProperty("path", out _)
        var wroteArgs = false
        for prop in existing.EnumerateObject() {
            if prop.Name == "args" && prop.Value.ValueKind == JsonValueKind.Array {
                writer.WriteStartArray("args")
                for a in ps.PeerArgs {
                    writer.WriteStringValue(a)
                }
                for item in prop.Value.EnumerateArray() {
                    item.WriteTo(writer)
                }
                writer.WriteEndArray()
                wroteArgs = true
            } else {
                writer.WritePropertyName(prop.Name)
                prop.Value.WriteTo(writer)
            }
        }
        if !hasPath {
            writer.WriteString("path", ps.PeerPath)
        }
        if !wroteArgs {
            writer.WriteStartArray("args")
            for a in ps.PeerArgs {
                writer.WriteStringValue(a)
            }
            writer.WriteEndArray()
        }
        writer.WriteEndObject()
    }

    private async func ObserveAsync(args JsonElement) Task {
        let ms = if args.TryGetProperty("withinMs", out let limit) { limit.GetInt32() } else { 5000 }
        let duration = TimeSpan.FromMilliseconds(ms)
        let started = clock.GetTimestamp()
        using let deadline = if ms == 0 { CancellationTokenSource() } else { CancellationTokenSource(duration, clock) }
        let expected = args.GetProperty("expect")
        for i in 0 ... expected.GetArrayLength() {
            try {
                while notifications.Count == 0 {
                    if ms == 0 {
                        throw TimeoutException("observation ${i + 1} not received within 0 ms")
                    }
                    deadline.Token.ThrowIfCancellationRequested()
                    if !await ReceiveAsync(deadline.Token) {
                        throw EndOfStreamException("EOF waiting for observation ${i + 1}")
                    }
                    if clock.GetElapsedTime(started) >= duration {
                        throw OperationCanceledException()
                    }
                }
            } catch (e OperationCanceledException) {
                throw TimeoutException("observation ${i + 1} not received within $ms ms", e)
            }
            matcher.Match(expected[i], notifications.Dequeue())
        }
    }

    private async func FinishAsync(id string, check JsonElement, token CancellationToken) Task {
        if !pending.TryGetValue(id, out let original) {
            throw InvalidDataException("no pending step '$id'")
        }
        while !outcomes.ContainsKey(id) {
            if !await ReceiveAsync(token) {
                throw EndOfStreamException("EOF waiting for '$id'")
            }
        }
        let outcome = outcomes[id]
        let _ = outcomes.Remove(id)
        let _ = pending.Remove(id)
        let explicitAwait = SuiteJson.Text(check, "op") == "await" &&
                            (check.TryGetProperty("expect", out _) || check.TryGetProperty("expectFor", out _))
        CheckOutcome(if explicitAwait { check } else { original }, outcome)
    }

    private func CheckOutcome(step JsonElement, outcome JsonElement) {
        var expected = JsonElement()
        if step.TryGetProperty("expectFor", out let overrides) && overrides.TryGetProperty(sdk, out let replacement) {
            expected = replacement.GetProperty("expect")
        } else {
            let _ = step.TryGetProperty("expect", out expected)
        }
        if expected.ValueKind == JsonValueKind.Object && expected.TryGetProperty("error", out let error) {
            let kind = SuiteJson.Text(error, "kind")
            if SuiteJson.Text(outcome, "kind") != "error" || SuiteJson.Text(outcome, "errorKind") != kind {
                throw InvalidDataException("expected error '$kind', got " + Description(outcome))
            }
            for field in []string{"code", "message", "problems"} {
                if error.TryGetProperty(field, out let value) {
                    if !outcome.TryGetProperty(field, out let received) || received.ValueKind == JsonValueKind.Null {
                        throw InvalidDataException("error lacks '$field'")
                    }
                    matcher.Match(value, received)
                }
            }
        } else {
            if SuiteJson.Text(outcome, "kind") != "result" {
                throw InvalidDataException("expected success, got " + Description(outcome))
            }
            if expected.ValueKind == JsonValueKind.Object {
                matcher.Match(expected.GetProperty("result"), outcome.GetProperty("value"))
            }
        }
    }

    private func Description(outcome JsonElement) string {
        return if outcome.TryGetProperty("errorKind", out let kind) { kind.GetString()!! } else { "success" }
    }

    // Only this reader consumes the stream. Buffer other completions by id and
    // unsolicited notifications in arrival order; never search past a mismatch.
    private async func ReceiveAsync(token CancellationToken) Task[bool] {
        let item = await driver.ReadAsync(token)
        if item.ValueKind == JsonValueKind.Undefined {
            return false
        }
        let kind = SuiteJson.Text(item, "kind")
        switch kind {
            case "result" or "error" {
                let id = SuiteJson.Text(item, "step")
                if kind == "result" {
                    if item.TryGetProperty("errorKind", out _) {
                        throw InvalidDataException("result cannot carry errorKind")
                    }
                    let _ = item.GetProperty("value")
                } else {
                    CheckError(item)
                }
                if !pending.ContainsKey(id) || !outcomes.TryAdd(id, item) {
                    throw InvalidDataException("unexpected or duplicate outcome '$id'")
                }
                peerSession?.RecordStepOutcome(id, item)
                return true
            }
            case "event" {
                let _ = SuiteJson.Text(item, "session")
                if item.GetProperty("event").ValueKind != JsonValueKind.Object {
                    throw InvalidDataException("event must be an object")
                }
            }
            case "callback" {
                let _ = SuiteJson.Text(item, "name")
                let _ = item.GetProperty("args")
            }
            case "callback.cancelled" { let _ = SuiteJson.Text(item, "name") }
            case "recovery" {
                let _ = SuiteJson.Text(item, "type")
                let _ = item.GetProperty("payload")
            }
            case "lifecycle" {
                let _ = SuiteJson.Text(item, "type")
                let _ = SuiteJson.Text(item, "sessionId")
            }
            default { throw InvalidDataException("unknown observation kind '$kind'") }
        }
        notifications.Enqueue(item)
        return true
    }

    private func CheckError(item JsonElement) {
        let kind = SuiteJson.Text(item, "errorKind")
        switch kind {
            case "optionsError" or "startupFailed" or "protocolMismatch" or "rpcError" or
                 "cancelled" or "timeout" or "aborted" or "runtimeRestarted" or "recoveryFailed" or
                 "disconnected" or "featureUnavailable" or "structuredOutput" { }
            default { throw InvalidDataException("unmatchable errorKind '$kind'") }
        }
        let _ = SuiteJson.Text(item, "message")
        if item.TryGetProperty("code", out let code) && code.ValueKind != JsonValueKind.Null {
            let _ = code.GetInt32()
        }
        if item.TryGetProperty("problems", out let problems) && problems.ValueKind != JsonValueKind.Null {
            for problem in problems.EnumerateArray() {
                let _ = problem.GetString()!!
            }
        }
    }
}
