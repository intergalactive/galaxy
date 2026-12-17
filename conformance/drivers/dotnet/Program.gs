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

internal class PendingStep {
    internal let Source CancellationTokenSource = CancellationTokenSource()
    internal var Completion Task = Task.CompletedTask
}

public class DriverShell {
    public let Codec NdjsonCodec
    public let Ops OpRegistry = OpRegistry()
    public let Errors ErrorKindMapper = ErrorKindMapper()
    private let clock TimeProvider
    private let pending Dictionary[string, PendingStep] = Dictionary[string, PendingStep](StringComparer.Ordinal)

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
        try {
            var next = Codec.ReadAsync(CancellationToken.None)
            while true {
                let command = await next
                if command.ValueKind == JsonValueKind.Undefined {
                    break
                }
                let id = SuiteJson.Text(command, "id")
                let step = PendingStep()
                pending.Add(id, step)
                step.Completion = ExecuteAsync(id, command, step.Source.Token)
                let background = command.TryGetProperty("async", out let flag) && flag.GetBoolean()
                // Read one command ahead to notice a closed pipe during a synchronous
                // operation. Never dispatch it before the synchronous step completes.
                next = Codec.ReadAsync(CancellationToken.None)
                if !background {
                    if !step.Completion.IsCompleted && await Task.WhenAny(step.Completion, next) == next &&
                       (await next).ValueKind == JsonValueKind.Undefined {
                        break
                    }
                    await step.Completion
                    let _ = pending.Remove(id)
                    step.Source.Dispose()
                }
            }
        } finally {
            let drain = List[Task]()
            for step in pending.Values {
                if !step.Completion.IsCompleted {
                    drain.Add(step.Source.CancelAsync())
                }
                drain.Add(step.Completion)
            }
            try {
                await Task.WhenAll(drain).WaitAsync(TimeSpan.FromSeconds(3))
            } finally {
                for step in pending.Values {
                    step.Source.Dispose()
                }
            }
        }
    }

    private async func ExecuteAsync(id string, command JsonElement, token CancellationToken) Task {
        var value = JsonElement()
        try {
            let op = SuiteJson.Text(command, "op")
            let args = if command.TryGetProperty("args", out let supplied) { supplied } else { SuiteJson.Parse("{}") }
            if op == "cancel" {
                let target = SuiteJson.Text(args, "step")
                if target == id || !pending.TryGetValue(target, out let step) || step.Completion.IsCompleted {
                    throw InvalidOperationException("no pending step '$target'")
                }
                await step.Source.CancelAsync()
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
