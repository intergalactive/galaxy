package Galaxy.Tools.OsCoverage

import System
import System.Collections.Generic

func Main(args[]string) int32 {
    if args.Length == 0 {
        PrintUsage()
        return 2
    }

    let paths = List[string]()
    let absent = List[string]()
    var i = 0
    while i < args.Length {
        let arg = args[i]
        if arg == "-h" || arg == "--help" {
            PrintUsage()
            return 0
        }
        if arg == "--trx-dir" || arg == "--trx" || arg == "--defer-os" {
            if i + 1 >= args.Length {
                Console.Error.WriteLine("Missing value for option '$arg'.")
                PrintUsage()
                return 2
            }
            let value = args[i + 1]
            if arg == "--defer-os" {
                if value != "linux" && value != "macos" && value != "windows" {
                    Console.Error.WriteLine("Unknown OS family: '$value'.")
                    return 2
                }
                absent.Add(value)
            } else {
                paths.Add(value)
            }
            i += 2
            continue
        }
        if arg.StartsWith("-", StringComparison.Ordinal) {
            Console.Error.WriteLine("Unknown option: '$arg'.")
            PrintUsage()
            return 2
        }
        paths.Add(arg)
        i += 1
    }

    if paths.Count == 0 {
        Console.Error.WriteLine("At least one TRX file, directory, or glob must be provided.")
        PrintUsage()
        return 2
    }

    let report = OsCoverageChecker.AnalyzePaths(paths.ToArray(), absent.ToArray())
    let formatted = OsCoverageChecker.FormatReport(report)
    if report.IsSuccess {
        Console.WriteLine(formatted)
        return 0
    }

    Console.Error.WriteLine(formatted)
    return 1
}

func PrintUsage() {
    Console.Error.WriteLine("Usage: galaxy-oscoverage [--defer-os <linux|macos|windows>] [--trx-dir <dir>] [--trx <file>] [<path-or-glob>...]")
}
