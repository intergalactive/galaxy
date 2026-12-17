package Galaxy.Tools.SchemaGen

import System
import System.Collections.Generic
import System.IO

func Main(args []string) int32 {
    if args.Length == 0 || (args[0] != "lint" && args[0] != "bundle") {
        return Usage()
    }
    let bundle = args[0] == "bundle"
    let options = Dictionary[string, string](StringComparer.Ordinal)
    var i = 1
    while i < args.Length {
        let key = args[i]
        if (key != "--schema-dir" && !(bundle && (key == "--runtime-version" || key == "--out-dir"))) ||
           i + 1 == args.Length || string.IsNullOrWhiteSpace(args[i + 1]) ||
           args[i + 1].StartsWith("--", StringComparison.Ordinal) || !options.TryAdd(key, args[i + 1]) {
            return Usage()
        }
        i += 2
    }
    if !options.ContainsKey("--schema-dir") || (bundle && options.Count != 3) {
        return Usage()
    }
    try {
        let errors = if bundle {
            SchemaBundle.Generate(options["--schema-dir"], options["--runtime-version"], options["--out-dir"])
        } else {
            SchemaLint.Check(options["--schema-dir"])
        }
        for error in errors {
            Console.Error.WriteLine(error)
        }
        return if errors.Length == 0 { 0 } else { 1 }
    } catch (e IOException) {
        Console.Error.WriteLine(e.Message)
    } catch (e UnauthorizedAccessException) {
        Console.Error.WriteLine(e.Message)
    }
    return 1
}

func Usage() int32 {
    Console.Error.WriteLine("Usage: Galaxy.SchemaGen lint --schema-dir <dir>")
    Console.Error.WriteLine("       Galaxy.SchemaGen bundle --schema-dir <dir> --runtime-version <version> --out-dir <dir>")
    return 2
}
