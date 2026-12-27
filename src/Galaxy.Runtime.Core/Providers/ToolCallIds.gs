package Galaxy.Runtime.Core.Providers

import Galaxy.Base.Ids
import System
import System.Collections.Generic
import System.Globalization

internal class ToolCallIds {
    shared {
        internal func Remap(history IReadOnlyList[CanonicalMessage], wire string,
                            style ToolCallIdStyle = ToolCallIdStyle.Standard) IReadOnlyList[CanonicalMessage] {
            let reserved = HashSet[string](StringComparer.Ordinal)
            let blocked = HashSet[string](StringComparer.Ordinal)
            let outstanding = Dictionary[string, int32](StringComparer.Ordinal)
            for message in history {
                if let calls = message.ToolCalls {
                    for call in calls {
                        if call.Caller != nil {
                            let _ = blocked.Add(call.Id)
                        } else {
                            let _ = outstanding.TryGetValue(call.Id, out let count)
                            outstanding[call.Id] = count + 1
                        }
                        if style == ToolCallIdStyle.Standard && IsWireSafe(call.Id) {
                            let _ = reserved.Add(call.Id)
                        }
                    }
                }
                if message.Role == MessageRole.Tool && message.ToolCallId != nil && message.Caller == nil {
                    let id = message.ToolCallId
                    if outstanding.TryGetValue(id, out let count) && count > 0 {
                        outstanding[id] = count - 1
                    } else {
                        let _ = blocked.Add(id)
                    }
                }
            }
            let used = HashSet[string](StringComparer.Ordinal)
            let pending = Dictionary[string, Queue[string]](StringComparer.Ordinal)
            let result = List[CanonicalMessage](history.Count)
            var ordinal = 0
            var generated = 0
            for message in history {
                var projected = message
                if let calls = message.ToolCalls {
                    let mapped = List[ToolCall](calls.Count)
                    for call in calls {
                        var id = call.Id
                        if call.Caller == nil {
                            if style != ToolCallIdStyle.Standard {
                                for {
                                    id = WireToolCallIds.Indexed(call.Input.Name, style, ordinal)
                                    ordinal++
                                    if !blocked.Contains(id) { break }
                                }
                            } else if !IsWireSafe(id) || blocked.Contains(id) || used.Contains(id) {
                                let prefix = if wire == ClientKind.Anthropic { "toolu_" } else if call.Input is CustomInput {
                                    "custom_"
                                } else { "call_" }
                                for {
                                    id = prefix + generated.ToString(CultureInfo.InvariantCulture)
                                    generated++
                                    if !reserved.Contains(id) && !blocked.Contains(id) { break }
                                }
                            }
                            let _ = used.Add(id)
                            if !pending.TryGetValue(call.Id, out var queue) {
                                queue = Queue[string]()
                                pending.Add(call.Id, queue)
                            }
                            queue.Enqueue(id)
                        }
                        mapped.Add(if id == call.Id { call } else { call with { Id = id } })
                    }
                    projected = projected with { ToolCalls = mapped.AsReadOnly() }
                }
                if message.Role == MessageRole.Tool && message.ToolCallId != nil && message.Caller == nil &&
                   pending.TryGetValue(message.ToolCallId, out let matching) && matching.Count != 0 {
                    projected = projected with { ToolCallId = matching.Dequeue() }
                }
                result.Add(projected)
            }
            return result.AsReadOnly()
        }

        private func IsWireSafe(id string) bool {
            if id.Length == 0 || id.Length > 64 { return false }
            for c in id { if !WireToolCallIds.IsSafeChar(c) { return false } }
            return true
        }
    }
}
