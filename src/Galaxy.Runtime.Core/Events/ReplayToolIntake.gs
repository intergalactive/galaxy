package Galaxy.Runtime.Core.Events

import Galaxy.Contracts
import Galaxy.Runtime.Core.Providers
import System
import System.Collections.Generic
import System.Text.Json

internal data class ReplayToolScope(TurnId string?, InteractionId string?) {
    shared {
        internal func Read(data JsonElement) ReplayToolScope ->
            ReplayToolScope(NonEmpty(data, "turnId"), NonEmpty(data, "interactionId"))

        private func NonEmpty(data JsonElement, field string) string? {
            let value = ProjectionField.Text(data, field)
            return if string.IsNullOrEmpty(value) { nil } else { value }
        }
    }

    internal func ConflictsWith(other ReplayToolScope) bool ->
        (TurnId != nil && other.TurnId != nil && TurnId != other.TurnId) ||
        (InteractionId != nil && other.InteractionId != nil && InteractionId != other.InteractionId)
}

internal data class RejectedAssistantTools(Scope ReplayToolScope, Ids IReadOnlyList[string]) {
    shared {
        internal func Read(data JsonElement, requests IReadOnlyList[JsonElement]) RejectedAssistantTools? {
            var invalid = false
            for request in requests {
                if string.IsNullOrEmpty(ProjectionField.Text(request, "toolCallId")) {
                    invalid = true
                    break
                }
            }
            if !invalid { return nil }
            let ids = List[string]()
            for request in requests {
                let id = ProjectionField.Text(request, "toolCallId")
                if !string.IsNullOrEmpty(id) && ProjectionField.Text(ProjectionField.Member(request, "caller"), "callerId") == nil {
                    ids.Add(id)
                }
            }
            return RejectedAssistantTools(ReplayToolScope.Read(data), ids.AsReadOnly())
        }
    }
}

internal sealed class ReplayToolIntake {
    private let rejected Dictionary[string, HashSet[ReplayToolScope]] = Dictionary[string, HashSet[ReplayToolScope]](StringComparer.Ordinal)
    private let issued Dictionary[ToolCall, ReplayToolScope] = Dictionary[ToolCall, ReplayToolScope](ReferenceEqualityComparer.Instance)
    private var active ReplayToolScope?

    internal func ObserveTurn(envelope SessionEventEnvelope) {
        if envelope.Ephemeral == true || !string.IsNullOrEmpty(envelope.AgentId) { return }
        if envelope.Type == "assistant.turn_start" { active = ReplayToolScope.Read(envelope.Data) }
        else if envelope.Type == "assistant.turn_end" && ProjectionField.Text(envelope.Data, "turnId") == active?.TurnId {
            active = nil
        }
    }

    private func Resolve(correlation ReplayToolScope) ReplayToolScope {
        if let current = active {
            if !correlation.ConflictsWith(current) {
                return ReplayToolScope(correlation.TurnId ?? current.TurnId, correlation.InteractionId ?? current.InteractionId)
            }
        }
        return correlation
    }

    internal func Reject(assistant RejectedAssistantTools) {
        let correlation = Resolve(assistant.Scope)
        for id in assistant.Ids {
            if !rejected.TryGetValue(id, out var scopes) {
                scopes = HashSet[ReplayToolScope]()
                rejected.Add(id, scopes)
            }
            let _ = scopes.Add(correlation)
        }
    }

    internal func Issue(call ToolCall, correlation ReplayToolScope) {
        let resolved = Resolve(correlation)
        if resolved.TurnId != nil { issued.Add(call, resolved) }
    }

    internal func CanAccept(id string, completion ReplayToolScope) bool {
        if !rejected.TryGetValue(id, out let scopes) { return true }
        if completion.TurnId == nil { return false }
        // Missing correlation is not evidence that the completion belongs to another occurrence.
        for skipped in scopes {
            if !skipped.ConflictsWith(completion) { return false }
        }
        return true
    }

    internal func CanMatch(call ToolCall, completion ReplayToolScope) bool ->
        !rejected.ContainsKey(call.Id) || (issued.TryGetValue(call, out let correlation) &&
            correlation.TurnId == completion.TurnId && !correlation.ConflictsWith(completion))

    internal func Complete(call ToolCall) { let _ = issued.Remove(call) }
}
