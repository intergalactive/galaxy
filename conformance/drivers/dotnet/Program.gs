package Galaxy.Conformance.Dotnet

import Galaxy.Conformance
import System
import System.Collections.Generic
import System.IO
import System.Text
import System.Text.Json
import System.Threading
import System.Threading.Tasks

func Main(args []string) int32 {
    return DriverShell.Run(args, driver -> { })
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
    private var transportFailure Exception? = nil

    public prop PendingCount int32 {
        get {
            lock pending { return pending.Count }
        }
    }

    shared {
        public func Run(args []string, configure Action[DriverShell]) int32 {
            if args.Length != 2 || args[0] != "--conformance-protocol" || args[1] != "1" {
                Console.Error.WriteLine("Usage: galaxy-conformance-dotnet --conformance-protocol 1")
                return 2
            }
            try {
                using let input = StreamReader(Console.OpenStandardInput(), UTF8Encoding(false, true), false)
                using let output = StreamWriter(Console.OpenStandardOutput(), UTF8Encoding(false, true))
                let driver = DriverShell(NdjsonCodec(input, output), TimeProvider.System)
                configure(driver)
                driver.RunAsync().GetAwaiter().GetResult()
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

    public async func RunAsync() Task {
        let seen = HashSet[string](StringComparer.Ordinal)
        try {
            var next = Codec.ReadLineAsync(CancellationToken.None)
            while let line = await next {
                let command = DriverCommand()
                if let error = command.Decode(line, seen) {
                    await WriteErrorAsync(command.Id, ErrorDetails("other", nil, nil), error)
                    next = Codec.ReadLineAsync(CancellationToken.None)
                    continue
                }
                let step = PendingStep()
                lock pending {
                    if let failure = transportFailure { throw failure }
                    pending.Add(command.Id, step)
                }
                step.Completion = RunStepAsync(command, step)
                // Read one command ahead to notice a closed pipe during a synchronous
                // operation. Never dispatch it before the synchronous step completes.
                next = Codec.ReadLineAsync(CancellationToken.None)
                if !command.Background {
                    if !step.Completion.IsCompleted && await Task.WhenAny(step.Completion, next) == next &&
                       await next == nil {
                        break
                    }
                    await step.Completion
                }
            }
        } finally {
            let drain = List[Task]()
            lock pending {
                for step in pending.Values {
                    drain.Add(step.CancelAsync())
                    drain.Add(step.Completion)
                }
            }
            await Task.WhenAll(drain).WaitAsync(TimeSpan.FromSeconds(3))
        }
        if let failure = transportFailure { throw failure }
    }

    private async func RunStepAsync(command DriverCommand, step PendingStep) Task {
        try {
            await ExecuteAsync(command.Id, command.Op, command.Args, step.Source.Token)
        } catch (e Exception) {
            lock pending {
                if transportFailure == nil { transportFailure = e }
            }
        } finally {
            lock pending { step.Finished = true }
            // A token callback may complete the handler while cancellation is
            // still running. Only retire its source after that callback returns.
            try {
                await step.Cancellation
            } catch (Exception) {
                // The cancel command or the EOF drain owns cancellation errors.
            }
            lock pending {
                step.Source.Dispose()
                let _ = pending.Remove(command.Id)
            }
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

    private async func ExecuteAsync(id string, op string, args JsonElement, token CancellationToken) Task {
        var value = JsonElement()
        try {
            if op == "cancel" {
                await CancelAsync(id, SuiteJson.Text(args, "step"))
            } else if let handler = Ops.Resolve(op) {
                value = await handler(args, token)
            } else {
                await WriteErrorAsync(id, ErrorDetails("other", nil, nil), "unregistered operation '$op'")
                return
            }
        } catch (e Exception) {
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
