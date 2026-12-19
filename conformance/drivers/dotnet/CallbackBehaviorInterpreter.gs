package Galaxy.Conformance.Dotnet

import Galaxy.Conformance
import Galaxy.Conformance.Patterns
import System
import System.Collections.Generic
import System.IO
import System.Text.Json
import System.Threading
import System.Threading.Tasks

// A declined permission is not a JSON null. A provider is a local object,
// never a value to send to the peer.
public class CallbackResult {
    public let Value JsonElement
    public let NoResult bool
    public let Store MemorySessionStore?

    internal init(value JsonElement, noResult bool, store MemorySessionStore?) {
        Value = value
        NoResult = noResult
        Store = store
    }
}

// Bind once per registered handler, not once per invocation or callback name.
public class CallbackBehaviorInterpreter {
    private let name string
    private let behavior JsonElement
    private let codec NdjsonCodec
    private let clock TimeProvider
    private let positions Dictionary[JsonElement, int32] = Dictionary[JsonElement, int32]()
    private let stores Dictionary[string, MemorySessionStore] = Dictionary[string, MemorySessionStore](StringComparer.Ordinal)

    internal init(name string, behavior JsonElement, codec NdjsonCodec, clock TimeProvider) {
        this.name = name
        this.behavior = behavior.Clone()
        this.codec = codec
        this.clock = clock
        Validate(this.behavior)
    }

    private func Validate(action JsonElement) {
        if action.ValueKind == JsonValueKind.Object {
            let count = action.GetPropertyCount()
            if count == 2 && action.TryGetProperty("delayMs", out let ms) &&
               ExactJsonNumber.TryGetNonNegativeInt32(ms, out _) &&
               action.TryGetProperty("then", out let inner) {
                Validate(inner)
                return
            }
            if count == 1 {
                if action.TryGetProperty("return", out _) ||
                   (action.TryGetProperty("throw", out let message) && message.ValueKind == JsonValueKind.String) ||
                   (action.TryGetProperty("waitForCancel", out let wait) && wait.ValueKind == JsonValueKind.True) ||
                   (name == "onPermissionRequest" && action.TryGetProperty("noResult", out let decline) &&
                    decline.ValueKind == JsonValueKind.True) ||
                   (name == "createSessionFsProvider" && action.TryGetProperty("store", out let store) &&
                    store.ValueKind == JsonValueKind.String && store.GetString() == "memory") {
                    return
                }
                if action.TryGetProperty("sequence", out let items) && items.ValueKind == JsonValueKind.Array &&
                   items.GetArrayLength() > 0 {
                    for item in items.EnumerateArray() {
                        Validate(item)
                    }
                    return
                }
            }
        }
        throw InvalidDataException("invalid callback behavior for '$name'")
    }

    public async func InvokeAsync(args JsonElement, token CancellationToken) Task[CallbackResult] {
        var action = behavior
        let delays = List[int32]()
        var observation = Task.CompletedTask
        // Reserve every sequence position at invocation, before a delay or a
        // backlogged observation could let a later invocation overtake it.
        lock positions {
            while true {
                if action.TryGetProperty("sequence", out let items) {
                    let index = positions.GetValueOrDefault(items)
                    positions[items] = Math.Min(index + 1, items.GetArrayLength() - 1)
                    action = items[index]
                } else if action.TryGetProperty("delayMs", out let ms) {
                    let _ = ExactJsonNumber.TryGetNonNegativeInt32(ms, out let delay)
                    delays.Add(delay)
                    action = action.GetProperty("then")
                } else {
                    break
                }
            }
            observation = ObserveAsync("callback", args)
        }
        await observation
        if action.TryGetProperty("waitForCancel", out _) {
            return await WaitForCancellationAsync(delays, token)
        }
        await DelayAsync(delays, token)
        if action.TryGetProperty("return", out let value) {
            return CallbackResult(value, false, nil)
        }
        if action.TryGetProperty("throw", out let message) {
            throw InvalidOperationException(message.GetString()!!)
        }
        if action.TryGetProperty("noResult", out _) {
            return CallbackResult(JsonElement(), true, nil)
        }
        if action.TryGetProperty("store", out _) {
            let session = if args.TryGetProperty("sessionId", out let id) { id.GetString()!! } else { "" }
            lock stores {
                if !stores.ContainsKey(session) {
                    stores.Add(session, MemorySessionStore(clock))
                }
                return CallbackResult(JsonElement(), false, stores[session])
            }
        }
        throw InvalidOperationException("unknown callback terminal action")
    }

    private async func DelayAsync(delays List[int32], token CancellationToken) Task {
        for delay in delays {
            await Task.Delay(TimeSpan.FromMilliseconds(delay), clock, token)
        }
    }

    private async func WaitForCancellationAsync(delays List[int32], token CancellationToken) Task[CallbackResult] {
        try {
            await DelayAsync(delays, token)
            await Task.Delay(Timeout.InfiniteTimeSpan, clock, token)
        } catch (OperationCanceledException) {
            await ObserveAsync("callback.cancelled", JsonElement())
            rethrow
        }
        throw InvalidOperationException("infinite wait completed without cancellation")
    }

    private func ObserveAsync(kind string, args JsonElement) Task {
        return codec.WriteAsync(writer -> {
            writer.WriteStartObject()
            writer.WriteString("kind", kind)
            writer.WriteString("name", name)
            if kind == "callback" {
                writer.WritePropertyName("args")
                args.WriteTo(writer)
            }
            writer.WriteEndObject()
        }, CancellationToken.None)
    }
}
