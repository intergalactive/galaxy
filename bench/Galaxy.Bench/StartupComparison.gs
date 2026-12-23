package Galaxy.Bench

import System
import System.Globalization
import System.IO
import System.Text.Json

internal shared class StartupComparison {
    private const Cold string = "startup.cold_to_connect"
    private const First string = "startup.time_to_first_response"
    private let DiffMetrics []string = []string{DiffWorkload.Id, DiffWorkload.AllocatedId, DiffWorkload.ColdId}

    internal func Record(reportPath string, baselineDir string, output TextWriter) {
        let json = File.ReadAllText(reportPath)
        using let report = JsonDocument.Parse(json)
        let root = report.RootElement
        let rid = ReadHeader(root)
        let _ = ReadStats(root, Cold)
        let _ = ReadStats(root, First)
        let _ = ReadDiff(root)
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
        let diff = ReadDiff(candidate)
        output.WriteLine("## SDK stdio startup ($rid)")
        output.WriteLine()
        output.WriteLine("- `$Cold`: p50 ${Ms(cold.P50)}, p95 ${Ms(cold.P95)}")
        output.WriteLine("- `$First`: p50 ${Ms(first.P50)}, p95 ${Ms(first.P95)} (report only)")
        if let values = diff {
            for i in 0 ... DiffMetrics.Length {
                let unit = DiffUnit(DiffMetrics[i])
                output.WriteLine("- `${DiffMetrics[i]}`: p50 ${Format(values[i].P50, unit)}, p95 ${Format(values[i].P95, unit)}")
            }
        }
        output.WriteLine()

        let path = Path.Combine(baselineDir, "$rid.json")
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
        let previousDiff = ReadDiff(previous)
        if enforce && previousDiff != nil && diff == nil {
            throw InvalidDataException("Candidate report is missing the measured diff benchmark.")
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
        if let measured = diff {
            let diffLimits = setup.GetProperty(DiffWorkload.Id).GetProperty(os)
            if let prior = previousDiff {
                for i in 0 ... DiffMetrics.Length {
                    let metric = DiffMetrics[i]
                    regressed = CheckMetric(metric, DiffUnit(metric), prior[i], measured[i], diffLimits, tail, output) || regressed
                }
            } else {
                output.WriteLine("No recorded diff baseline for $rid; diff is report only.$notConfigured")
            }
        }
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
        if rid == "osx-x64" || rid == "osx-arm64" { return "macos" }
        if rid == "win-x64" || rid == "win-arm64" { return "windows" }
        throw InvalidDataException("Unsupported startup benchmark RID '$rid'.")
    }

    private func ReadDiff(root JsonElement) []?SamplePercentiles {
        if !root.TryGetProperty("hotPath", out let paths) ||
           (!paths.TryGetProperty(DiffWorkload.AllocatedId, out _) && !paths.TryGetProperty(DiffWorkload.ColdId, out _)) {
            return nil
        }
        let values = [DiffMetrics.Length]SamplePercentiles
        for i in 0 ... DiffMetrics.Length {
            let metric = DiffMetrics[i]
            values[i] = ReadStats(root, metric, "hotPath", DiffUnit(metric))
        }
        return values
    }

    private func DiffUnit(metric string) string -> metric == DiffWorkload.AllocatedId ? "bytes" : "ms"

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
