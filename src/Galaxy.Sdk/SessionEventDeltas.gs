package Galaxy.Sdk

import Galaxy.Contracts
import System
import System.Text
import System.Text.Json

public shared class SessionEventDeltas {
    // Keep one buffer per message or reasoning stream; final content supersedes its deltas.
    public func TryAppend(event SessionEvent, content StringBuilder) bool {
        if event == nil { throw ArgumentNullException("event") }
        if content == nil { throw ArgumentNullException("content") }
        if event.Type != "assistant.message_delta" && event.Type != "assistant.reasoning_delta" { return false }
        let data = event.RawData
        if data.ValueKind != JsonValueKind.Object || !data.TryGetProperty("deltaContent", out let delta) { return false }
        if delta.ValueKind != JsonValueKind.String { return false }
        try {
            let _ = content.Append(delta.GetString())
            return true
        } catch (InvalidOperationException) {
            return false
        }
    }
}
