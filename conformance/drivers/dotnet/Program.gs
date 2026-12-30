package Galaxy.Conformance.Dotnet

import Galaxy.Conformance
import System
import System.Collections.Generic
import System.IO
import System.Text
import System.Text.Json
import System.Threading
import System.Threading.Channels
import System.Threading.Tasks

async func Main(args []string) Task[int32] {
    let stdio = StdioRuntimeWire()
    let wire = RuntimeWire()
    let sdk = SdkWire(stdio)
    let result = await DriverShell.RunEntryAsync(args, driver -> {
        wire.Register(driver)
        sdk.Register(driver)
        stdio.Register(driver)
    }).ConfigureAwait(false)
    await Task.WhenAll(sdk.DisposeAsync().AsTask(), wire.DisposeAsync().AsTask(), stdio.DisposeAsync().AsTask()).ConfigureAwait(false)
    return result
}

internal class DriverCommand {
    internal var Id string = ""
    internal var Op string = ""
    internal var Args JsonElement = JsonElement()
    internal var Background bool = false

    internal func Decode(line string, seen HashSet[string]) string? {
        var item = JsonElement()
        try {
            item = SuiteJson.Parse(line)
        } catch (JsonException) {
            return "invalid command JSON"
        } catch (InvalidOperationException) {
            return "invalid Unicode in command JSON"
        } catch (ArgumentException) {
            return "invalid Unicode in command JSON"
        }
        if item.ValueKind != JsonValueKind.Object || !item.TryGetProperty("id", out let id) ||
           id.ValueKind != JsonValueKind.String || string.IsNullOrWhiteSpace(id.GetString()) {
            return "command requires a nonempty string id"
        }
        Id = id.GetString()!!
        if !seen.Add(Id) { return "duplicate step id" }
        if !item.TryGetProperty("op", out let op) || op.ValueKind != JsonValueKind.String ||
           string.IsNullOrWhiteSpace(op.GetString()) {
            return "command requires a nonempty string op"
        }
        Op = op.GetString()!!
        if item.TryGetProperty("async", out let flag) {
            if flag.ValueKind != JsonValueKind.True && flag.ValueKind != JsonValueKind.False {
                return "async must be boolean"
            }
            Background = flag.GetBoolean()
        }
        Args = if item.TryGetProperty("args", out let args) { args } else { SuiteJson.Parse("{}") }
        if Args.ValueKind != JsonValueKind.Object { return "args must be an object" }
        for field in item.EnumerateObject() {
            if field.Name != "id" && field.Name != "op" && field.Name != "args" && field.Name != "async" {
                return "unknown command field"
            }
        }
        if Op == "cancel" && (Background || Args.GetPropertyCount() != 1 ||
           !Args.TryGetProperty("step", out let target) || target.ValueKind != JsonValueKind.String ||
           string.IsNullOrWhiteSpace(target.GetString())) {
            return "cancel requires a single step id and cannot be async"
        }
        return nil
    }
}

internal class PendingStep {
    internal let Source CancellationTokenSource = CancellationTokenSource()
    internal var Completion Task = Task.CompletedTask
    internal var Cancellation Task = Task.CompletedTask
    internal var Finished bool = false

    // Called under the pending-map gate. CancelAsync schedules handlers off the gate.
    internal func CancelAsync() Task {
        if !Finished && !Source.IsCancellationRequested {
            Cancellation = Source.CancelAsync()
        }
        return Cancellation
    }
}

public class DriverShell {
    public let Codec NdjsonCodec
    public let Ops OpRegistry = OpRegistry()
    public let Errors ErrorKindMapper = ErrorKindMapper()
    private let clock TimeProvider
    private let pending Dictionary[string, PendingStep] = Dictionary[string, PendingStep](StringComparer.Ordinal)
    private let events Channel[(string, JsonElement)] =
        Channel.CreateUnbounded[(string, JsonElement)](UnboundedChannelOptions{SingleReader: true})
    private var transportFailure Exception? = nil

    public prop PendingCount int32 {
        get {
            lock pending { return pending.Count }
        }
    }

