package Galaxy.Conformance

import Galaxy.Base.Processes
import System
import System.Collections.Generic
import System.IO
import System.Threading
import System.Threading.Tasks

async func Main(args []string) Task[int32] {
    if args.Length == 2 && args[0] == ProcessContainment.SupervisorArgument {
        return await ProcessContainment.RunSupervisorAsync(args[1])
    }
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
    let suite ConformanceSuite? = LoadSuite(options)
    if suite == nil {
        return 1
    }
    if run {
        if !options.TryGetValue("--driver", out let driver) || !options.TryGetValue("--sdk", out let sdk) ||
           !suite.Skips.ContainsKey(sdk) || !options.TryGetValue("--junit", out let report) {
            return Usage()
        }
        let supervisor = ResolveSupervisor(Environment.ProcessPath)
        if supervisor == nil {
            Console.Error.WriteLine("Cannot start the containment supervisor: the current runner executable could not be resolved.")
            return 1
        }
        return await RunWithCancellationAsync(suite, driver, supervisor, sdk, report)
    }
    return 0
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
        suite.CheckCoverage(options.ContainsKey("--write-coverage"), strict)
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

async func RunWithCancellationAsync(suite ConformanceSuite, driver string, supervisor ContainmentLaunch,
                                    sdk string, report string) Task[int32] {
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
    let result = await ReportExitAsync(RunSuite(suite, driver, supervisor, sdk, report, stop.Token))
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
    Console.Error.WriteLine("validate [--root conformance] [--write-coverage] [--strict-coverage]")
    Console.Error.WriteLine("run [--root conformance] [--strict-coverage] --driver <path> --sdk <dotnet|python|typescript> --junit <file>")
    return 2
}
