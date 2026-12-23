package Galaxy.Runtime.Core.Events

import System
import System.Collections.Generic
import System.Threading.Channels

internal class EventFilter(eventType string, includeSubAgents bool?) {
    internal let IncludeSubAgents bool =
        includeSubAgents ?? (eventType == "*" || eventType.StartsWith("subagent.", StringComparison.Ordinal))

    internal func Matches(record RecordedSessionEvent) bool ->
        (eventType == "*" || eventType == record.Type) && (IncludeSubAgents || record.AgentId == nil)
}

internal class TypedEventSubscription(snapshot []RecordedSessionEvent, live BroadcastEventSubscription) : IDisposable {
    internal let Snapshot IReadOnlyList[RecordedSessionEvent] = Array.AsReadOnly(snapshot)
    internal prop Reader ChannelReader[RecordedSessionEvent] -> live
    public func Dispose() -> live.Dispose()
}

internal enum EventHandlerTarget { Host, AutopilotObjective }

internal class HandlerEventSubscription(handle string, eventType string, includeSubAgents bool,
                                        target EventHandlerTarget, hostOwnerToken string?,
                                        live EventSubscription) : IDisposable {
    internal let Handle string = handle
    internal let EventType string = eventType
    internal let IncludeSubAgents bool = includeSubAgents
    internal let Target EventHandlerTarget = target
    internal let HostOwnerToken string? = hostOwnerToken
    internal prop Reader ChannelReader[RecordedSessionEvent] -> live.Reader
    public func Dispose() -> live.Dispose()
}
