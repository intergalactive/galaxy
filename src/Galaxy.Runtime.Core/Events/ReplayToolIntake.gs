package Galaxy.Runtime.Core.Events

import Galaxy.Contracts
import Galaxy.Runtime.Core.Providers
import System
import System.Collections.Generic
import System.Text.Json

internal sealed class ReplayToolIntake {
    private let rejected Dictionary[string, HashSet[string?]] = Dictionary[string, HashSet[string?]](StringComparer.Ordinal)
    private let issued Dictionary[ToolCall, string] = Dictionary[ToolCall, string](ReferenceEqualityComparer.Instance)
    private var activeTurn string?

    internal func ObserveTurn(envelope SessionEventEnvelope) {
        if envelope.Ephemeral == true || !string.IsNullOrEmpty(envelope.AgentId) { return }
        let turn = ProjectionField.Text(envelope.Data, "turnId")
        if envelope.Type == "assistant.turn_start" { activeTurn = turn }
        else if envelope.Type == "assistant.turn_end" && turn == activeTurn { activeTurn = nil }
    }

    internal func RejectAssistant(data JsonElement, requests IReadOnlyList[JsonElement]) bool {
        var invalid = false
        for request in requests {
            if string.IsNullOrEmpty(ProjectionField.Text(request, "toolCallId")) {
                invalid = true
                break
            }
        }
        if !invalid { return false }
        let turn = ProjectionField.Text(data, "turnId") ?? activeTurn
        for request in requests {
            let id = ProjectionField.Text(request, "toolCallId")
            if string.IsNullOrEmpty(id) || ProjectionField.Text(ProjectionField.Member(request, "caller"), "callerId") != nil { continue }
            if !rejected.TryGetValue(id, out var turns) {
                turns = HashSet[string?](StringComparer.Ordinal)
                rejected.Add(id, turns)
            }
            let _ = turns.Add(turn)
        }
        return true
    }

    internal func Issue(call ToolCall, turnId string?) {
        if let turn = turnId ?? activeTurn { issued.Add(call, turn) }
    }

    internal func CanMatch(call ToolCall, turnId string?) bool {
        if !rejected.TryGetValue(call.Id, out let turns) { return true }
        // A reused ID that belongs to a skipped event needs an exact, uncontested turn.
        return !string.IsNullOrEmpty(turnId) && !turns.Contains(turnId) &&
            issued.TryGetValue(call, out let turn) && turn == turnId
    }

    internal func Complete(call ToolCall) { let _ = issued.Remove(call) }
}
