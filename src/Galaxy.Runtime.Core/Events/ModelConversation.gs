package Galaxy.Runtime.Core.Events

import Galaxy.Base.Strings
import Galaxy.Runtime.Core.Providers
import System
import System.Collections.Generic
import System.Collections.Immutable
import System.Linq
import System.Text.Json

internal data class InstructionProjection(Role string, PersistentUserInstruction bool = false, SandboxGuidance bool = false)

internal class ModelConversation {
    shared {
        internal func InstructionRole(name string?, authority string?, lifetime string?, content string?) InstructionProjection? {
            if lifetime != "persistent" || authority is not ("runtime" or "host" or "managedPolicy") ||
               string.IsNullOrWhiteSpace(content) {
                return nil
            }
            return switch name {
                case "sandbox-guidance" when authority == "runtime": InstructionProjection(MessageRole.User, true, true)
                case "security-review-reporting": InstructionProjection(MessageRole.User, true)
                default: InstructionProjection(MessageRole.Developer)
            }
        }

        internal func ToolResultText(success bool, resultContent string?, errorMessage string?) string {
            if success { return resultContent ?? "" }
            if !string.IsNullOrEmpty(resultContent) { return resultContent }
            if !string.IsNullOrEmpty(errorMessage) { return errorMessage }
            return InterfaceStrings.Format(StringKeys.S03_004)
        }

        // Pair each occurrence independently, including reused call IDs. Repair
        // the request copy only; a subsequent result can still satisfy the call.
        internal func RepairToolPairs(history IReadOnlyList[CanonicalMessage]) ImmutableList[CanonicalMessage] {
            let pending = Dictionary[string, Queue[int32]](StringComparer.Ordinal)
            let matches = Dictionary[int32, CanonicalMessage]()
            let moved = HashSet[int32]()
            var occurrence = 0
            for i in 0 ... history.Count {
                let message = history[i]
                if message.Role == MessageRole.Assistant {
                    if let calls = message.ToolCalls {
                        for call in calls {
                            if call.Caller != nil { continue }
                            if !pending.TryGetValue(call.Id, out var queue) {
                                queue = Queue[int32]()
                                pending.Add(call.Id, queue)
                            }
                            queue.Enqueue(occurrence)
                            occurrence++
                        }
                    }
                } else if message.Role == MessageRole.Tool && message.ToolCallId != nil {
                    moved.Add(i)
                    if pending.TryGetValue(message.ToolCallId, out let queue) && queue.TryDequeue(out let target) {
                        matches.Add(target, message)
                    }
                }
            }
            if occurrence == 0 && moved.Count == 0 { return history.ToImmutableList() }
            let repaired = ImmutableList.CreateBuilder[CanonicalMessage]()
            occurrence = 0
            for i in 0 ... history.Count {
                if moved.Contains(i) { continue }
                let message = history[i]
                repaired.Add(message)
                if message.Role == MessageRole.Assistant {
                    if let calls = message.ToolCalls {
                        for call in calls {
                            if call.Caller != nil { continue }
                            repaired.Add(if matches.TryGetValue(occurrence, out let result) { result } else {
                                CanonicalMessage(MessageRole.Tool, TextContent(InterfaceStrings.Format(StringKeys.S03_001)),
                                    ToolCallId: call.Id, Durability: MessageDurability.RequestOnly)
                            })
                            occurrence++
                        }
                    }
                }
            }
            return repaired.ToImmutable()
        }

        internal func Write(writer Utf8JsonWriter, state ConversationProjection,
                            requestOnly IReadOnlyList[CanonicalMessage]? = nil) {
            var history = state.ChatMessages
            if requestOnly != nil {
                history = history.AddRange(requestOnly.Select(message -> message with { Durability = MessageDurability.RequestOnly }))
            }
            writer.WriteStartArray()
            for slot in state.SystemContextMessages.OrderBy(entry -> if entry.Key.Role == MessageRole.System { 0 } else { 1 })
                .ThenBy(entry -> entry.Key.Name, StringComparer.Ordinal) {
                CanonicalMessageJson.Write(writer, slot.Value.Message, modelVisible: true)
            }
            for message in RepairToolPairs(history) {
                CanonicalMessageJson.Write(writer, message, modelVisible: true)
            }
            writer.WriteEndArray()
        }
    }
}
