package Galaxy.Runtime.Core.Events

import Galaxy.Contracts
import System
import System.Collections.Generic
import System.Text.Json

// Owned by the event writer; only recorded usage contributes to the close snapshot.
internal sealed class SessionShutdownMetrics {
    private let models Dictionary[string, ModelMetric] = Dictionary[string, ModelMetric](StringComparer.Ordinal)
    private var elapsedMs float64

    internal func Observe(data JsonElement) {
        if data.TryGetProperty("responseOrigin", out _) { return }
        guard let model = EventEmissionFields.Text(data, "model") else { return }
        if !models.TryGetValue(model, out var metric) {
            metric = ModelMetric{
                Requests: ModelMetricRequests{Count: 0L},
                Usage: ModelMetricUsage{Input: 0L, Output: 0L, CacheRead: 0L, CacheWrite: 0L}
            }
            models.Add(model, metric)
        }
        metric.Requests!!.Count++
        let usage = metric.Usage!!
        usage.Input += Tokens(data, "inputTokens")
        usage.Output += Tokens(data, "outputTokens")
        usage.CacheRead += Tokens(data, "cacheReadTokens")
        usage.CacheWrite += Tokens(data, "cacheWriteTokens")
        if data.TryGetProperty("reasoningTokens", out let raw) && raw.ValueKind == JsonValueKind.Number &&
            raw.TryGetInt64(out let reasoning) {
            usage.Reasoning = (usage.Reasoning ?? 0L) + reasoning
        }
        if data.TryGetProperty("duration", out let duration) && duration.ValueKind == JsonValueKind.Number &&
            duration.TryGetDouble(out let ms) && double.IsFinite(ms) && ms > 0.0 {
            elapsedMs += ms
        }
    }

    private func Tokens(data JsonElement, field string) int64 ->
        if data.TryGetProperty(field, out let raw) && raw.ValueKind == JsonValueKind.Number &&
           raw.TryGetInt64(out let value) { value } else { 0L }

    internal func Build(startedAt DateTimeOffset, shutdownType string, runtimeInstanceId string,
                        errorReason string? = nil) SessionShutdownEventBuilder ->
        SessionShutdownEventBuilder(shutdownType,
            if elapsedMs >= float64(int64.MaxValue) { int64.MaxValue } else { int64(elapsedMs) },
            startedAt.ToUnixTimeMilliseconds(),
            SessionShutdownCodeChanges{LinesAdded: 0L, LinesRemoved: 0L, FilesModified: List[string]()}, models)
            .WithRuntimeInstanceId(runtimeInstanceId)
            .WithErrorReason(if shutdownType == "error" { errorReason ?? "Session shutdown failed" } else { nil })
}
