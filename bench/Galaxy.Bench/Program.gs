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
            let flags = ParseFlags(args, 3, []string{"--commit", "--rid", "--form", "--runner-label", "--warmup", "--n"})
            let options = ReadRunOptions(flags)
            options.Validate()
            let report = BenchmarkReport(options, Array.Empty[Trial](), nil, StartupSuite.Measure(args[1], options))
            File.WriteAllText(args[2], report.ToJson())
            Console.WriteLine("Wrote ${args[2]}.")
            return 0
        }
        if args.Length >= 3 && args[0] == "run" {
            let flags = ParseFlags(args, 3, []string{"--commit", "--rid", "--form", "--runner-label", "--warmup", "--n", "--redaction", "--runtime"})
            let options = ReadRunOptions(flags)
            var hotPaths HotPathSuite? = nil
            if bool.Parse(flags.GetValueOrDefault("--redaction", "false")) {
                let suite = HotPathSuite()
                suite.RegisterRedaction()
                hotPaths = suite
            }
            let report = BenchmarkRunner.Run(TargetAdapter.FromFile(args[1]), options, hotPaths, flags.GetValueOrDefault("--runtime"))
            File.WriteAllText(args[2], report.ToJson())
            Console.WriteLine("Wrote ${args[2]}.")
            return 0
        }
        Console.Error.WriteLine(
            "Usage: galaxy-bench run TARGET.json REPORT.json [--runtime APPHOST] [--commit SHA] [--rid RID] [--form jit|aot|r2r] [--runner-label LABEL] [--warmup W] [--n N] [--redaction true]\n" +
            "       galaxy-bench startup APPHOST REPORT.json [--commit SHA] [--rid RID] [--form jit|aot|r2r] [--runner-label LABEL] [--warmup W] [--n N]\n" +
            "       galaxy-bench compare BASELINE.json CANDIDATE.json [--ms 200] [--percent 10]\n" +
            "       galaxy-bench compare-startup REPORT.json BASELINE_DIR TOLERANCES.json [--mode report|enforce] [--summary FILE]\n" +
            "       galaxy-bench record-startup-baseline REPORT.json BASELINE_DIR"
        )
    } catch (ex Exception) {
        Console.Error.WriteLine("galaxy-bench: ${ex.Message}")
    }
    return if compare { 0 } else { 2 }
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
            Console.Error.WriteLine("galaxy-bench: startup regression failed the tolerance check.")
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
