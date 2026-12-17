package Galaxy.Bench

import System
import System.IO
import System.Text.Json

public shared class Comparison {
    public func Print(baselinePath string, candidatePath string, ms float64, percent float64, output TextWriter) {
        if !float64.IsFinite(ms) || !float64.IsFinite(percent) || ms < 0 || percent < 0 {
            throw ArgumentException("Expected non-negative finite thresholds.")
        }
        using let baseline = JsonDocument.Parse(File.ReadAllText(baselinePath))
        using let candidate = JsonDocument.Parse(File.ReadAllText(candidatePath))
        output.WriteLine("Report only: flag median increases of at least $ms ms or $percent%")
        output.WriteLine("metric\tbaseline\tcandidate\tunit\tresult")
        for section in []string{"metrics", "hotPath"} {
            if !baseline.RootElement.TryGetProperty(section, out let before) ||
               !candidate.RootElement.TryGetProperty(section, out let after) {
                continue
            }
            for entry in before.EnumerateObject() {
                let name = if section == "metrics" { entry.Name } else { "hotPath.${entry.Name}" }
                let a = entry.Value
                if !after.TryGetProperty(entry.Name, out let b) || a.GetProperty("status").GetString() != "ok" ||
                   b.GetProperty("status").GetString() != "ok" ||
                   a.GetProperty("unit").GetString() != b.GetProperty("unit").GetString() {
                    output.WriteLine("$name\t-\t-\t-\tnot comparable")
                    continue
                }
                let unit = a.GetProperty("unit").GetString()
                let old = a.GetProperty("median").GetDouble()
                let current = b.GetProperty("median").GetDouble()
                let delta = current - old
                let regression = delta > 0 && ((unit == "ms" && delta >= ms) || delta >= old * percent / 100.0)
                let result = if regression { "FLAG" } else { "ok" }
                output.WriteLine("$name\t$old\t$current\t$unit\t$result")
            }
        }
    }
}
