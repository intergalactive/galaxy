package Galaxy.Runtime.Replay.Tests

import Galaxy.Runtime.Replay
import System.Collections.Generic
import Xunit

// Keep the production API shape so all fixture entry points exercise this property, not just golden snapshots.
internal shared class ReplayRequestNormalizer {
    internal prop Rules IReadOnlyList[IReplayNormalizationRule] -> Galaxy.Runtime.Replay.ReplayRequestNormalizer.Rules

    internal func NormalizeJson(
        requestJson string,
        options ReplayNormalizationOptions? = nil,
        headers IReadOnlyDictionary[string, string]? = nil,
        endpoint string? = nil
    ) NormalizedReplayRequest -> Normalize(ReplayRequestInput.Parse(requestJson, headers, endpoint), options)

    internal func Normalize(input ReplayRequestInput, options ReplayNormalizationOptions? = nil) NormalizedReplayRequest {
        AssertBuiltInFixedPoints(input, options)
        return Galaxy.Runtime.Replay.ReplayRequestNormalizer.Normalize(input, options)
    }

    internal func AssertBuiltInFixedPoints(input ReplayRequestInput, options ReplayNormalizationOptions?) {
        let basis = options ?? ReplayNormalizationOptions.Default
        let roots = HashSet[string]([]string{basis.WorkingDirectory, "/", "/repo"})
        for root in roots {
            // Arbitrary caller callbacks need not be idempotent and can have observable side effects.
            let builtIns = ReplayNormalizationOptions(workingDirectory: root, sessionDirectory: basis.SessionDirectory,
                windowsPathFlavor: basis.WindowsPathFlavor)
            let normalized = Galaxy.Runtime.Replay.ReplayRequestNormalizer.Normalize(input, builtIns)
            AssertFixedPoint(normalized, builtIns, "Working directory: $root")
        }
    }

    internal func AssertFixedPoint(normalized NormalizedReplayRequest, options ReplayNormalizationOptions, label string) {
        let again = Galaxy.Runtime.Replay.ReplayRequestNormalizer.Normalize(normalized.ToReplayInput(), options)
        let first = normalized.ToJson()
        let second = again.ToJson()
        Assert.True(first == second, "$label\nFirst: $first\nSecond: $second")
        let comparison = Galaxy.Runtime.Replay.ReplayRequestComparer.Compare(normalized, again)
        Assert.True(comparison.IsEqual, "$label\n${comparison.FormatReport()}")
    }
}

internal shared class ReplayRequestComparer {
    internal func Compare(expected NormalizedReplayRequest, actual NormalizedReplayRequest) ReplayComparisonResult ->
        Galaxy.Runtime.Replay.ReplayRequestComparer.Compare(expected, actual)

    internal func CompareRaw(expectedJson string, actualJson string, options ReplayNormalizationOptions? = nil) ReplayComparisonResult {
        ReplayRequestNormalizer.AssertBuiltInFixedPoints(ReplayRequestInput.Parse(expectedJson), options)
        ReplayRequestNormalizer.AssertBuiltInFixedPoints(ReplayRequestInput.Parse(actualJson), options)
        return Galaxy.Runtime.Replay.ReplayRequestComparer.CompareRaw(expectedJson, actualJson, options)
    }
}