    shared {
        public async func RunEntryAsync(args []string, configure Action[DriverShell]) Task[int32] {
            if args.Length != 2 || args[0] != "--conformance-protocol" || args[1] != "1" {
                Console.Error.WriteLine("Usage: galaxy-conformance-dotnet --conformance-protocol 1")
                return 2
            }
            return await FinishEntryAsync(RunConsoleAsync(configure))
        }

        private async func RunConsoleAsync(configure Action[DriverShell]) Task {
            using let input = NdjsonCodec.OpenReader(Console.OpenStandardInput())
            using let output = StreamWriter(Console.OpenStandardOutput(), UTF8Encoding(false, true))
            let driver = DriverShell(NdjsonCodec(input, output), TimeProvider.System)
            configure(driver)
            await driver.RunAsync()
        }

        private async func FinishEntryAsync(run Task) Task[int32] {
            try {
                await run
                return 0
            } catch (e Exception) {
                Console.Error.WriteLine("driver: ${e.Message}")
                return 1
            }
        }
    }

    public init(codec NdjsonCodec, clock TimeProvider) {
        Codec = codec
        this.clock = clock
    }

    public func Bind(name string, behavior JsonElement) CallbackBehaviorInterpreter {
        return CallbackBehaviorInterpreter(name, behavior, Codec, clock)
    }

    internal func EnqueueSessionEvent(payload JsonElement) {
        let _ = events.Writer.TryWrite(("event", payload))
    }

    internal func EnqueueReplayDecision(method string, payload JsonElement?) {
        if method == "replay.decision" && payload != nil { let _ = events.Writer.TryWrite((method, payload.Value)) }
    }

    private async func PumpEventsAsync() Task {
        while await events.Reader.WaitToReadAsync() {
            while events.Reader.TryRead(out let entry) {
                let (kind, payload) = entry
                await Codec.WriteAsync(writer -> {
                    writer.WriteStartObject()
                    writer.WriteString("kind", kind)
                    if kind == "event" {
                        writer.WriteString("session", SuiteJson.Text(payload, "sessionId"))
                        writer.WritePropertyName("event")
                        payload.GetProperty("event").WriteTo(writer)
                    } else {
                        writer.WriteString("sessionId", SuiteJson.Text(payload, "sessionId"))
                        writer.WriteString("clientTurnId", SuiteJson.Text(payload, "clientTurnId"))
                    }
                    writer.WriteEndObject()
                }, CancellationToken.None)
            }
        }
    }

    public async func RunAsync() Task {
        using let reading = CancellationTokenSource()
        let commands = Channel.CreateUnbounded[string](UnboundedChannelOptions{SingleReader: true, SingleWriter: true})
        let input = PumpInputAsync(commands.Writer, reading.Token)
        let eventPump = PumpEventsAsync()
        try {
            await DispatchCommandsAsync(commands.Reader, input)
        } finally {
            reading.Cancel()
            try {
                await Task.WhenAll(input, CancelPendingAsync())
            } finally {
                let _ = events.Writer.TryComplete()
                await eventPump
            }
        }
        if let failure = transportFailure { throw failure }
    }

    private async func PumpInputAsync(commands ChannelWriter[string], token CancellationToken) Task {
        var failure Exception? = nil
        try {
            while let line = await Codec.ReadLineAsync(token) {
                let _ = commands.TryWrite(line)
            }
        } catch (e Exception) {
            failure = e
        } finally {
            let _ = commands.TryComplete(failure)
        }
    }

    private async func DispatchCommandsAsync(commands ChannelReader[string], input Task) Task {
        let seen = HashSet[string](StringComparer.Ordinal)
        while await commands.WaitToReadAsync() {
            while commands.TryRead(out let line) {
                let command = DriverCommand()
                if let message = command.Decode(line, seen) {
                    await WriteErrorAsync(command.Id, ErrorDetails("other", nil, nil), message)
                } else {
                    let step = Dispatch(command)
                    if !command.Background {
                        await JoinSynchronousStepAsync(step, input)
                    }
                }
            }
        }
    }

    private async func JoinSynchronousStepAsync(step PendingStep, input Task) Task {
        let first = await Task.WhenAny(step.Completion, input)
        if first == input && !step.Completion.IsCompleted {
            var cancellation Task
            lock pending { cancellation = step.CancelAsync() }
            // Buffered commands still wait for this outcome. Background steps
            // remain available to queued cancel commands until dispatch drains.
            await DrainAsync(Task.WhenAll(cancellation, step.Completion))
        } else {
            await step.Completion
        }
    }

