package Galaxy.Tools.SpikeCheck

import System
import System.Collections.Generic
import System.IO
import System.Linq
import System.Text

public shared class SpikeCheckRunner {
    public func Run(runnersFile string, spikesDir string?, resultFiles []string) SpikeCheckReport {
        return Run(runnersFile, spikesDir, false, resultFiles, nil, Array.Empty[string]())
    }

    public func Run(
        runnersFile string,
        spikesDir string?,
        requireSpikesDirExists bool,
        resultFiles []string,
        workflowFiles []string
    ) SpikeCheckReport {
        return Run(runnersFile, spikesDir, requireSpikesDirExists, resultFiles, nil, workflowFiles)
    }

    public func Run(
        runnersFile string,
        spikesDir string?,
        requireSpikesDirExists bool,
        resultFiles []string,
        requireCompleteSpikeId string?,
        workflowFiles []string
    ) SpikeCheckReport {
        let errors = List[string]()
        let runners = RunnerRecordParser.ParseFile(runnersFile)
        errors.AddRange(runners.Errors)

        var verdictCount int32 = 0
        let verdictRows = List[VerdictTargetRow]()
        if let dir = spikesDir {
            if Directory.Exists(dir) {
                let verdictFiles = Directory.EnumerateFiles(dir, "VERDICT.md", SearchOption.AllDirectories)
                    .OrderBy(p -> p, StringComparer.Ordinal)
                    .ToArray()

                for verdictPath in verdictFiles {
                    verdictCount += 1
                    let parsedVerdict = VerdictValidator.ParseAndValidateFile(verdictPath, runners)
                    errors.AddRange(parsedVerdict.Errors)
                    verdictRows.AddRange(parsedVerdict.Rows)
                }
            } else if requireSpikesDirExists {
                errors.Add("Spikes directory does not exist: '$dir'.")
            }
        }

        let parsedResults = List[ParsedSpikeResult]()
        if let expectedSpike = requireCompleteSpikeId {
            let (results, resultErrors) = SpikeResultValidator.ParseAndValidateResultSet(resultFiles, expectedSpike, runners)
            errors.AddRange(resultErrors)
            parsedResults.AddRange(results)
        } else {
            for resultFile in resultFiles {
                let parsedResult = SpikeResultValidator.ParseAndValidateFile(resultFile, runners)
                errors.AddRange(parsedResult.Errors)
                parsedResults.Add(parsedResult)
            }
        }

        if verdictRows.Count > 0 && parsedResults.Count > 0 {
            CrossCheckVerdictsAgainstResults(verdictRows, parsedResults, errors)
        }

        for workflowFile in workflowFiles {
            errors.AddRange(WorkflowMatrixValidator.ValidateFile(workflowFile, runners))
        }

        return SpikeCheckReport(runnersFile, verdictCount, resultFiles.Length, errors.ToArray())
    }

    private func CrossCheckVerdictsAgainstResults(
        verdictRows List[VerdictTargetRow],
        results List[ParsedSpikeResult],
        errors List[string]
    ) {
        for row in verdictRows {
            if row.RunUrls.Length == 0 {
                continue
            }
            let rowRunRefs = List[ActionsRunRef]()
            for url in row.RunUrls {
                if let runRef = SpikeCheckConstants.TryParseActionsRunRef(url) {
                    rowRunRefs.Add(runRef)
                }
            }
            if rowRunRefs.Count == 0 {
                continue
            }

            for result in results {
                let resultSpikeId = result.SpikeId
                let resultRid = result.Rid
                let resultStatus = result.Status
                if resultSpikeId == nil || resultRid == nil || resultStatus == nil {
                    continue
                }
                if !string.Equals(row.SpikeId, resultSpikeId, StringComparison.OrdinalIgnoreCase) ||
                   !string.Equals(row.Rid, resultRid, StringComparison.Ordinal) {
                    continue
                }
                let resultRunRef = SpikeCheckConstants.TryParseActionsRunRef(result.RunUrl)
                if resultRunRef == nil {
                    continue
                }
                var matchesRun = false
                for rowRunRef in rowRunRefs {
                    if SpikeCheckConstants.ActionsRunRefsMatch(rowRunRef, resultRunRef) {
                        matchesRun = true
                        break
                    }
                }
                if !matchesRun {
                    continue
                }
                if !AreVerdictAndResultCompatible(row.Verdict, resultStatus) {
                    errors.Add(
                        "${row.SourceName}:${row.LineNumber}: verdict '${row.Verdict}' for ${row.SpikeId}/${row.Rid} " +
                        "conflicts with supplied spike result '${result.SourceName}' status '$resultStatus' " +
                        "for CI run '${result.RunUrl ?? ""}'."
                    )
                }
            }
        }
    }

    private func AreVerdictAndResultCompatible(verdict string, resultStatus string) bool {
        if string.Equals(verdict, resultStatus, StringComparison.OrdinalIgnoreCase) {
            return true
        }
        if string.Equals(resultStatus, "pass", StringComparison.OrdinalIgnoreCase) &&
           string.Equals(verdict, "pass-with-workaround", StringComparison.OrdinalIgnoreCase) {
            return true
        }
        return false
    }

    public func FormatReport(report SpikeCheckReport) string {
        let sb = StringBuilder()
        let _ = sb.AppendLine(
            "galaxy-spikecheck: runners='${report.RunnersFile}', " +
            "verdicts=${report.VerdictFilesChecked}, " +
            "results=${report.ResultFilesChecked}, " +
            "errors=${report.Errors.Length}."
        )
        for err in report.Errors {
            let _ = sb.AppendLine("  [ERROR] $err")
        }
        return sb.ToString().TrimEnd()
    }
}

