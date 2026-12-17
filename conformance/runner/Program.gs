package Galaxy.Conformance

import System
import System.Collections.Generic

func Main(args []string) int32 {
    if args.Length == 0 || (args[0] != "validate" && args[0] != "run") {
        return Usage()
    }
    let run = args[0] == "run"
    let options = Dictionary[string, string](StringComparer.Ordinal)
    var i = 1
    while i < args.Length {
        let key = args[i]
        i++
        if options.ContainsKey(key) {
            return Usage()
        }
        if key == "--strict-coverage" || (!run && key == "--write-coverage") {
            options.Add(key, "")
        } else if (key == "--root" || (run && (key == "--driver" || key == "--sdk" || key == "--junit"))) &&
                  i < args.Length && !string.IsNullOrWhiteSpace(args[i]) && !args[i].StartsWith("--", StringComparison.Ordinal) {
            options.Add(key, args[i])
            i++
        } else {
            return Usage()
        }
    }
    try {
        let root = options.GetValueOrDefault("--root", "conformance")
        let suite = ConformanceSuite(root)
        let strict = options.ContainsKey("--strict-coverage")
        suite.CheckCoverage(options.ContainsKey("--write-coverage"), strict)
        Console.WriteLine("Validated ${suite.Scenarios.Count} scenario(s); coverage.json verified.")
        if suite.Missing.Count > 0 {
            Console.WriteLine("Uncovered required sections (report only): " + string.Join(", ", suite.Missing))
        }
        if run {
            if !options.TryGetValue("--driver", out let driver) || !options.TryGetValue("--sdk", out let sdk) ||
               !suite.Skips.ContainsKey(sdk) || !options.TryGetValue("--junit", out let report) {
                return Usage()
            }
            return RunSuite(suite, driver, sdk, report).GetAwaiter().GetResult()
        }
        return 0
    } catch (e Exception) {
        Console.Error.WriteLine(e.Message)
        return 1
    }
}

func Usage() int32 {
    Console.Error.WriteLine("validate [--root conformance] [--write-coverage] [--strict-coverage]")
    Console.Error.WriteLine("run [--root conformance] [--strict-coverage] --driver <path> --sdk <dotnet|python|typescript> --junit <file>")
    return 2
}