    private func Dispatch(command DriverCommand) PendingStep {
        let step = PendingStep()
        lock pending {
            if let failure = transportFailure { throw failure }
            pending.Add(command.Id, step)
        }
        step.Completion = RunStepAsync(command, step)
        return step
    }

    private func CancelPendingAsync() Task {
        let drain = List[Task]()
        lock pending {
            for step in pending.Values {
                drain.Add(step.CancelAsync())
                drain.Add(step.Completion)
            }
        }
        return DrainAsync(Task.WhenAll(drain))
    }

    private func DrainAsync(work Task) Task -> work.WaitAsync(TimeSpan.FromSeconds(3), clock)

    private async func RunStepAsync(command DriverCommand, step PendingStep) Task {
        await CaptureTransportFailureAsync(ExecuteAsync(command.Id, command.Op, command.Args, step.Source.Token))
        lock pending { step.Finished = true }
        // A token callback may complete the handler while cancellation is
        // still running. Only retire its source once that callback returns.
        await WaitForCancellationCallbacksAsync(step.Cancellation)
        lock pending {
            step.Source.Dispose()
            let _ = pending.Remove(command.Id)
        }
    }

    private async func CaptureTransportFailureAsync(operation Task) Task {
        try {
            await operation
        } catch (e Exception) {
            lock pending {
                if transportFailure == nil { transportFailure = e }
            }
        }
    }

    private async func WaitForCancellationCallbacksAsync(cancellation Task) Task {
        try {
            await cancellation
        } catch (Exception) {
            // The cancel command or the EOF drain owns cancellation errors.
        }
    }

    private func CancelAsync(id string, target string) Task {
        lock pending {
            if target == id || !pending.TryGetValue(target, out let step) || step.Finished {
                throw InvalidOperationException("no pending step '$target'")
            }
            return step.CancelAsync()
        }
    }

    private async func CancelOutcomeAsync(id string, args JsonElement) Task[JsonElement] {
        await CancelAsync(id, SuiteJson.Text(args, "step"))
        return JsonElement()
    }

    private async func InvokeAsync(handler Func[JsonElement, CancellationToken, Task[JsonElement]], args JsonElement,
                                   token CancellationToken) Task[JsonElement] {
        return await handler(args, token)
    }

    private func ExecuteAsync(id string, op string, args JsonElement, token CancellationToken) Task {
        if op == "cancel" {
            return ReportOutcomeAsync(id, CancelOutcomeAsync(id, args))
        }
        if let handler = Ops.Resolve(op) {
            return ReportOutcomeAsync(id, InvokeAsync(handler, args, token))
        }
        return WriteErrorAsync(id, ErrorDetails("other", nil, nil), "unregistered operation '$op'")
    }

    private async func ReportOutcomeAsync(id string, operation Task[JsonElement]) Task {
        var value = JsonElement()
        var failure Exception? = nil
        try {
            value = await operation
        } catch (e Exception) {
            failure = e
        }
        if let e = failure {
            await WriteErrorAsync(id, Errors.Map(e), e.Message)
            return
        }
        await Codec.WriteAsync(writer -> {
            writer.WriteStartObject()
            writer.WriteString("kind", "result")
            writer.WriteString("step", id)
            writer.WritePropertyName("value")
            if value.ValueKind == JsonValueKind.Undefined {
                writer.WriteNullValue()
            } else {
                value.WriteTo(writer)
            }
            writer.WriteEndObject()
        }, CancellationToken.None)
    }

    private func WriteErrorAsync(id string, details ErrorDetails, message string) Task {
        return Codec.WriteAsync(writer -> {
            writer.WriteStartObject()
            writer.WriteString("kind", "error")
            writer.WriteString("step", id)
            writer.WriteString("errorKind", details.Kind)
            writer.WriteString("message", message)
            if let code = details.Code {
                writer.WriteNumber("code", code)
            }
            if let problems = details.Problems {
                writer.WriteStartArray("problems")
                for problem in problems {
                    writer.WriteStringValue(problem)
                }
                writer.WriteEndArray()
            }
            writer.WriteEndObject()
        }, CancellationToken.None)
    }
}
