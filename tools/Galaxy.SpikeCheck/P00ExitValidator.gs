package Galaxy.Tools.SpikeCheck

import System
import System.Collections.Generic
import System.IO
import System.Linq

internal shared class P00ExitValidator {
    public func Run(repoRoot string) SpikeCheckReport {
        let runnersFile = Path.Combine(repoRoot, "ci", "runners.md")
        let runners = RunnerRecordParser.ParseFile(runnersFile)
        let errors = List[string](runners.Errors)
        let notice = FileInfo(Path.Combine(repoRoot, "NOTICE"))
        if !notice.Exists || notice.Length == 0 {
            errors.Add("Missing or empty root NOTICE.")
        }

        let spikesDir = Path.Combine(repoRoot, "spikes")
        if !Directory.Exists(spikesDir) {
            errors.Add("Spikes directory does not exist: '$spikesDir'.")
            return SpikeCheckReport(runnersFile, 0, 0, errors.ToArray())
        }

        using let inventory = typeof(P00ExitValidator).Assembly.GetManifestResourceStream("plan-ids.txt") ??
            throw InvalidOperationException("Missing phase and slice ID inventory.")
        using let reader = StreamReader(inventory)
        let planIds = HashSet[string](
            reader.ReadToEnd().Split([]char{' ', '\r', '\n'}, StringSplitOptions.RemoveEmptyEntries),
            StringComparer.OrdinalIgnoreCase
        )

        var count = 0
        for n in 1 ... 12 {
            let id = "S$n"
            let verdictFiles = Directory.GetDirectories(spikesDir, "$id-*")
                .Select(dir -> Path.Combine(dir, "VERDICT.md"))
                .Where(path -> File.Exists(path))
                .ToArray()
            if verdictFiles.Length != 1 {
                errors.Add("Expected exactly one $id verdict, found ${verdictFiles.Length}.")
                continue
            }
            count += 1
            let verdict = VerdictValidator.ParseAndValidateFile(verdictFiles[0], runners, planIds)
            errors.AddRange(verdict.Errors)
            // P00 requires S3 on Unix, S4 on Windows, and every other spike on all targets.
            let osScope = if id == "S3" { "unix" } else if id == "S4" { "windows" } else { "all" }
            SpikeCheckRunner.ValidateScopedVerdicts(verdict.Rows, id, osScope, runners, errors)
        }

        return SpikeCheckReport(runnersFile, count, 0, errors.ToArray())
    }
}
