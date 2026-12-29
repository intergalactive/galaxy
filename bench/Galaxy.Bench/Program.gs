package Galaxy.Bench

import System
import System.Collections.Generic
import System.Globalization
import System.IO
import System.Linq
import System.Runtime.InteropServices

func Main(args []string) int32 {
    let compare = args.Length > 0 && args[0] == "compare"
    if args.Length > 0 && args[0] == "compare-startup" {
        return CompareStartup(args)
    }
    try {
        if args.Length == 1 && args[0] == DiffWorkload.WorkerCommand {
            DiffWorkload().Run()
            return 0
        }
        if args.Length == 1 && args[0] == RequestBuildWorkload.WorkerCommand {
            using let workload = RequestBuildWorkload()
            workload.Run()
            return 0
        }
        if args.Length == 1 && args[0] == SizeRecoveryWorkload.WorkerCommand {
            using let workload = SizeRecoveryWorkload()
            workload.Run()
            return 0
        }
        if args.Length == 1 && args[0] == ImageStageWorkload.WorkerCommand {
            ImageStageWorkload().Run()
            return 0
        }
        if args.Length == 1 && args[0] == ToolResultOwnershipWorkload.WorkerCommand {
            ToolResultOwnershipWorkload().Run()
            return 0
        }
        if args.Length == 3 && args[0] == "record-startup-baseline" {
            StartupComparison.Record(args[1], args[2], Console.Out)
            return 0
        }
        if compare && args.Length >= 3 {
            let flags = ParseFlags(args, 3, []string{"--ms", "--percent"})
            let ms = float64.Parse(flags.GetValueOrDefault("--ms", "200"), CultureInfo.InvariantCulture)
            let percent = float64.Parse(flags.GetValueOrDefault("--percent", "10"), CultureInfo.InvariantCulture)
            Comparison.Print(args[1], args[2], ms, percent, Console.Out)
            return 0
        }
        if args.Length >= 3 && args[0] == "startup" {
            let flags = ParseFlags(args, 3, []string{"--commit", "--rid", "--form", "--runner-label", "--warmup", "--n", "--diff", "--request-build", "--image-stage", "--size-recovery", "--tool-result-ownership"})
            let options = ReadRunOptions(flags)
            options.Validate()
            let startup = StartupSuite.Measure(args[1], options)
            using let hotPaths = ReadHotPaths(flags)
            let report = BenchmarkReport(options, Array.Empty[Trial](), hotPaths?.Measure(options), startup)
            File.WriteAllText(args[2], report.ToJson())
            Console.WriteLine("Wrote ${args[2]}.")
            return 0
        }
        if args.Length >= 3 && args[0] == "run" {
            let flags = ParseFlags(args, 3, []string{"--commit", "--rid", "--form", "--runner-label", "--warmup", "--n", "--redaction", "--diff", "--request-build", "--image-stage", "--size-recovery", "--tool-result-ownership", "--runtime"})
            let options = ReadRunOptions(flags)
            using let hotPaths = ReadHotPaths(flags)
            let report = BenchmarkRunner.Run(TargetAdapter.FromFile(args[1]), options, hotPaths, flags.GetValueOrDefault("--runtime"))
            File.WriteAllText(args[2], report.ToJson())
            Console.WriteLine("Wrote ${args[2]}.")
            return 0
        }
        Console.Error.WriteLine(
            "Usage: galaxy-bench run TARGET.json REPORT.json [--runtime APPHOST] [--commit SHA] [--rid RID] [--form jit|aot|r2r] [--runner-label LABEL] [--warmup W] [--n N] [--redaction true] [--diff true] [--request-build true] [--image-stage true] [--size-recovery true] [--tool-result-ownership true]\n" +
            "       galaxy-bench startup APPHOST REPORT.json [--commit SHA] [--rid RID] [--form jit|aot|r2r] [--runner-label LABEL] [--warmup W] [--n N] [--diff true] [--request-build true] [--image-stage true] [--size-recovery true] [--tool-result-ownership true]\n" +
            "       galaxy-bench compare BASELINE.json CANDIDATE.json [--ms 200] [--percent 10]\n" +
            "       galaxy-bench compare-startup REPORT.json BASELINE_DIR TOLERANCES.json [--mode report|enforce] [--summary FILE]\n" +
            "       galaxy-bench record-startup-baseline REPORT.json BASELINE_DIR"
        )
    } catch (ex Exception) {
        Console.Error.WriteLine("galaxy-bench: ${ex.Message}")
    }
    return if compare { 0 } else { 2 }
}

