package Galaxy.Runtime.Core.Providers

import Galaxy.Base.Network
import Galaxy.Base.Strings
import Galaxy.Runtime.Core.Events
import System
import System.Globalization
import System.Text.Json

internal data class SizeRecoveryState(Shape RequestHistoryShape, ReactiveStage int32 = 0)

internal data class SizeRecoveryCandidate(Bytes int32, RemovableBinaries int32, RemovedBinaries int32, ImageParts int32 = 0)

internal data class SizeRecoveryDecision(State SizeRecoveryState, RemovedBinaries int32, Notice string? = nil,
                                         Reason string = RequestSizeRecovery.Reason)

internal data class UploadRetry(Stage int32, Repeat ProviderAttempt? = nil, Reduction SizeRecoveryDecision? = nil)

internal shared class RequestSizeRecovery {
    internal const Reason string = "request_too_large"
    internal const DelaySeconds float64 = 1.0

    internal func Supports(wire string?) bool -> wire is (ClientKind.Chat or ClientKind.Anthropic)

    internal func IsStructuredUploadTimeout(provider ProviderKind, status int32, error WireError) bool ->
        provider == ProviderKind.GitHubCopilot && status == 408 &&
            (error.Code == "user_request_timeout" || error.DetailsCode == "user_request_timeout")

    internal func BinaryParts(wire JsonElement) (bool, int32) {
        let messages = ProjectionField.Member(wire, "messages")
        if messages.ValueKind != JsonValueKind.Array { return (false, 0) }
        var hasFile = false
        var images = 0
        for message in messages.EnumerateArray() {
            CountContent(ProjectionField.Member(message, "content"), ref hasFile, ref images)
        }
        return (hasFile || images != 0, images)
    }

    private func CountContent(content JsonElement, ref hasFile bool, ref images int32) {
        if content.ValueKind != JsonValueKind.Array { return }
        for part in content.EnumerateArray() {
            let kind = ProjectionField.Text(part, "type")
            if kind is ("image_url" or "image") { images++ }
            else if kind is ("file" or "document") { hasFile = true }
            else if kind == "tool_result" { CountContent(ProjectionField.Member(part, "content"), ref hasFile, ref images) }
        }
    }

    internal func CorruptImages(state SizeRecoveryState, images int32,
                                build Func[RequestHistoryShape, SizeRecoveryCandidate]) SizeRecoveryDecision? {
        if images == 0 || state.Shape.OmitCorruptImages { return nil }
        let shape = state.Shape with { OmitCorruptImages = true }
        return if build(shape).ImageParts < images {
            SizeRecoveryDecision(state with { Shape = shape }, 0, Reason: "image_error")
        } else { nil }
    }

    internal func IsCorruptImage(status int32, error WireError) bool {
        if status != 400 { return false }
        let message = error.StructuredMessage ?? error.TopLevelMessage
        return message != nil && (message.Contains("does not represent a valid image", StringComparison.OrdinalIgnoreCase) ||
            message.Contains("could not process image", StringComparison.OrdinalIgnoreCase) ||
            message.Contains("image media type not supported", StringComparison.OrdinalIgnoreCase) ||
            message.Contains("invalid image data: the image could not be decoded", StringComparison.OrdinalIgnoreCase))
    }

    internal func PreSend(state SizeRecoveryState, limit int32, bytes int32, chat bool, hasBinary bool,
                          hasResizer bool, build Func[RequestHistoryShape, SizeRecoveryCandidate]) SizeRecoveryDecision? {
        if bytes <= limit || (chat && !hasBinary) { return nil }
        return Fit(state, limit, bytes, chat, hasResizer, build, preSend: true)
    }

    internal func Reactive(state SizeRecoveryState, bytes int32, status int32, hasBinary bool, hasResizer bool,
                           build Func[RequestHistoryShape, SizeRecoveryCandidate]) SizeRecoveryDecision? {
        if !hasBinary || status is not (400 or 413) { return nil }
        for i in state.ReactiveStage ... 2 {
            let target = if i == 0 { ProviderSizeLimits.VertexBytes } else { ProviderSizeLimits.BedrockBytes }
            let next = Fit(state with { ReactiveStage = i + 1 }, target, bytes, false, hasResizer, build, preSend: false)
            if next != nil { return next }
        }
        return nil
    }

    internal func Upload(stage int32, state SizeRecoveryState, bytes int32,
                         build Func[RequestHistoryShape, SizeRecoveryCandidate]) UploadRetry? {
        let original = state.Shape
        if stage < 2 && original.OmitBinaryCount < int32.MaxValue {
            let shape = original with { OmitBinaryCount = int32.MaxValue }
            let result = build(shape)
            let removed = result.RemovedBinaries - original.OmitBinaryCount
            if removed > 0 && result.Bytes < bytes {
                return UploadRetry(2, Reduction: SizeRecoveryDecision(state with { Shape = shape }, removed))
            }
        }
        if stage < 3 && !original.StripReasoning {
            let shape = original with { StripReasoning = true }
            if build(shape).Bytes < bytes {
                return UploadRetry(3, Reduction: SizeRecoveryDecision(state with { Shape = shape }, 0,
                    "Removed reasoning from earlier turns."))
            }
        }
        return nil
    }

    private func Fit(state SizeRecoveryState, limit int32, bytes int32, requireRemovableBinary bool, hasResizer bool,
                     build Func[RequestHistoryShape, SizeRecoveryCandidate], preSend bool) SizeRecoveryDecision? {
        let original = state.Shape
        if requireRemovableBinary && original.OmitBinaryCount == int32.MaxValue { return nil }
        var shape = original
        var removed = 0
        var best = bytes
        if hasResizer && !shape.ScaleImages {
            let scaled = shape with { ScaleImages = true }
            let result = build(scaled)
            if requireRemovableBinary && result.RemovableBinaries <= original.OmitBinaryCount { return nil }
            if result.Bytes < best {
                shape = scaled
                best = result.Bytes
                if best <= limit { return Decision(state, shape, 0, preSend, bytes, limit, 3) }
            }
        }
        if shape.OmitBinaryCount < int32.MaxValue {
            let beforeOmission = shape
            var lower = shape.OmitBinaryCount
            var count = shape.OmitBinaryCount + 1
            while true {
                let omitted = shape with { OmitBinaryCount = count }
                let result = build(omitted)
                if requireRemovableBinary && result.RemovableBinaries <= original.OmitBinaryCount { return nil }
                if result.Bytes < best {
                    best = result.Bytes
                    shape = omitted
                    removed = Math.Max(0, result.RemovedBinaries - original.OmitBinaryCount)
                    if best <= limit {
                        // Keep enough history for a stricter recovery stage when possible.
                        var upper = count
                        while upper - lower > 1 {
                            let mid = lower + (upper - lower) / 2
                            let smaller = beforeOmission with { OmitBinaryCount = mid }
                            let sample = build(smaller)
                            if sample.Bytes < bytes && sample.Bytes <= limit {
                                upper = mid
                                shape = smaller
                                removed = Math.Max(0, sample.RemovedBinaries - original.OmitBinaryCount)
                            } else { lower = mid }
                        }
                        return Decision(state, shape, removed, preSend, bytes, limit, 4)
                    }
                }
                if count >= result.RemovableBinaries { break }
                lower = count
                count = NextCount(result.RemovableBinaries, count, original.OmitBinaryCount)
            }
        }
        if !shape.StripReasoning {
            let stripped = shape with { StripReasoning = true }
            let result = build(stripped)
            if result.Bytes < best && result.Bytes <= limit {
                return Decision(state, stripped, removed, preSend, bytes, limit, 5)
            }
        }
        return nil
    }

    private func NextCount(maximum int32, count int32, start int32) int32 ->
        int32(Math.Min(int64(maximum), int64(start) + (int64(count) - start) * 2))

    private func Decision(state SizeRecoveryState, shape RequestHistoryShape, removed int32, preSend bool,
                          bytes int32, limit int32, action int32) SizeRecoveryDecision ->
        SizeRecoveryDecision(state with { Shape = shape }, removed,
            if preSend { InterfaceStrings.Format(StringKeys.S06_089, []StringSlot{
                StringSlot("size", Megabytes(bytes)), StringSlot("limit", Megabytes(limit)),
                StringSlot("action", InterfaceStrings.Format(StringKeys.S06_089, action))
            }) } else { nil })

    private func Megabytes(bytes int32) string ->
        (decimal(bytes) / ProviderSizeLimits.Megabyte).ToString("0.######", CultureInfo.InvariantCulture)
}
