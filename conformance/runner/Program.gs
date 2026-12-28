package Galaxy.Conformance

import Galaxy.Base.Processes
import System
import System.Collections.Generic
import System.Globalization
import System.IO
import System.Threading
import System.Threading.Tasks

async func Main(args []string) Task[int32] {
    if args.Length == 2 && args[0] == ProcessContainment.SupervisorArgument {
        return await ProcessContainment.RunSupervisorAsync(args[1])
    }
    if args.Length > 0 && args[0] == "golden" {
        return UpdateRequestGolden(args)
    }
    if args.Length == 0 || (args[0] != "validate" && args[0] != "run" && args[0] != "selftest") {
        return Usage()
    }
    let run = args[0] == "run"
    let selftest = args[0] == "selftest"
    let options = Dictionary[string, string](StringComparer.Ordinal)
    var i = 1
    while i < args.Length {
        let key = args[i]
        i++
        if options.ContainsKey(key) {
            return Usage()
        }
        if (!selftest && key == "--strict-coverage") || (args[0] == "validate" && key == "--write-coverage") {
            options.Add(key, "")
        } else if (key == "--root" || (args[0] == "validate" && key == "--coverage-fragment") ||
                   (run && (key == "--driver" || key == "--sdk" || key == "--junit" || key == "--peer" ||
                            key == "--tier" || key == "--runtime" || key == "--step-timeout-ms")) ||
                   (selftest && (key == "--driver" || key == "--peer" || key == "--junit" || key == "--scenario" || key == "--schema-bundle"))) &&
                  i < args.Length && !string.IsNullOrWhiteSpace(args[i]) && !args[i].StartsWith("--", StringComparison.Ordinal) {
            options.Add(key, args[i])
            i++
        } else {
            return Usage()
        }
    }
    if args[0] == "validate" {
        return if LoadSuite(options) == nil { 1 } else { 0 }
    }
    if !options.TryGetValue("--driver", out let driver) || !options.TryGetValue("--junit", out let report) {
        return Usage()
    }
    let supervisor = ResolveSupervisor(Environment.ProcessPath)
    if supervisor == nil {
        Console.Error.WriteLine("Cannot start the containment supervisor: the current runner executable could not be resolved.")
        return 1
    }
    if selftest {
        if !options.TryGetValue("--peer", out let peerPath) {
            return Usage()
        }
        let root = options.GetValueOrDefault("--root", "conformance")
        let scenarioPath = options.GetValueOrDefault("--scenario", Path.Combine(root, "selftest", "scenarios"))
        let bundle = options.GetValueOrDefault("--schema-bundle", Path.Combine(root, "selftest", "schema", "bundle.json"))
        return await RunWithCancellationAsync(token -> RunSelfTest(scenarioPath, root, driver, supervisor, report,
            PeerLaunchOptions(peerPath, bundle), token))
    }
    let suite = LoadSuite(options)
    if suite == nil {
        return 1
    }
    if !options.TryGetValue("--sdk", out let sdk) || !suite.Skips.ContainsKey(sdk) {
        return Usage()
    }
    let tier = options.GetValueOrDefault("--tier")
    if tier != nil && tier != "wire" && tier != "runtime" {
        return Usage()
    }
    let runtimePath = options.GetValueOrDefault("--runtime")
    if (tier == "runtime" && runtimePath == nil) || (tier == "wire" && runtimePath != nil) {
        return Usage()
    }
    let runtime = if runtimePath != nil {
        RuntimeLaunchOptions(Path.GetFullPath(runtimePath), suite.RecordingsDirectory, suite.GoldensDirectory)
    }
                  else { nil }
    let peer = if options.TryGetValue("--peer", out let path) { PeerLaunchOptions(path, nil) } else { nil }
    var stepTimeout TimeSpan? = nil
    if options.TryGetValue("--step-timeout-ms", out let rawTimeout) {
        if !int32.TryParse(rawTimeout, NumberStyles.None, CultureInfo.InvariantCulture, out let milliseconds) ||
           milliseconds <= 0 { return Usage() }
        stepTimeout = TimeSpan.FromMilliseconds(milliseconds)
    }
    return await RunWithCancellationAsync(token -> RunSuite(suite, driver, supervisor, sdk, report, peer, tier, token, stepTimeout, runtime))
}

func ResolveSupervisor(executable string?) ContainmentLaunch? {
    if executable == nil {
        return nil
    }
    let hostName = if OperatingSystem.IsWindows() { "dotnet.exe" } else { "dotnet" }
    let comparison = if OperatingSystem.IsWindows() { StringComparison.OrdinalIgnoreCase } else { StringComparison.Ordinal }
    if string.Equals(Path.GetFileName(executable), hostName, comparison) {
        return ContainmentLaunch(executable, []string{Path.Combine(AppContext.BaseDirectory, "Galaxy.Conformance.Runner.dll")})
    }
    return ContainmentLaunch(executable)
}

func LoadSuite(options Dictionary[string, string]) ConformanceSuite? {
    try {
        let suite = ConformanceSuite(options.GetValueOrDefault("--root", "conformance"))
        let strict = options.ContainsKey("--strict-coverage")
        suite.CheckCoverage(options.ContainsKey("--write-coverage"), strict, options.GetValueOrDefault("--coverage-fragment"))
        // Keep the status line stable; coverage.json is the logical merged view.
        Console.WriteLine("Validated ${suite.Scenarios.Count} scenario(s); coverage.json verified.")
        if suite.Missing.Count > 0 {
            Console.WriteLine("Uncovered required sections (report only): " + string.Join(", ", suite.Missing))
        }
        return suite
    } catch (e Exception) {
        Console.Error.WriteLine(e.Message)
        return nil
    }
}

async func RunWithCancellationAsync(run Func[CancellationToken, Task[int32]]) Task[int32] {
    let stop = CancellationTokenSource()
    let gate = Object()
    var finished = false
    let cancel = ConsoleCancelEventHandler((sender, e) -> {
        e.Cancel = true
        lock gate {
            if !finished {
                stop.Cancel()
            }
        }
    })
    Console.CancelKeyPress += cancel
    let result = await ReportExitAsync(run(stop.Token))
    Console.CancelKeyPress -= cancel
    lock gate {
        finished = true
        stop.Dispose()
    }
    return result
}

async func ReportExitAsync(run Task[int32]) Task[int32] {
    try {
        return await run
    } catch (e Exception) {
        Console.Error.WriteLine(e.Message)
        return 1
    }
}

func Usage() int32 {
    Console.Error.WriteLine("golden --update <capture.json> <name.request.golden.json>")
    Console.Error.WriteLine("validate [--root conformance] [--write-coverage [--coverage-fragment <slice>.json]] [--strict-coverage]")
    Console.Error.WriteLine("run [--root conformance] [--strict-coverage] --driver <path> --sdk <dotnet|python|typescript> [--peer <path>] [--tier <wire|runtime>] [--runtime <path>] [--step-timeout-ms <ms>] --junit <file>")
    Console.Error.WriteLine("selftest [--root conformance] --driver <path> --peer <path> [--scenario <path>] [--schema-bundle <path>] --junit <file>")
    return 2
}
