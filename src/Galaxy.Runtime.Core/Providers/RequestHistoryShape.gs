package Galaxy.Runtime.Core.Providers

import Galaxy.Runtime.Core.Agent
import System
import System.Collections.Generic
import System.Collections.Immutable
import System.Linq

internal data class RequestHistoryShape(ScaleImages bool = false, OmitBinaryCount int32 = 0, StripReasoning bool = false,
                                        OmitCorruptImages bool = false)

internal shared class RequestHistoryShaping {
    private const OmittedAttachment string = "[Attachment omitted]"

    internal func IsBinary(part ContentPart) bool -> part is (ImagePart or FilePart)

    private func IsVisibleUserPart(part ContentPart) bool ->
        IsBinary(part) || (part is TextPart text && !string.IsNullOrWhiteSpace(text.Text))

    internal func IsHistorical(message CanonicalMessage, index int32, boundary int32) bool ->
        index < boundary && message.Durability != MessageDurability.RequestOnly

    internal func RequiresReplayBlocks(message CanonicalMessage) bool ->
        message.ReasoningBlocks?.IsSignatureBound == true || message.ServerTools != nil

    internal func CanOmitBinary(message CanonicalMessage, index int32, boundary int32) bool ->
        IsHistorical(message, index, boundary) && !RequiresReplayBlocks(message)

    internal func CanStripReasoning(message CanonicalMessage, index int32, boundary int32) bool ->
        IsHistorical(message, index, boundary) && !RequiresReplayBlocks(message) && message.Role == MessageRole.Assistant &&
        (message.ReasoningText != nil || message.ReasoningOpaque != nil || message.ReasoningBlocks != nil || message.EncryptedContent != nil)

    internal func Apply(history ImmutableList[CanonicalMessage], shape RequestHistoryShape,
                        resize Func[ImagePart, ImagePart?]?, report Action[int32]?,
                        inspect Action[int32]?) ImmutableList[CanonicalMessage] {
        var boundary = history.Count - 1
        while boundary >= 0 && (history[boundary].Role != MessageRole.User ||
            history[boundary].Durability == MessageDurability.RequestOnly ||
            ContinuationNudge.IsSource(history[boundary].Source?.Kind)) { boundary-- }
        while boundary > 0 && history[boundary - 1].Role == MessageRole.User { boundary-- }
        let canScale = shape.ScaleImages && resize != nil
        let outgoing = ImmutableList.CreateBuilder[CanonicalMessage]()
        var changed = false
        var removed = 0
        var removable = 0
        for i in 0 ... history.Count {
            var message = history[i]
            let canOmit = CanOmitBinary(message, i, boundary)
            let omitImages = shape.OmitCorruptImages && !RequiresReplayBlocks(message)
            if message.Content is PartsContent parts && (canOmit || canScale || omitImages) {
                var kept List[ContentPart]? = nil
                for j in 0 ... parts.Value.Count {
                    let part = parts.Value[j]
                    if omitImages && part is ImagePart {
                        if kept == nil { kept = List[ContentPart](parts.Value.Take(j)) }
                        kept.Add(TextPart("[Image omitted]"))
                        continue
                    }
                    if canOmit && IsBinary(part) {
                        removable++
                        if removed < shape.OmitBinaryCount {
                            if kept == nil { kept = List[ContentPart](parts.Value.Take(j)) }
                            removed++
                            continue
                        }
                    }
                    if canScale && !RequiresReplayBlocks(message) && part is ImagePart image &&
                        image.Url.StartsWith("data:image/", StringComparison.OrdinalIgnoreCase) {
                        if let scaled = resize?.Invoke(image) {
                            if scaled.Url.Length < image.Url.Length {
                                if kept == nil { kept = List[ContentPart](parts.Value.Take(j)) }
                                kept.Add(ImagePart(scaled.Url, image.Detail, image.CacheControl,
                                    image.Description, image.Screenshot, image.SourceImageIndex))
                                continue
                            }
                        }
                    }
                    kept?.Add(part)
                }
                if kept != nil {
                    changed = true
                    // A user turn with no visible content can disappear and merge signed assistant turns.
                    message = message with { Content = if message.Role == MessageRole.User && !kept.Any(part -> IsVisibleUserPart(part)) {
                        TextContent(OmittedAttachment)
                    } else if kept.Count == 0 {
                        TextContent("")
                    } else { PartsContent(kept) } }
                }
            }
            if shape.StripReasoning && CanStripReasoning(message, i, boundary) {
                changed = true
                message = message with { ReasoningText = nil, ReasoningOpaque = nil, ReasoningBlocks = nil,
                    ReasoningWireField = nil, EncryptedContent = nil }
            }
            outgoing.Add(message)
        }
        if removed != 0 { report?.Invoke(removed) }
        inspect?.Invoke(removable)
        return if changed { outgoing.ToImmutable() } else { history }
    }
}
