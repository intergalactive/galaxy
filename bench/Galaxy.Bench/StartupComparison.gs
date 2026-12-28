package Galaxy.Bench

import System
import System.Globalization
import System.IO
import System.Text.Json

internal shared class StartupComparison {
    private const Cold string = "startup.cold_to_connect"
    private const First string = "startup.time_to_first_response"
    private let DiffMetrics []string = []string{DiffWorkload.Id, DiffWorkload.AllocatedId, DiffWorkload.ColdId}
    private let RequestMetrics []string = []string{RequestBuildWorkload.Id, RequestBuildWorkload.AllocatedId, RequestBuildWorkload.ColdId}
    private let SizeMetrics []string = []string{SizeRecoveryWorkload.Id, SizeRecoveryWorkload.AllocatedId, SizeRecoveryWorkload.ColdId}
    private let ImageMetrics []string = []string{ImageStageWorkload.Id, ImageStageWorkload.AllocatedId, ImageStageWorkload.ColdId}
    private let ToolResultMetrics []string = []string{
        ToolResultOwnershipWorkload.Id, ToolResultOwnershipWorkload.AllocatedId, ToolResultOwnershipWorkload.ColdId
    }

    internal func Record(reportPath string, baselineDir string, output TextWriter) {
        let json = File.ReadAllText(reportPath)
        using let report = JsonDocument.Parse(json)
        let root = report.RootElement
        let rid = ReadHeader(root)
        let _ = ReadStats(root, Cold)
        let _ = ReadStats(root, First)
        let _ = ReadHotPath(root, DiffMetrics)
        let _ = ReadHotPath(root, RequestMetrics)
        let _ = ReadHotPath(root, SizeMetrics)
        let _ = ReadHotPath(root, ImageMetrics)
        let _ = ReadHotPath(root, ToolResultMetrics)
        let _ = Directory.CreateDirectory(baselineDir)
        let path = Path.Combine(baselineDir, "$rid.json")
        File.WriteAllText(path, json)
        output.WriteLine("Recorded $rid startup baseline: $path")
    }

    internal func Compare(reportPath string, baselineDir string, tolerancePath string, enforce bool, output TextWriter) int32 {
        using let report = JsonDocument.Parse(File.ReadAllText(reportPath))
        let candidate = report.RootElement
        let rid = ReadHeader(candidate)
        let cold = ReadStats(candidate, Cold)
        let first = ReadStats(candidate, First)
        let diff = ReadHotPath(candidate, DiffMetrics)
        let request = ReadHotPath(candidate, RequestMetrics)
        let size = ReadHotPath(candidate, SizeMetrics)
        let images = ReadHotPath(candidate, ImageMetrics)
        let toolResults = ReadHotPath(candidate, ToolResultMetrics)
        output.WriteLine("## SDK stdio startup ($rid)")
        output.WriteLine()
        output.WriteLine("- `$Cold`: p50 ${Ms(cold.P50)}, p95 ${Ms(cold.P95)}")
        output.WriteLine("- `$First`: p50 ${Ms(first.P50)}, p95 ${Ms(first.P95)} (report only)")
        PrintHotPath(DiffMetrics, diff, output)
        PrintHotPath(RequestMetrics, request, output)
        PrintHotPath(SizeMetrics, size, output)
        PrintHotPath(ImageMetrics, images, output)
        PrintHotPath(ToolResultMetrics, toolResults, output)
        output.WriteLine()

        var path = Path.Combine(baselineDir, "$rid.json")
        if !enforce && !File.Exists(path) {
            let advisory = Path.Combine(baselineDir, "advisory", "$rid.json")
            if File.Exists(advisory) { path = advisory }
        }
        let notConfigured = enforce ? " Enforcement is not configured." : ""
        var baselineJson string
        try {
            baselineJson = File.ReadAllText(path)
        } catch (FileNotFoundException) {
            output.WriteLine("No recorded baseline for $rid; report only.$notConfigured")
            return 0
        } catch (DirectoryNotFoundException) {
            output.WriteLine("No recorded baseline for $rid; report only.$notConfigured")
            return 0
        }

        using let baseline = JsonDocument.Parse(baselineJson)
        let previous = baseline.RootElement
        if ReadHeader(previous) != rid {
            throw InvalidDataException("The startup baseline does not match the candidate RID.")
        }
        let reference = ReadStats(previous, Cold)
        let _ = ReadStats(previous, First)
        let previousDiff = ReadHotPath(previous, DiffMetrics)
        let previousRequest = ReadHotPath(previous, RequestMetrics)
        let previousSize = ReadHotPath(previous, SizeMetrics)
        let previousImages = ReadHotPath(previous, ImageMetrics)
        let previousToolResults = ReadHotPath(previous, ToolResultMetrics)
        if enforce && previousDiff != nil && diff == nil {
            throw InvalidDataException("Candidate report is missing the measured diff benchmark.")
        }
        if enforce && previousRequest != nil && request == nil {
            throw InvalidDataException("Candidate report is missing the measured request_build benchmark.")
        }
        if enforce && previousSize != nil && size == nil {
            throw InvalidDataException("Candidate report is missing the measured oversized_request_recovery benchmark.")
        }
        if enforce && previousImages != nil && images == nil {
            throw InvalidDataException("Candidate report is missing the measured image_stage benchmark.")
        }
        if enforce && previousToolResults != nil && toolResults == nil {
            throw InvalidDataException("Candidate report is missing the measured post_tool_use_result_ownership benchmark.")
        }
        for field in []string{"form", "warmup"} {
            if previous.GetProperty(field).GetRawText() != candidate.GetProperty(field).GetRawText() {
                let message = "The startup baseline and candidate differ in '$field'."
                if enforce { throw InvalidDataException(message) }
                output.WriteLine("$message Report only; no comparison.")
                return 0
            }
        }
        let candidateCount = candidate.GetProperty("n").GetInt32()
        let baselineCount = previous.GetProperty("n").GetInt32()
        if candidateCount != baselineCount {
            if enforce { throw InvalidDataException("The startup baseline and candidate differ in 'n'.") }
            output.WriteLine("Sample counts differ (candidate $candidateCount, baseline $baselineCount); comparison is advisory.")
        }
        if previous.GetProperty("runnerLabel").GetString() != candidate.GetProperty("runnerLabel").GetString() {
            if enforce {
                throw InvalidDataException("The startup baseline and candidate must use the same pinned runner label.")
            }
            output.WriteLine("Runner labels differ; the comparison is advisory only.")
        }
        using let tolerances = JsonDocument.Parse(File.ReadAllText(tolerancePath))
        let setup = tolerances.RootElement
        if setup.GetProperty("schemaVersion").GetInt32() != 1 {
            throw InvalidDataException("Unsupported startup tolerances version.")
        }
        let os = OsOf(rid)
        let limits = setup.GetProperty(Cold).GetProperty(os)
        let commit = previous.GetProperty("commit").GetString()
        output.WriteLine("Baseline commit: `$commit`")
        output.WriteLine()
        let tail = candidateCount < baselineCount ? "p95 (low confidence: fewer candidate samples make the tail estimate noisy)" : "p95"
        var regressed = CheckMetric(Cold, "ms", reference, cold, limits, tail, output)
        regressed = CheckHotPath(DiffMetrics, previousDiff, diff, setup, os, rid, tail, notConfigured, output) || regressed
        regressed = CheckHotPath(RequestMetrics, previousRequest, request, setup, os, rid, tail, notConfigured, output) || regressed
        regressed = CheckHotPath(SizeMetrics, previousSize, size, setup, os, rid, tail, notConfigured, output) || regressed
        regressed = CheckHotPath(ImageMetrics, previousImages, images, setup, os, rid, tail, notConfigured, output) || regressed
        regressed = CheckHotPath(ToolResultMetrics, previousToolResults, toolResults, setup, os, rid, tail, notConfigured, output) || regressed
        output.WriteLine()
        if regressed {
            output.WriteLine(enforce ? "REGRESSION (enforced)." : "REGRESSION (report only).")
            return enforce ? 1 : 0
        }
        output.WriteLine("PASS: compared metrics are within tolerance.")
        return 0
    }

    private func ReadHeader(root JsonElement) string {
        if root.GetProperty("schemaVersion").GetInt32() != 1 ||
           !root.TryGetProperty("startupWorkload", out let workload) || workload.GetString() != "sdk-stdio" {
            throw InvalidDataException("Expected a v1 SDK stdio startup report.")
        }
        let rid = root.GetProperty("rid").GetString()!!
        let _ = OsOf(rid)
        let options = RunOptions(root.GetProperty("commit").GetString()!!, rid, root.GetProperty("form").GetString()!!,
            root.GetProperty("runnerLabel").GetString()!!, root.GetProperty("warmup").GetInt32(), root.GetProperty("n").GetInt32())
        options.Validate()
        return rid
    }

    private func OsOf(rid string) string {
        if rid == "linux-x64" || rid == "linux-arm64" || rid == "linux-musl-x64" || rid == "linux-musl-arm64" {
            return "linux"
        }
        if rid == "osx-arm64" { return "macos" }
        if rid == "win-x64" || rid == "win-arm64" { return "windows" }
        throw InvalidDataException("Unsupported startup benchmark RID '$rid'.")
    }

    private func ReadHotPath(root JsonElement, metrics []string) []?SamplePercentiles {
        if !root.TryGetProperty("hotPath", out let paths) ||
           (!paths.TryGetProperty(metrics[1], out _) && !paths.TryGetProperty(metrics[2], out _) &&
            (metrics[0] == DiffWorkload.Id || metrics[0] == ImageStageWorkload.Id ||
             !paths.TryGetProperty(metrics[0], out _))) {
            return nil
        }
        let values = [metrics.Length]SamplePercentiles
        for i in 0 ... metrics.Length {
            let metric = metrics[i]
            values[i] = ReadStats(root, metric, "hotPath", HotPathUnit(metric))
        }
        return values
    }

    private func PrintHotPath(metrics []string, values []?SamplePercentiles, output TextWriter) {
        if values == nil { return }
        for i in 0 ... metrics.Length {
            let unit = HotPathUnit(metrics[i])
            output.WriteLine("- `${metrics[i]}`: p50 ${Format(values[i].P50, unit)}, p95 ${Format(values[i].P95, unit)}")
        }
    }

    private func CheckHotPath(metrics []string, prior []?SamplePercentiles, values []?SamplePercentiles,
                              setup JsonElement, os string, rid string, tail string,
                              notConfigured string, output TextWriter) bool {
        if values == nil { return false }
        let id = metrics[0]
        let limits = setup.GetProperty(id).GetProperty(os)
        if prior == nil {
            output.WriteLine("No recorded $id baseline for $rid; $id is report only.$notConfigured")
            return false
        }
        var regressed = false
        for i in 0 ... metrics.Length {
            let metric = metrics[i]
            regressed = CheckMetric(metric, HotPathUnit(metric), prior[i], values[i], limits, tail, output) || regressed
        }
        return regressed
    }

    internal func HotPathUnit(metric string) string ->
        if metric is (DiffWorkload.AllocatedId or RequestBuildWorkload.AllocatedId or
            ImageStageWorkload.AllocatedId or SizeRecoveryWorkload.AllocatedId or ToolResultOwnershipWorkload.AllocatedId) {
            "bytes"
        } else { "ms" }

    private func ReadStats(root JsonElement, metric string, group string = "metrics", unit string = "ms") SamplePercentiles {
        let value = root.GetProperty(group).GetProperty(metric)
        if value.GetProperty("status").GetString() != "ok" || value.GetProperty("unit").GetString() != unit {
            throw InvalidDataException("Expected measured $unit for '$metric'.")
        }
        let count = root.GetProperty("n").GetInt32()
        if !value.TryGetProperty("samples", out let samples) ||
           samples.ValueKind != JsonValueKind.Array || samples.GetArrayLength() != count {
            throw InvalidDataException("Expected $count samples for '$metric'.")
        }
        let sorted = [count]float64
        for i in 0 ... count {
            let sample = samples[i]
            if sample.ValueKind != JsonValueKind.Number || !sample.TryGetDouble(out let ms) || !float64.IsFinite(ms) || ms < 0 {
                throw InvalidDataException("Expected finite nonnegative samples for '$metric'.")
            }
            sorted[i] = ms
        }
        Array.Sort(sorted)
        let percentiles = SamplePercentiles.FromSorted(sorted)
        if ReadValue(value, "median") != percentiles.P50 || ReadValue(value, "p95") != percentiles.P95 {
            throw InvalidDataException("Reported percentiles disagree with samples for '$metric'.")
        }
        return percentiles
    }

    private func ReadValue(value JsonElement, key string) float64 {
        let number = value.GetProperty(key).GetDouble()
        if !float64.IsFinite(number) || number < 0 {
            throw InvalidDataException("Expected a finite nonnegative value for '$key'.")
        }
        return number
    }

    private func CheckMetric(metric string, unit string, baseline SamplePercentiles, current SamplePercentiles,
                             limits JsonElement, tail string, output TextWriter) bool {
        let p50 = Check("$metric p50", unit, baseline.P50, current.P50, ReadValue(limits, "p50Percent"), output)
        let p95 = Check("$metric $tail", unit, baseline.P95, current.P95, ReadValue(limits, "p95Percent"), output)
        return p50 || p95
    }

    private func Check(name string, unit string, baseline float64, current float64, percent float64, output TextWriter) bool {
        let limit = baseline + baseline * (percent / 100.0)
        let regression = current > limit
        let result = regression ? "REGRESSION" : "ok"
        output.WriteLine("- $name: ${Format(current, unit)} vs ${Format(baseline, unit)} baseline; limit ${Format(limit, unit)} (+$percent%): $result")
        return regression
    }

    private func Ms(value float64) string -> Format(value, "ms")

    private func Format(value float64, unit string) string -> value.ToString("F3", CultureInfo.InvariantCulture) + " " + unit
}
