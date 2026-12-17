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

    public init(sdk string) {
        this.sdk = sdk
        this.clock = TimeProvider.System
    }

    public init(sdk string, clock TimeProvider) {
        this.sdk = sdk
        this.clock = clock
    }

    public async func RunAsync(scenario JsonElement, driver IDriver, dataDirectory string) Task[ScenarioResult] {
        let start = clock.GetTimestamp()
        let execution = Execution(sdk, clock, driver, dataDirectory)
        var error string? = nil
        try {
            await execution.RunAsync(scenario)
        } catch (e Exception) {
            error = "${execution.Current}: ${e.Message}"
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
    private let matcher PatternMatcher = PatternMatcher()
    private let pending Dictionary[string, JsonElement] = Dictionary[string, JsonElement](StringComparer.Ordinal)
    private let outcomes Dictionary[string, JsonElement] = Dictionary[string, JsonElement](StringComparer.Ordinal)
    private let notifications Queue[JsonElement] = Queue[JsonElement]()
    internal var Current string = "driver"

    internal init(sdk string, clock TimeProvider, driver IDriver, dataDirectory string) {
        this.sdk = sdk
        this.clock = clock
        this.driver = driver
        this.dataDirectory = dataDirectory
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
            writer.WritePropertyName(key)
            value.WriteTo(writer)
        }
        writer.WriteEndObject()
        writer.WriteEndObject()
        writer.Flush()
        return SuiteJson.Parse(System.Text.Encoding.UTF8.GetString(stream.ToArray()))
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
        let preferred = if SuiteJson.Text(check, "op") == "await" { Expectation(check) } else { JsonElement() }
        let expected = if preferred.ValueKind == JsonValueKind.Undefined { Expectation(original) } else { preferred }
        CheckOutcome(expected, outcome)
    }

    private func Expectation(step JsonElement) JsonElement {
        if step.TryGetProperty("expectFor", out let overrides) && overrides.TryGetProperty(sdk, out let replacement) {
            return replacement.GetProperty("expect")
        }
        let _ = step.TryGetProperty("expect", out let expected)
        return expected
    }

    private func CheckOutcome(expected JsonElement, outcome JsonElement) {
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

    // Route the transport's ordered observations without searching past a mismatch.
    private async func ReceiveAsync(token CancellationToken) Task[bool] {
        let item = await driver.ReadAsync(token)
        if item.ValueKind == JsonValueKind.Undefined {
            return false
        }
        if item.ValueKind != JsonValueKind.Object {
            throw InvalidDataException("driver observation must be an object")
        }
        let kind = DriverText(item, "kind")
        switch kind {
            case "result" or "error" {
                let id = DriverText(item, "step")
                if kind == "result" {
                    if item.TryGetProperty("errorKind", out _) {
                        throw InvalidDataException("result cannot carry errorKind")
                    }
                    let _ = DriverField(item, "value")
                } else {
                    CheckError(item)
                }
                if !pending.ContainsKey(id) || !outcomes.TryAdd(id, item) {
                    throw InvalidDataException("unexpected or duplicate outcome")
                }
                return true
            }
            case "event" {
                let _ = DriverText(item, "session")
                if DriverField(item, "event").ValueKind != JsonValueKind.Object {
                    throw InvalidDataException("event must be an object")
                }
            }
            case "callback" {
                let _ = DriverText(item, "name")
                let _ = DriverField(item, "args")
            }
            case "callback.cancelled" { let _ = DriverText(item, "name") }
            case "recovery" {
                let _ = DriverText(item, "type")
                let _ = DriverField(item, "payload")
            }
            case "lifecycle" {
                let _ = DriverText(item, "type")
                let _ = DriverText(item, "sessionId")
            }
            default { throw InvalidDataException("unknown observation kind") }
        }
        notifications.Enqueue(item)
        return true
    }

    private func CheckError(item JsonElement) {
        let kind = DriverText(item, "errorKind")
        switch kind {
            case "optionsError" or "startupFailed" or "protocolMismatch" or "rpcError" or
                 "cancelled" or "timeout" or "aborted" or "runtimeRestarted" or "recoveryFailed" or
                 "disconnected" or "featureUnavailable" or "structuredOutput" { }
            case "other" { throw InvalidDataException("unmatchable errorKind 'other'") }
            default { throw InvalidDataException("unknown errorKind") }
        }
        let _ = DriverText(item, "message")
        if item.TryGetProperty("code", out let code) && code.ValueKind != JsonValueKind.Null {
            if code.ValueKind != JsonValueKind.Number || !code.TryGetInt32(out _) {
                throw InvalidDataException("code must be an integer")
            }
        }
        if item.TryGetProperty("problems", out let problems) && problems.ValueKind != JsonValueKind.Null {
            if problems.ValueKind != JsonValueKind.Array {
                throw InvalidDataException("problems must be an array")
            }
            for problem in problems.EnumerateArray() {
                if problem.ValueKind != JsonValueKind.String {
                    throw InvalidDataException("problems must contain strings")
                }
            }
        }
    }

    private func DriverField(item JsonElement, field string) JsonElement {
        if !item.TryGetProperty(field, out let value) {
            throw InvalidDataException("driver observation lacks '$field'")
        }
        return value
    }

    private func DriverText(item JsonElement, field string) string {
        let value = DriverField(item, field)
        if value.ValueKind != JsonValueKind.String {
            throw InvalidDataException("driver field '$field' must be a string")
        }
        return value.GetString()!!
    }
}
