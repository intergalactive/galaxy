package Galaxy.Tools.SpikeCheck

import System
import System.Collections.Generic
import System.IO
import System.Linq
import System.Text

public shared class SpikeCheckRunner {
    public func Run(runnersFile string, spikesDir string?, resultFiles []string) SpikeCheckReport {
        return Run(runnersFile, spikesDir, false, resultFiles, Array.Empty[string]())
    }

    public func Run(
        runnersFile string,
        spikesDir string?,
        requireSpikesDirExists bool,
        resultFiles []string,
        workflowFiles []string
    ) SpikeCheckReport {
        let errors = List[string]()
        let runners = RunnerRecordParser.ParseFile(runnersFile)
        errors.AddRange(runners.Errors)

        var verdictCount int32 = 0
        if let dir = spikesDir {
            if Directory.Exists(dir) {
                let verdictFiles = Directory.EnumerateFiles(dir, "VERDICT.md", SearchOption.AllDirectories)
                    .OrderBy(p -> p, StringComparer.Ordinal)
                    .ToArray()

                for verdictPath in verdictFiles {
                    verdictCount += 1
                    errors.AddRange(VerdictValidator.ValidateFile(verdictPath, runners))
                }
            } else if requireSpikesDirExists {
                errors.Add("Spikes directory does not exist: '$dir'.")
            }
        }

        for resultFile in resultFiles {
            errors.AddRange(SpikeResultValidator.ValidateFile(resultFile, runners))
        }

        for workflowFile in workflowFiles {
            errors.AddRange(WorkflowMatrixValidator.ValidateFile(workflowFile, runners))
        }

        return SpikeCheckReport(runnersFile, verdictCount, resultFiles.Length, errors.ToArray())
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
    } else if (resultFiles.Count > 0 || workflowFiles.Count > 0) && repoRoot == nil {
        nil
    } else {
        Path.Combine(effectiveRoot, "spikes")
    }

    let report = SpikeCheckRunner.Run(
        effectiveRunners,
        effectiveSpikes,
        requireSpikesDirExists,
        resultFiles.ToArray(),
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
        "Usage: galaxy-spikecheck [--repo-root <dir>] [--runners-file <file>] [--spikes-dir <dir>] [--check-result <file.json>]... [--check-workflow <file.yml>]..."
    )
}
