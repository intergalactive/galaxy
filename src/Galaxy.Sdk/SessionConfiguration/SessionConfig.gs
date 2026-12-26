package Galaxy.Sdk

import Galaxy.Contracts
import System
import System.Collections.Generic
import System.Text.Json

public sealed class SessionConfig {
    internal prop WireSessionId OptionalSessionCreateParamsSessionId { get; private set; }
    internal prop SubAgentStreamingOverride bool? { get; private set; }

    public prop Model string?
    public prop SessionId string? {
        get { return WireSessionId.Value }
        set { WireSessionId = OptionalSessionCreateParamsSessionId(value) }
    }
    public prop Tools IReadOnlyList[JsonElement]?
    public prop AvailableTools IReadOnlyList[string]?
    public prop ExcludedTools IReadOnlyList[string]?
    public prop SystemMessage SystemMessageConfig?
    public prop WorkingDirectory string?
    public prop Streaming bool?
    public prop IncludeSubAgentStreamingEvents bool {
        get { return SubAgentStreamingOverride ?? true }
        set { SubAgentStreamingOverride = value }
    }
    public prop OnEvent Action[SessionEvent]?
    public prop Provider ProviderConfig?
}

public enum SystemMessageMode { Append, Replace }

public sealed class SystemMessageConfig {
    public prop Mode SystemMessageMode?
    public prop Content string?

    internal func ToWire() SessionCreateSystemMessage {
        let result = SessionCreateSystemMessage()
        if Mode == SystemMessageMode.Replace {
            if Content == nil {
                throw ArgumentException("A replacement system message requires content.", nameof(Content))
            }
            result.Mode = SessionCreateSystemMessageMode(SessionCreateSystemMessageMode.Replace)
        } else if Mode == SystemMessageMode.Append {
            result.Mode = SessionCreateSystemMessageMode(SessionCreateSystemMessageMode.Append)
        } else if Mode != nil {
            throw ArgumentException("Unsupported system message mode.")
        }
        if let content = Content {
            result.Content = JsonSerializer.SerializeToElement(content, RpcJsonContext.Default.String)
        }
        return result
    }
}
