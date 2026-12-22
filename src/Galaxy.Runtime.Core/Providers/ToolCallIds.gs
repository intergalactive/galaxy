package Galaxy.Runtime.Core.Providers

import System
import System.Collections.Generic
import System.Globalization
import System.Text

internal enum ToolCallIdStyle {
    Standard,
    FunctionIndexed,
    NameIndexed
}

internal class ToolCallIds {
    shared {
        internal func Remap(history IReadOnlyList[CanonicalMessage], wire string,
                            style ToolCallIdStyle = ToolCallIdStyle.Standard) IReadOnlyList[CanonicalMessage] {
            let reserved = HashSet[string](StringComparer.Ordinal)
            let programIds = HashSet[string](StringComparer.Ordinal)
            for message in history {
                if let calls = message.ToolCalls {
                    for call in calls {
                        if call.Caller != nil { let _ = programIds.Add(call.Id) }
                        if style == ToolCallIdStyle.Standard && IsWireSafe(call.Id) {
                            let _ = reserved.Add(call.Id)
                        }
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
                                let prefix = if style == ToolCallIdStyle.FunctionIndexed { "functions." } else { "" }
                                let name = SafeName(call.Input.Name)
                                for {
                                    id = prefix + name + ":" + ordinal.ToString(CultureInfo.InvariantCulture)
                                    ordinal++
                                    if !programIds.Contains(id) { break }
                                }
                            } else if !IsWireSafe(id) || programIds.Contains(id) || used.Contains(id) {
                                let prefix = if wire == ClientKind.Anthropic { "toolu_" } else if call.Input is CustomInput {
                                    "custom_"
                                } else { "call_" }
                                for {
                                    id = prefix + generated.ToString(CultureInfo.InvariantCulture)
                                    generated++
                                    if !reserved.Contains(id) && !programIds.Contains(id) { break }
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
                if message.Role == MessageRole.Tool && message.ToolCallId != nil &&
                   pending.TryGetValue(message.ToolCallId, out let matching) && matching.Count != 0 {
                    projected = projected with { ToolCallId = matching.Dequeue() }
                }
                result.Add(projected)
            }
            return result.AsReadOnly()
        }

        private func IsWireSafe(id string) bool {
            if id.Length == 0 || id.Length > 64 { return false }
            for c in id { if !IsSafeChar(c) { return false } }
            return true
        }

        private func SafeName(name string) string {
            let result = StringBuilder()
            for c in name {
                if result.Length == 40 { break }
                let _ = result.Append(if IsSafeChar(c) { c } else { '_' })
            }
            return if result.Length == 0 { "tool" } else { result.ToString() }
        }

        private func IsSafeChar(c char) bool ->
            (c >= 'a' && c <= 'z') || (c >= 'A' && c <= 'Z') || (c >= '0' && c <= '9') || c == '_' || c == '-'
    }
}