func Main(args[]string) int32 {
    var repoRoot string? = nil
    var runnersFile string? = nil
    var spikesDir string? = nil
    var requireCompleteSpikeId string? = nil
    let resultFiles = List[string]()
    let workflowFiles = List[string]()

    var i = 0
    while i < args.Length {
        let arg = args[i]
        if arg == "-h" || arg == "--help" {
            PrintUsage()
            return 0
        }
        if arg == "--repo-root" {
            if i + 1 >= args.Length {
                Console.Error.WriteLine("Missing value for '--repo-root'.")
                return 2
            }
            repoRoot = args[i + 1]
            i += 2
            continue
        }
        if arg == "--runners-file" {
            if i + 1 >= args.Length {
                Console.Error.WriteLine("Missing value for '--runners-file'.")
                return 2
            }
            runnersFile = args[i + 1]
            i += 2
            continue
        }
        if arg == "--spikes-dir" {
            if i + 1 >= args.Length {
                Console.Error.WriteLine("Missing value for '--spikes-dir'.")
                return 2
            }
            spikesDir = args[i + 1]
            i += 2
            continue
        }
        if arg == "--check-result" {
            if i + 1 >= args.Length {
                Console.Error.WriteLine("Missing value for '--check-result'.")
                return 2
            }
            resultFiles.Add(args[i + 1])
            i += 2
            continue
        }
        if arg == "--require-complete-spike" {
            if i + 1 >= args.Length {
                Console.Error.WriteLine("Missing value for '--require-complete-spike'.")
                return 2
            }
            requireCompleteSpikeId = args[i + 1]
            i += 2
            continue
        }
        if arg == "--check-workflow" {
            if i + 1 >= args.Length {
                Console.Error.WriteLine("Missing value for '--check-workflow'.")
                return 2
            }
            workflowFiles.Add(args[i + 1])
            i += 2
            continue
        }
        Console.Error.WriteLine("Unknown argument: '$arg'.")
        PrintUsage()
        return 2
    }

    let effectiveRoot = repoRoot ?? Directory.GetCurrentDirectory()
    let effectiveRunners = runnersFile ?? Path.Combine(effectiveRoot, "ci", "runners.md")
    let requireSpikesDirExists = spikesDir != nil
    let effectiveSpikes = if spikesDir != nil {
        spikesDir
    } else if (resultFiles.Count > 0 || workflowFiles.Count > 0 || requireCompleteSpikeId != nil) && repoRoot == nil {
        nil
    } else {
        Path.Combine(effectiveRoot, "spikes")
    }

    let report = SpikeCheckRunner.Run(
        effectiveRunners,
        effectiveSpikes,
        requireSpikesDirExists,
        resultFiles.ToArray(),
        requireCompleteSpikeId,
        workflowFiles.ToArray()
    )
    let formatted = SpikeCheckRunner.FormatReport(report)
    if report.IsSuccess {
        Console.WriteLine(formatted)
        return 0
    }

    Console.Error.WriteLine(formatted)
    return 1
}

func PrintUsage() {
    Console.Error.WriteLine(
        "Usage: galaxy-spikecheck [--repo-root <dir>] [--runners-file <file>] [--spikes-dir <dir>] [--require-complete-spike <spikeId>] [--check-result <file.json>]... [--check-workflow <file.yml>]..."
    )
}
