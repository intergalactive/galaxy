package Galaxy.Runtime.Core.Events

import Galaxy.Base.Protocol
import System
import System.Collections.Generic

// One queue per attachment claim. All operations run under the engine routing gate.
internal sealed class CreateEventGate {
    private data class Entry(Body ReadOnlyMemory[uint8], Snapshot string?, EventId string?)
    private let entries LinkedList[Entry] = LinkedList[Entry]()
    private let snapshots Dictionary[string, LinkedListNode[Entry]] = Dictionary[string, LinkedListNode[Entry]](StringComparer.Ordinal)
    private let eventIds HashSet[string] = HashSet[string](StringComparer.Ordinal)
    private var bytes int64

    internal func TryAdd(body ReadOnlyMemory[uint8], snapshot string? = nil, eventId string? = nil) bool {
        if eventId != nil && eventIds.Contains(eventId) { return true }
        if snapshot != nil && snapshots.Remove(snapshot, out let old) {
            entries.Remove(old)
            bytes -= old.Value.Body.Length
            if let replaced = old.Value.EventId { let _ = eventIds.Remove(replaced) }
        }
        if entries.Count >= EventCoreLimits.PendingDeliveryEntries ||
            body.Length > EventCoreLimits.PendingDeliveryBytes - bytes { return false }
        let node = entries.AddLast(Entry(body, snapshot, eventId))
        if snapshot != nil { snapshots.Add(snapshot, node) }
        if eventId != nil { let _ = eventIds.Add(eventId) }
        bytes += body.Length
        return true
    }

    internal func Copy() CreateEventGate {
        let copy = CreateEventGate()
        for entry in entries { let _ = copy.TryAdd(entry.Body, entry.Snapshot, entry.EventId) }
        return copy
    }

    internal func AppendTo(destination List[ReadOnlyMemory[uint8]]) {
        for entry in entries { destination.Add(entry.Body) }
    }

    internal func EnqueueTo(writer OutboundFrameWriter, exceptEventId string?) {
        for entry in entries {
            if exceptEventId != nil && entry.EventId == exceptEventId { continue }
            if !writer.TryEnqueue(entry.Body) { return }
        }
    }

    internal func EnqueueTo(writer OutboundFrameWriter) -> EnqueueTo(writer, nil)

    shared {
        internal func IsStreamingOnly(type string) bool ->
            type is "assistant.message_start" or "assistant.message_delta" or "assistant.reasoning_delta" or
                "assistant.tool_call_delta" or "assistant.streaming_delta"

        internal func Survives(type string, ephemeral bool) bool ->
            !ephemeral || IsStreamingOnly(type) ||
                type is "user.message" or "user_input.requested" or "user_input.completed" or
                    "external_tool.completed" or "session.managed_settings_resolved" or
                    "session.custom_agents_updated" or "session.warning"

        internal func SnapshotKey(type string, ephemeral bool) string? ->
            if ephemeral && type is ("session.managed_settings_resolved" or "session.custom_agents_updated") {
                type
            } else { nil }
    }
}
