package Galaxy.Runtime.Core

import Galaxy.Base.Configuration
import Galaxy.Base.Redaction
import Galaxy.Runtime.Core.Providers
import System
import System.Collections.Generic
import System.Text.Json

public interface IModelReplayFactory : IFeatureHook {
    func Create(launch LaunchConfiguration, redaction RedactionFilter) Func[ModelReplayRequest, ModelReplayReply?]?;
}

public sealed class ModelReplayRequest {
    public let CanonicalBody JsonElement
    public let WireBody ReadOnlyMemory[uint8]
    public let Wire string
    public let WireModel string
    public let SessionId string?
    public let AgentId string?
    public let InteractionId string?
    public let InteractionType string
    public let EffortPhase string
    public let WorkingDirectory string
    public let SessionDirectory string
    public let ShellToolName string
    public let WindowsPathFlavor bool

    internal init(attempt ProviderAttempt, turn ProviderTurn, context TurnAttemptContext) {
        CanonicalBody = attempt.CanonicalBody
        WireBody = attempt.WireBody
        Wire = turn.Route.ClientKind ?? ""
        WireModel = turn.Model.WireModel
        SessionId = context.Origin?.SessionId
        AgentId = context.Origin?.AgentId
        InteractionId = context.Origin?.InteractionId
        InteractionType = attempt.Metadata.InteractionType
        EffortPhase = context.Phase
        WorkingDirectory = context.ReplayEnvironment?.WorkingDirectory ?? ""
        SessionDirectory = context.ReplayEnvironment?.SessionDirectory ?? ""
        ShellToolName = context.ReplayEnvironment?.ShellToolName ?? "bash"
        WindowsPathFlavor = context.ReplayEnvironment?.WindowsPathFlavor ?? false
    }
}

public sealed class ModelReplayReply {
    internal let Status int32
    internal let Headers IReadOnlyDictionary[string, []string]
    internal let Body []uint8

    public init(status int32, headers IReadOnlyDictionary[string, []string], body []uint8) {
        Status = status
        Headers = headers
        Body = body
    }

    shared {
        public let Hold ModelReplayReply = ModelReplayReply(0, System.Collections.Immutable.ImmutableDictionary[string, []string].Empty,
            Array.Empty[uint8]())
    }
}
