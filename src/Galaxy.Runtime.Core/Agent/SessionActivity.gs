package Galaxy.Runtime.Core

import Galaxy.Contracts
import System
import System.Collections.Generic

internal data class SessionActivityValue(State string, Since DateTimeOffset, ToolName string? = nil)

internal sealed class SessionActivity(clock TimeProvider, start DateTimeOffset) {
    private let gate object = Object()
    private let actions List[ActionScope] = List[ActionScope]()
    private let tools Dictionary[string, ActionScope] = Dictionary[string, ActionScope](StringComparer.Ordinal)
    private var current SessionActivityValue = SessionActivityValue(SessionMetadataActivityResultState.Idle, start)

    private sealed class ActionScope(owner SessionActivity, State string, ToolName string?) : IDisposable {
        public func Dispose() -> owner.End(this)
    }

    internal func Read() SessionActivityValue {
        lock gate { return current }
    }

    internal func Enter(state string) IDisposable {
        lock gate { return Begin(state, nil) }
    }

    internal func ObserveTool(eventType string, callId string, name string?) {
        lock gate {
            if eventType == "tool.execution_start" && name != nil && !tools.ContainsKey(callId) {
                tools.Add(callId, Begin(SessionMetadataActivityResultState.Tool, name))
            } else if eventType == "tool.execution_complete" && tools.Remove(callId, out let entry) {
                End(entry)
            }

            internal func ClearTools() {
                lock gate {
                    for entry in tools.Values { let _ = actions.Remove(entry) }
                    tools.Clear()
                    Refresh()
                }
            }
        }
    }

    private func Begin(state string, name string?) ActionScope {
        let entry = ActionScope(this, state, name)
        actions.Add(entry)
        Refresh()
        return entry
    }

    private func End(entry ActionScope) {
        lock gate {
            if actions.Remove(entry) { Refresh() }
        }
    }

    private func Refresh() {
        var state = SessionMetadataActivityResultState.Idle
        var name string? = nil
        for entry in actions {
            if state != SessionMetadataActivityResultState.Client ||
                entry.State == SessionMetadataActivityResultState.Client {
                state = entry.State
                name = entry.ToolName
            }
        }
        if state != current.State || name != current.ToolName {
            current = SessionActivityValue(state, clock.GetUtcNow(), name)
        }
    }
}
