package Galaxy.Runtime.Core.Providers

import Galaxy.Base.Strings
import Galaxy.Runtime.Core.Events
import System
import System.Globalization
import System.Text.Json

internal data class SizeRecoveryState(Shape RequestHistoryShape, ReactiveStage int32 = 0)

internal data class SizeRecoveryCandidate(Bytes int32, RemovableBinaries int32, RemovedBinaries int32)

internal data class SizeRecoveryDecision(State SizeRecoveryState, RemovedBinaries int32, Notice string? = nil)

internal shared class RequestSizeRecovery {
    internal const Reason string = "request_too_large"
    internal const DelaySeconds float64 = 1.0

    internal func Supports(wire string?) bool -> wire is (ClientKind.Chat or ClientKind.Anthropic)

    internal func HasBinaryParts(wire JsonElement) bool {
        let messages = ProjectionField.Member(wire, "messages")
        if messages.ValueKind != JsonValueKind.Array { return false }
        for message in messages.EnumerateArray() {
            if HasBinaryContent(ProjectionField.Member(message, "content")) { return true }
        }
        return false
    }

    private func HasBinaryContent(content JsonElement) bool {
        if content.ValueKind != JsonValueKind.Array { return false }
        for part in content.EnumerateArray() {
            let kind = ProjectionField.Text(part, "type")
            if kind is ("image_url" or "file" or "image" or "document") { return true }
            if kind == "tool_result" && HasBinaryContent(ProjectionField.Member(part, "content")) { return true }
        }
        return false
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
