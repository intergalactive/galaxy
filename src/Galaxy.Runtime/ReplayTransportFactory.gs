package Galaxy.Runtime

import Galaxy.Base.Configuration
import Galaxy.Base.Redaction
import Galaxy.Base.Replay
import Galaxy.Runtime.Core
import Galaxy.Runtime.Replay
import System
import System.Buffers
import System.Collections.Generic
import System.Text.Json
import System.Text.Json.Nodes

internal sealed class ReplayTransportFactory : IModelReplayFactory {
    public prop FeatureId string -> "replay"
    private const NestingLimit int32 = 1000

    public func Create(launch LaunchConfiguration, redaction RedactionFilter) Func[ModelReplayRequest, ModelReplayReply?]? {
        guard let index = launch.ReplayIndex else { return nil }
        return ReplayTransport(ReplayMatcher(index, redaction), index).Dispatch
    }

    shared {
        internal func Compare(matcher ReplayMatcher, request ModelReplayRequest, missOnly bool = false) ReplayMatch {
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
            return matcher.Match(JsonObject.Create(request.ComparisonBody)!!, options, request.ShellToolName, origins, missOnly)
        }
    }

    private sealed class ReplayTransport(matcher ReplayMatcher, index RecordingIndex) {
        internal func Dispatch(request ModelReplayRequest) ModelReplayReply? {
            guard let renderer = ReplayReplyRenderers.Find(request.Wire) else { return Unrenderable(request) }
            let match = Compare(matcher, request)
            if match is ReplayMatchedReply answer {
                let reply = RenderReply(renderer, request, answer)
                return if reply != nil {
                    ModelReplayReply.Answer(reply.Status, reply.Headers, reply.Body, answer.Conversation, answer.ReplyIndex)
                } else { Unrenderable(request) }
            }
            if match is ReplayMatchedError error {
                let reply = renderer.RenderError(error.Error, error.Mappings)
                return ModelReplayReply.Answer(reply.Status, reply.Headers, reply.Body, error.Conversation, Terminal(error.Conversation))
            }
            if match is ReplayMatchedHold hold { return ModelReplayReply.HoldAt(hold.Conversation, Terminal(hold.Conversation)) }
            if match is ReplayMatchMiss miss { return Missed(miss) }
            return nil
        }

        // A call that cannot be rendered is a miss that reports the live message count and closest candidate.
        private func Unrenderable(request ModelReplayRequest) ModelReplayReply? ->
            if Compare(matcher, request, missOnly: true) is ReplayMatchMiss miss { Missed(miss) } else { nil }

        private func Missed(miss ReplayMatchMiss) ModelReplayReply -> ModelReplayReply.Missed(miss.Messages, Closest(miss.Closest))

        // A terminal error or hold answers after the conversation's last message.
        private func Terminal(conversation int32) int32 -> index.Recording.Conversations[conversation].Messages.Length

        private func Closest(closest ReplayClosest?) ModelReplayClosest? ->
            if let found = closest {
                ModelReplayClosest(found.Conversation, found.Position, ToElement(found.Expected), ToElement(found.Actual))
            } else { nil }

        private func ToElement(node JsonNode?) JsonElement? {
            if node == nil { return nil }
            let buffer = ArrayBufferWriter[uint8]()
            using let writer = Utf8JsonWriter(buffer)
            node.WriteTo(writer)
            writer.Flush()
            return JsonElement.Parse(buffer.WrittenSpan, JsonDocumentOptions{MaxDepth: NestingLimit})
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
