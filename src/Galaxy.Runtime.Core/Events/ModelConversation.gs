package Galaxy.Runtime.Core.Events

import Galaxy.Base.Strings
import Galaxy.Runtime.Core.PromptPreparation
import Galaxy.Runtime.Core.Providers
import System
import System.Collections.Generic
import System.Collections.Immutable
import System.Linq
import System.Text.Json

internal data class InstructionProjection(Role string, PersistentUserInstruction bool = false, SandboxGuidance bool = false)
internal data class ToolPairRepair(Messages ImmutableList[CanonicalMessage], Synthetic int32, Moved int32, Dropped int32)
internal data class ToolPairKey(Id string, CallerId string?)

internal class ToolPairSlot(call ToolCall) {
    internal prop Call ToolCall -> call
    internal var ResultIndex int32 = -1
    internal var Provisional bool = false
    internal prop Answered bool -> ResultIndex >= 0 && !Provisional
}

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

        internal func RepairToolPairs(history ImmutableList[CanonicalMessage], synthesize bool = true,
                                      interruptionText Func[ToolCall, string?]? = nil,
                                      replayPlaceholders bool = false, assignRequestSlots bool = false) ToolPairRepair {
            let pending = Dictionary[ToolPairKey, Queue[ToolPairSlot]]()
            let assistants = Dictionary[int32, List[ToolPairSlot]]()
            let issued = Dictionary[ToolCall, ToolPairSlot](ReferenceEqualityComparer.Instance)
            let consumed = HashSet[int32]()
            let unmatched = List[int32]()
            var dropped = 0
            for i in 0 ... history.Count {
                let message = history[i]
                if message.Role == MessageRole.Assistant {
                    if let calls = message.ToolCalls {
                        let slots = List[ToolPairSlot]()
                        for call in calls {
                            let slot = ToolPairSlot(call)
                            slots.Add(slot)
                            issued[call] = slot
                            if !call.UiOnly && ToolCompletionMatching.CanReceiveCompletion(call) {
                                Enqueue(pending, ToolPairKey(call.Id, call.Caller?.CallerId), slot)
                            }
                        }
                        assistants.Add(i, slots)
                    }
                } else if message.Role == MessageRole.Tool {
                    var target ToolPairSlot? = nil
                    if let id = message.ToolCallId {
                        let key = ToolPairKey(id, message.Caller?.CallerId)
                        if message.PairedCall != nil {
                            target = BoundSlot(issued, message, key)
                        } else {
                            target = NextPending(pending, key)
                        }
                        if target != nil && !target.Answered {
                            if target.ResultIndex >= 0 { dropped++ }
                            target.ResultIndex = i
                            target.Provisional = message.ReplayPlaceholder || message.PrecomputedPlaceholder
                            let _ = consumed.Add(i)
                            continue
                        }
                    }
                    unmatched.Add(i)
                }
            }
            // Prefer a result after the call, but an explicitly bound completion still replaces a placeholder.
            for i in unmatched {
                let result = history[i]
                if let id = result.ToolCallId {
                    let key = ToolPairKey(id, result.Caller?.CallerId)
                    let slot = if result.PairedCall != nil {
                        BoundSlot(issued, result, key)
                    } else {
                        NextPending(pending, key, requireEmpty: true)
                    }
                    if slot != nil {
                        let provisional = result.ReplayPlaceholder || result.PrecomputedPlaceholder
                        if slot.ResultIndex < 0 || (slot.Provisional && !provisional) {
                            if slot.ResultIndex >= 0 { dropped++ }
                            slot.ResultIndex = i
                            slot.Provisional = provisional
                            let _ = consumed.Add(i)
                            continue
                        }
                    }
                }
                if synthesize {
                    let _ = consumed.Add(i)
                    dropped++
                }
            }
            if assistants.Count == 0 && consumed.Count == 0 { return ToolPairRepair(history, 0, 0, 0) }
            let repaired = ImmutableList.CreateBuilder[CanonicalMessage]()
            var synthetic = 0
            var moved = 0
            for i in 0 ... history.Count {
                if consumed.Contains(i) { continue }
                let message = history[i]
                if !assistants.TryGetValue(i, out let slots) {
                    repaired.Add(message)
                    continue
                }
                if slots.Any(slot -> slot.Call.UiOnly) {
                    let calls = slots.Where(slot -> !slot.Call.UiOnly).Select(slot -> slot.Call).ToImmutableList()
                    if calls.Count != 0 || HasContent(message.Content) {
                        repaired.Add(message with { ToolCalls = if calls.Count != 0 { calls } else { nil } })
                    }
                } else { repaired.Add(message) }
                var adjacent = i + 1
                for slot in slots {
                    let call = slot.Call
                    let index = slot.ResultIndex
                    if call.UiOnly {
                        if index >= 0 {
                            dropped++
                            if index == adjacent { adjacent++ }
                        }
                        continue
                    }
                    if index >= 0 {
                        if index != adjacent { moved++ }
                        adjacent++
                        let result = history[index]
                        // The projection's pending matcher retains these exact result instances.
                        repaired.Add(if assignRequestSlots && !Nullable.Equals[RequestSlot](result.Slot, message.Slot) {
                            result with { Slot = message.Slot }
                        } else { result })
                    } else if let failure = call.PrecomputedFailure {
                        repaired.Add(CanonicalMessage(MessageRole.Tool, TextContent(failure),
                            ToolCallId: call.Id, Caller: call.Caller, PairedCall: call, PrecomputedPlaceholder: true) with {
                            Slot = if assignRequestSlots { message.Slot } else { nil }
                        })
                    } else if synthesize {
                        let text = interruptionText?.Invoke(call) ?? InterfaceStrings.Format(StringKeys.S18_019)
                        repaired.Add(CanonicalMessage(MessageRole.Tool, TextContent(text), ToolCallId: call.Id,
                            Durability: if replayPlaceholders { MessageDurability.Durable } else { MessageDurability.RequestOnly },
                            Caller: call.Caller, Synthetic: true, ReplayPlaceholder: replayPlaceholders, PairedCall: call) with {
                            Slot = if assignRequestSlots { message.Slot } else { nil }
                        })
                        synthetic++
                    }
                }
            }
            var unchanged = history.Count == repaired.Count
            if unchanged {
                for i in 0 ... history.Count {
                    if !object.ReferenceEquals(history[i], repaired[i]) {
                        unchanged = false
                        break
                    }
                }
            }
            return ToolPairRepair(if unchanged { history } else { repaired.ToImmutable() }, synthetic, moved, dropped)
        }

        internal func HasContent(content MessageContent?) bool -> switch content {
            case nil: false
            case NullContent: false
            case text is TextContent: text.Value != ""
            default: true
        }

        private func BoundSlot(issued Dictionary[ToolCall, ToolPairSlot], result CanonicalMessage, key ToolPairKey) ToolPairSlot? {
            let call = result.PairedCall!!
            if call.Id != key.Id || call.Caller?.CallerId != key.CallerId { return nil }
            // A local placeholder may pair with a suppressed call to satisfy the native tool protocol.
            if !ToolCompletionMatching.CanReceiveCompletion(call) && !result.Synthetic && !result.PrecomputedPlaceholder { return nil }
            return issued.GetValueOrDefault(call)
        }

        private func Enqueue(index Dictionary[ToolPairKey, Queue[ToolPairSlot]], key ToolPairKey, slot ToolPairSlot) {
            if !index.TryGetValue(key, out var queue) {
                queue = Queue[ToolPairSlot]()
                index.Add(key, queue)
            }
            queue.Enqueue(slot)
        }

        private func NextPending(index Dictionary[ToolPairKey, Queue[ToolPairSlot]], key ToolPairKey, requireEmpty bool = false) ToolPairSlot? {
            if index.TryGetValue(key, out let queue) {
                while queue.TryPeek(out let slot) {
                    if !slot.Answered && (!requireEmpty || slot.ResultIndex < 0) { return slot }
                    let _ = queue.Dequeue()
                }
            }
            return nil
        }

        internal func BuildRequestMessages(state ConversationProjection, preparedPrefix ImmutableList[CanonicalMessage]?,
                                           requestOnly IReadOnlyList[CanonicalMessage]? = nil) ImmutableList[CanonicalMessage] {
            let layout = RequestSlotLayout()
            let prefix = OrderedSystemContext(state)
            if preparedPrefix != nil {
                for message in preparedPrefix { layout.Add(RequestSlot.A, message) }
            }
            for entry in prefix {
                if entry.Key.Role == MessageRole.System && entry.Key.Name == nil {
                    if preparedPrefix == nil { layout.Add(RequestSlot.A, entry.Value.Message) }
                } else { layout.Add(RequestSlot.C, entry.Value.Message) }
            }
            let chat = RequestChatBySlot(state)
            for slot in RequestSlotLayout.Slots {
                for message in chat[slot] { layout.Add(slot, message) }
                if slot == RequestSlot.P && requestOnly != nil {
                    for message in requestOnly {
                        layout.Add(slot, message with { Durability = MessageDurability.RequestOnly })
                    }
                }
            }
            return layout.Build()
        }

        private func RequestChatBySlot(state ConversationProjection) ILookup[RequestSlot, CanonicalMessage] {
            let callSlots = Dictionary[ToolCall, RequestSlot](ReferenceEqualityComparer.Instance)
            let current Func[CanonicalMessage, bool] = message ->
                state.RequestRun != nil && object.ReferenceEquals(message.RequestRun, state.RequestRun)
            // Steering stays in F1 only until a later message of the run answers it; it is then history (E).
            var answered = -1
            for index in 0 ... state.ChatMessages.Count {
                let message = state.ChatMessages[index]
                if current(message) && message.Slot != RequestSlot.F1 { answered = index }
            }
            var position = -1
            return state.ChatMessages.ToLookup(message -> {
                position++
                if let owner = message.PairedCall {
                    if callSlots.TryGetValue(owner, out let ownerSlot) { return ownerSlot }
                }
                let slot = if current(message) {
                    if message.Slot == RequestSlot.F1 && position < answered { RequestSlot.E } else { message.Slot ?? RequestSlot.E }
                } else { RequestSlot.C }
                if let calls = message.ToolCalls {
                    for call in calls { callSlots[call] = slot }
                }
                return slot
            })
        }

        private func OrderedSystemContext(state ConversationProjection)
            IEnumerable[KeyValuePair[SystemContextSlot, SystemContextMessage]] ->
            state.SystemContextMessages.OrderBy(entry -> if entry.Key.Role == MessageRole.System { 0 } else { 1 })
                .ThenBy(entry -> entry.Key.Name, StringComparer.Ordinal)

        internal func Write(writer Utf8JsonWriter, state ConversationProjection,
                            requestOnly IReadOnlyList[CanonicalMessage]? = nil, options HistoryPreparationOptions? = nil,
                            preparedPrefix ImmutableList[CanonicalMessage]? = nil) {
            if options != nil {
                HistoryPreparation.WriteMessages(writer, BuildRequestMessages(state, preparedPrefix, requestOnly), options)
                return
            }
            let history = if requestOnly == nil { state.ChatMessages } else {
                state.ChatMessages.AddRange(requestOnly.Select(message -> message with { Durability = MessageDurability.RequestOnly }))
            }
            writer.WriteStartArray()
            for slot in OrderedSystemContext(state) {
                CanonicalMessageJson.Write(writer, slot.Value.Message, modelVisible: true)
            }
            for message in RepairToolPairs(history).Messages {
                CanonicalMessageJson.Write(writer, message, modelVisible: true)
            }
            writer.WriteEndArray()
        }
    }
}
