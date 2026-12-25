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
            StringComparer.Ordinal
        )

        var count = 0
        for n in 1 ... 12 {
            let id = "S$n"
            let spikeDirs = Directory.GetDirectories(spikesDir, "$id-*")
            let verdictFiles = spikeDirs
                .Select(dir -> Path.Combine(dir, "VERDICT.md"))
                .Where(path -> File.Exists(path))
                .ToArray()
            if verdictFiles.Length != 1 {
                errors.Add("Expected exactly one $id verdict, found ${verdictFiles.Length}.")
                continue
            }
            count += 1
            let exitFiles = spikeDirs.Select(dir -> Path.Combine(dir, "p00-exit.json"))
                .Where(path -> File.Exists(path))
                .ToArray()
            if exitFiles.Length != 1 {
                errors.Add("Expected exactly one $id p00-exit.json, found ${exitFiles.Length}.")
                continue
            }
            if Path.GetDirectoryName(exitFiles[0]) != Path.GetDirectoryName(verdictFiles[0]) {
                errors.Add("$id p00-exit.json must be next to its VERDICT.md.")
                continue
            }
            let recordedBlocks = HashSet[string](StringComparer.Ordinal)
            let verdict = VerdictValidator.ParseP00ExitFile(verdictFiles[0], runners, recordedBlocks, repoRoot)
            if verdict.Errors.Length > 0 {
                errors.AddRange(verdict.Errors)
                continue
            }
            // P00 requires S3 on Unix, S4 on Windows, and every other spike on all targets.
            let osScope = if id == "S3" { "unix" } else if id == "S4" { "windows" } else { "all" }
            P00ExitJson.ValidateFile(exitFiles[0], id, osScope, runners, planIds, verdict.Rows, recordedBlocks, errors)
        }

        return SpikeCheckReport(runnersFile, count, 0, errors.ToArray())
    }
}
