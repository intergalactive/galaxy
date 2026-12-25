package Galaxy.Runtime.Core.Events

import System
import System.Collections.Generic
import System.Collections.Immutable
import System.Linq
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

    internal func Within(active ReplayToolScope?) ReplayToolScope ->
        if active != nil && !ConflictsWith(active) {
            ReplayToolScope(TurnId ?? active.TurnId, InteractionId ?? active.InteractionId)
        } else { this }
}

internal data class RejectedAssistantTools(Scope ReplayToolScope, Keys IReadOnlyList[ToolPairKey]) {
    shared {
        internal func Read(data JsonElement, requests IReadOnlyList[JsonElement], requireInvalidId bool = false) RejectedAssistantTools? {
            if requireInvalidId && !requests.Any(request -> string.IsNullOrEmpty(ProjectionField.Text(request, "toolCallId"))) {
                return nil
            }
            let keys = List[ToolPairKey]()
            if ProjectionField.Flag(data, "interrupted") != true {
                for request in requests {
                    if let id = ProjectionField.Text(request, "toolCallId") {
                        if id != "" {
                            keys.Add(ToolPairKey(id, ProjectionField.Text(ProjectionField.Member(request, "caller"), "callerId")))
                        }
                    }
                }
            }
            return RejectedAssistantTools(ReplayToolScope.Read(data), keys.AsReadOnly())
        }
    }
}

internal sealed class ReplayToolIntake(rejected ImmutableDictionary[ToolPairKey, ImmutableHashSet[ReplayToolScope]]) {
    shared {
        internal let Empty ReplayToolIntake = ReplayToolIntake(ImmutableDictionary[ToolPairKey, ImmutableHashSet[ReplayToolScope]].Empty)
    }

    internal func Reject(assistant RejectedAssistantTools, active ReplayToolScope?) ReplayToolIntake {
        let correlation = assistant.Scope.Within(active)
        var index = rejected
        for key in assistant.Keys {
            let scopes = index.GetValueOrDefault(key) ?? ImmutableHashSet[ReplayToolScope].Empty
            index = index.SetItem(key, scopes.Add(correlation))
        }
        return ReplayToolIntake(index)
    }

    internal func HasRejected(key ToolPairKey) bool -> rejected.ContainsKey(key)

    internal func CanAccept(key ToolPairKey, completion ReplayToolScope) bool {
        if !rejected.TryGetValue(key, out let scopes) { return true }
        // Missing correlation is not evidence that the completion belongs to another occurrence.
        for skipped in scopes {
            if !skipped.ConflictsWith(completion) { return false }
        }
        return true
    }
}
