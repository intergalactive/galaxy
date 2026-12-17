package Galaxy.Conformance

import System
import System.Collections.Generic
import System.IO

func Main(args []string) int32 {
    if args.Length == 0 || (args[0] != "validate" && args[0] != "run" && args[0] != "selftest") {
        return Usage()
    }
    let command = args[0]
    let run = command == "run"
    let selftest = command == "selftest"
    let options = Dictionary[string, string](StringComparer.Ordinal)
    var i = 1
    while i < args.Length {
        let key = args[i]
        i++
        if options.ContainsKey(key) {
            return Usage()
        }
        if (!selftest && key == "--strict-coverage") || (command == "validate" && key == "--write-coverage") {
            options.Add(key, "")
        } else if (key == "--root" ||
                   (run && (key == "--driver" || key == "--sdk" || key == "--junit" || key == "--peer" || key == "--tier")) ||
                   (selftest && (key == "--driver" || key == "--peer" || key == "--junit" || key == "--scenario" || key == "--schema-bundle"))) &&
                  i < args.Length && !string.IsNullOrWhiteSpace(args[i]) && !args[i].StartsWith("--", StringComparison.Ordinal) {
            options.Add(key, args[i])
            i++
        } else {
            return Usage()
        }
    }
    try {
        let root = options.GetValueOrDefault("--root", "conformance")
        if selftest {
            if !options.TryGetValue("--driver", out let driver) ||
               !options.TryGetValue("--peer", out let peerPath) ||
               !options.TryGetValue("--junit", out let report) {
                return Usage()
            }
            let scenarioPath = options.GetValueOrDefault("--scenario", Path.Combine(root, "selftest", "scenarios"))
            let schemaBundle = options.GetValueOrDefault("--schema-bundle", Path.Combine(root, "selftest", "schema", "bundle.json"))
            let scenarios = ConformanceSuite.LoadStandaloneScenarios(root, scenarioPath)
            let peerOpts = PeerLaunchOptions(peerPath, schemaBundle)
            return RunSelfTest(scenarios, driver, report, peerOpts).GetAwaiter().GetResult()
        }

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
            var tierFilter string? = nil
            if options.TryGetValue("--tier", out let tier) {
                if tier != "wire" && tier != "runtime" {
                    return Usage()
                }
                tierFilter = tier
            }
            let peerOpts PeerLaunchOptions? = if options.TryGetValue("--peer", out let peerPath) {
                PeerLaunchOptions(peerPath, nil)
            } else {
                nil
            }
            return RunSuite(suite, driver, sdk, report, peerOpts, tierFilter).GetAwaiter().GetResult()
        }
        return 0
    } catch (e Exception) {
        Console.Error.WriteLine(e.Message)
        return 1
    }
}

func Usage() int32 {
    Console.Error.WriteLine("validate [--root conformance] [--write-coverage] [--strict-coverage]")
    Console.Error.WriteLine("run [--root conformance] [--strict-coverage] --driver <path> --sdk <dotnet|python|typescript> [--peer <path>] [--tier <wire|runtime>] --junit <file>")
    Console.Error.WriteLine("selftest [--root conformance] --driver <path> --peer <path> [--scenario <path>] [--schema-bundle <path>] --junit <file>")
    return 2
}
