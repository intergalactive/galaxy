package Galaxy.Runtime

import Galaxy.Base.Configuration
import Galaxy.Base.Redaction
import Galaxy.Base.Replay
import Galaxy.Runtime.Core
import Galaxy.Runtime.Replay
import System
import System.Collections.Generic
import System.Text.Json.Nodes

internal sealed class ReplayTransportFactory : IModelReplayFactory {
    public prop FeatureId string -> "replay"

    public func Create(launch LaunchConfiguration, redaction RedactionFilter) Func[ModelReplayRequest, ModelReplayReply?]? {
        guard let index = launch.ReplayIndex else { return nil }
        return ReplayTransport(ReplayMatcher(index, redaction)).Dispatch
    }

    shared {
        internal func Compare(matcher ReplayMatcher, request ModelReplayRequest) ReplayMatch {
            let options = ReplayNormalizationOptions(request.WorkingDirectory, request.SessionDirectory,
                windowsPathFlavor: request.WindowsPathFlavor)
            let origins = if let projected = request.RelocatedImages {
                let result = Dictionary[int32, RelocatedImageOrigin]()
                for entry in projected {
                    let (resultIndex, imageIndex) = entry.Value
                    result.Add(entry.Key, RelocatedImageOrigin(resultIndex, imageIndex))
                }
                result
            } else { nil }
            return matcher.Match(JsonObject.Create(request.ComparisonBody)!!, options, request.ShellToolName, origins)
        }
    }

    private sealed class ReplayTransport(matcher ReplayMatcher) {
        internal func Dispatch(request ModelReplayRequest) ModelReplayReply? {
            guard let renderer = ReplayReplyRenderers.Find(request.Wire) else { return nil }
            let match = Compare(matcher, request)
            if match is ReplayMatchedHold { return ModelReplayReply.Hold }
            let reply = switch match {
                case answer is ReplayMatchedReply: RenderReply(renderer, request, answer)
                case error is ReplayMatchedError: renderer.RenderError(error.Error, error.Mappings)
                default: nil
            }
            return if reply != nil { ModelReplayReply(reply.Status, reply.Headers, reply.Body) } else { nil }
        }

        private func RenderReply(renderer IReplayReplyRenderer, request ModelReplayRequest, answer ReplayMatchedReply) ReplayWireReply? {
            var conversation ReplayReplyConversation? = nil
            if !answer.Reply.ToolCalls.IsEmpty {
                if let session = request.Session {
                    if session.GetOrAdd(request.AgentId, answer.Conversation, () -> ReplayReplyConversation()) is not ReplayReplyConversation state {
                        return nil
                    }
                    conversation = state
                }
            }
            return renderer.Render(answer.Reply, ReplayReplyContext(request.WireModel, true, answer.Mappings, conversation))
        }
    }
}