func ReadHotPaths(flags Dictionary[string, string]) HotPathSuite? {
    let diff = bool.Parse(flags.GetValueOrDefault("--diff", "false"))
    let requestBuild = bool.Parse(flags.GetValueOrDefault("--request-build", "false"))
    let imageStage = bool.Parse(flags.GetValueOrDefault("--image-stage", "false"))
    let redaction = bool.Parse(flags.GetValueOrDefault("--redaction", "false"))
    let sizeRecovery = bool.Parse(flags.GetValueOrDefault("--size-recovery", "false"))
    let toolResultOwnership = bool.Parse(flags.GetValueOrDefault("--tool-result-ownership", "false"))
    if !diff && !redaction && !requestBuild && !imageStage && !sizeRecovery && !toolResultOwnership { return nil }
    let suite = HotPathSuite()
    if diff { suite.RegisterDiff() }
    if requestBuild { suite.RegisterRequestBuild() }
    if sizeRecovery { suite.RegisterSizeRecovery() }
    if imageStage { suite.RegisterImageStage() }
    if toolResultOwnership { suite.RegisterToolResultOwnership() }
    if redaction { suite.RegisterRedaction() }
    return suite
}

func ReadRunOptions(flags Dictionary[string, string]) RunOptions -> RunOptions(
    flags.GetValueOrDefault("--commit", Environment.GetEnvironmentVariable("GITHUB_SHA") ?? "unknown"),
    flags.GetValueOrDefault("--rid", RuntimeInformation.RuntimeIdentifier),
    flags.GetValueOrDefault("--form", "jit"),
    flags.GetValueOrDefault("--runner-label", "local"),
    int32.Parse(flags.GetValueOrDefault("--warmup", "1"), CultureInfo.InvariantCulture),
    int32.Parse(flags.GetValueOrDefault("--n", "10"), CultureInfo.InvariantCulture)
)

func CompareStartup(args []string) int32 {
    var reportOnly = false
    try {
        if args.Length < 4 {
            throw ArgumentException("Expected a run report, baseline directory and tolerances file.")
        }
        let flags = ParseFlags(args, 4, []string{"--mode", "--summary"})
        let mode = flags.GetValueOrDefault("--mode", "report")
        reportOnly = mode == "report"
        if !reportOnly && mode != "enforce" {
            throw ArgumentException("Expected --mode report or enforce.")
        }
        using let output = StringWriter(CultureInfo.InvariantCulture)
        let code = StartupComparison.Compare(args[1], args[2], args[3], !reportOnly, output)
        Console.Write(output.ToString())
        if flags.TryGetValue("--summary", out let summary) {
            File.AppendAllText(summary, output.ToString())
        }
        if code != 0 {
            Console.Error.WriteLine("galaxy-bench: benchmark regression failed the tolerance check.")
        }
        return code
    } catch (ex Exception) {
        Console.Error.WriteLine("galaxy-bench: ${ex.Message}")
        return reportOnly ? 0 : 2
    }
}

func ParseFlags(args []string, start int32, allowed []string) Dictionary[string, string] {
    let flags = Dictionary[string, string](StringComparer.Ordinal)
    for var i = start; i < args.Length; i += 2 {
        if !allowed.Contains(args[i]) || i + 1 >= args.Length {
            throw ArgumentException("Unknown option or missing value for '${args[i]}'.")
        }
        flags.Add(args[i], args[i + 1])
    }
    return flags
}
