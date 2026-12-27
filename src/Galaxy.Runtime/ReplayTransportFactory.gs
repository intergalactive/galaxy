package Galaxy.Runtime

import Galaxy.Base.Configuration
import Galaxy.Base.Redaction
import Galaxy.Runtime.Core
import Galaxy.Runtime.Replay
import System
import System.Collections.Concurrent
import System.Text.Json.Nodes

internal sealed class ReplayTransportFactory : IModelReplayFactory {
    public prop FeatureId string -> "replay"

    public func Create(launch LaunchConfiguration, redaction RedactionFilter) Func[ModelReplayRequest, ModelReplayReply?]? {
        guard let index = launch.ReplayIndex else { return nil }
        return ReplayTransport(ReplayMatcher(index, redaction)).Dispatch
    }

    private sealed class ReplayTransport(matcher ReplayMatcher) {
        private let conversations ConcurrentDictionary[(string?, string?, string?, int32), ReplayReplyConversation] =
            ConcurrentDictionary[(string?, string?, string?, int32), ReplayReplyConversation]()

        internal func Dispatch(request ModelReplayRequest) ModelReplayReply? {
            guard let renderer = ReplayReplyRenderers.Find(request.Wire) else { return nil }
            let options = ReplayNormalizationOptions(request.WorkingDirectory, request.SessionDirectory,
                windowsPathFlavor: request.WindowsPathFlavor)
            // Canonical history does not yet carry relocated-image provenance.
            let match = matcher.Match(JsonObject.Create(request.CanonicalBody)!!, options, request.ShellToolName)
            if match is ReplayMatchedHold { return ModelReplayReply.Hold }
            let reply = switch match {
                case answer is ReplayMatchedReply: renderer.Render(answer.Reply, ReplayReplyContext(request.WireModel,
                    true, answer.Mappings, conversations.GetOrAdd(
                        (request.SessionId, request.AgentId, request.InteractionId, answer.Conversation), _ -> ReplayReplyConversation())))
                case error is ReplayMatchedError: renderer.RenderError(error.Error, error.Mappings)
                default: nil
            }
            return if reply != nil { ModelReplayReply(reply.Status, reply.Headers, reply.Body) } else { nil }
        }
    }
}
