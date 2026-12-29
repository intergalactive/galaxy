package Galaxy.Runtime.Core

import Galaxy.Base.Configuration
import Galaxy.Base.Redaction
import Galaxy.Runtime.Core.Providers
import System
import System.Collections.Generic
import System.IO
import System.Net.Http
import System.Text.Json

public interface IModelReplayFactory : IFeatureHook {
    func Create(launch LaunchConfiguration, redaction RedactionFilter) Func[ModelReplayRequest, ModelReplayReply?]?;
}

public sealed class ModelReplayWireRequest {
    public let Target Uri
    public let Method HttpMethod
    public let Body ReadOnlyMemory[uint8]

    internal init(attempt ProviderAttempt) {
        Target = Uri(attempt.Url.GetComponents(UriComponents.SchemeAndServer | UriComponents.Path, UriFormat.UriEscaped))
        Method = attempt.Method
        Body = attempt.WireBody
    }
}

public sealed class ModelReplaySession {
    private let gate object = Object()
    private var states Dictionary[(string?, int32), object]? = nil
    private var closed bool

    internal init() {}

    public func GetOrAdd(agentId string?, recordingConversation int32, create Func[object]) object? {
        lock gate {
            if closed { return nil }
            let key = (agentId, recordingConversation)
            let active = states ?? Dictionary[(string?, int32), object]()
            if active.TryGetValue(key, out let state) { return state }
            let value = create()
            active.Add(key, value)
            states = active
            return value
        }
    }

    internal prop Count int32 {
        get {
            lock gate { return states?.Count ?? 0 }
        }
    }

    internal func Close() {
        lock gate {
            closed = true
            states = nil
        }
    }
}

public sealed class ModelReplayRequest {
    public let CanonicalBody JsonElement
    public let ComparisonBody JsonElement
    public let RelocatedImages IReadOnlyDictionary[int32, (int32, int32)]?
    public let WireRequest ModelReplayWireRequest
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
    public let Session ModelReplaySession?

    internal init(attempt ProviderAttempt, turn ProviderTurn, context TurnAttemptContext) {
        CanonicalBody = attempt.CanonicalBody
        ComparisonBody = attempt.ChatProjection?.Body ?? CanonicalBody
        if let projected = attempt.ChatProjection {
            let origins = Dictionary[int32, (int32, int32)]()
            for entry in projected.Relocations {
                origins.Add(entry.Key, (entry.Value.ResultIndex, entry.Value.ImageIndex))
            }
            RelocatedImages = origins
        } else { RelocatedImages = nil }
        WireRequest = ModelReplayWireRequest(attempt)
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
        Session = context.ReplayEnvironment?.Session
    }
}

public sealed class ModelReplayReply {
    internal let Status int32
    internal let Headers IReadOnlyDictionary[string, []string]
    internal let Body []uint8
    internal var OpenBodyForTest Func[Stream]? = nil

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
