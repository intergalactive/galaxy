package Galaxy.Tools.SchemaGen

import System
import System.Collections.Generic
import System.IO

func Main(args []string) int32 {
    if args.Length == 0 {
        return Usage()
    }
    let command = args[0]
    return switch command {
        case "lint": RunLint(args)
        case "bundle": RunBundle(args)
        case "generate": RunGenerate(args)
        case "compat": RunCompat(args)
        case "golden": RunGolden(args)
        default: Usage()
    }
}

func RunLint(args []string) int32 {
    let options = Dictionary[string, string](StringComparer.Ordinal)
    if !ParseKeyValues(args, []string{"--schema-dir"}, Array.Empty[string](), options) {
        return Usage()
    }
    let _ = options.TryAdd("--schema-dir", "schema")
    return RunErrors(() -> SchemaLint.Check(options["--schema-dir"]))
}

func RunBundle(args []string) int32 {
    let options = Dictionary[string, string](StringComparer.Ordinal)
    if !ParseKeyValues(args, []string{"--schema-dir", "--runtime-version", "--out-dir"}, Array.Empty[string](), options) ||
       options.Count != 3 {
        return Usage()
    }
    return RunErrors(() -> SchemaBundle.Generate(options["--schema-dir"], options["--runtime-version"], options["--out-dir"]))
}

func RunGenerate(args []string) int32 {
    let options = Dictionary[string, string](StringComparer.Ordinal)
    if !ParseKeyValues(args, []string{"--schema-dir", "--out-dir"}, Array.Empty[string](), options) {
        return Usage()
    }
    let _ = options.TryAdd("--schema-dir", "schema")
    let _ = options.TryAdd("--out-dir", Path.Combine("src", "Galaxy.Contracts", "Generated"))
    return RunErrors(() -> ContractGenerator.Generate(options["--schema-dir"], options["--out-dir"]))
}

func RunCompat(args []string) int32 {
    let options = Dictionary[string, string](StringComparer.Ordinal)
    if !ParseKeyValues(args, []string{"--base", "--candidate", "--schema-dir", "--labels"}, []string{"--labels"}, options) ||
       !options.ContainsKey("--base") ||
       (options.ContainsKey("--candidate") && options.ContainsKey("--schema-dir")) {
        return Usage()
    }
    let candidate = if options.TryGetValue("--candidate", out let candDir) {
        candDir
    } else if options.TryGetValue("--schema-dir", out let schemaDir) {
        schemaDir
    } else {
        "schema"
    }
    let rawLabels = if options.TryGetValue("--labels", out let cliLabels) {
        cliLabels
    } else {
        Environment.GetEnvironmentVariable("GITHUB_PR_LABELS")
    }
    let labels = SchemaCompat.ParseLabels(rawLabels)
    try {
        let report = SchemaCompat.Check(options["--base"], candidate, labels)
        for error in report.Errors {
            Console.Error.WriteLine(error)
        }
        for finding in report.Findings {
            let line = SchemaCompat.FormatFinding(finding)
            if finding.Waived {
                Console.WriteLine(line)
            } else {
                Console.Error.WriteLine(line)
            }
        }
        return if report.HasBlocking { 1 } else { 0 }
    } catch (e IOException) {
        Console.Error.WriteLine(e.Message)
    } catch (e UnauthorizedAccessException) {
        Console.Error.WriteLine(e.Message)
    }
    return 1
}

func RunGolden(args []string) int32 {
    var check = false
    var update = false
    let options = Dictionary[string, string](StringComparer.Ordinal)
    var i = 1
    while i < args.Length {
        let key = args[i]
        if key == "--check" {
            if check || update {
                return Usage()
            }
            check = true
            i += 1
            continue
        }
        if key == "--update" {
            if check || update {
                return Usage()
            }
            update = true
            i += 1
            continue
        }
        if (key != "--schema-dir" && key != "--golden-dir" && key != "--out-dir") ||
           i + 1 == args.Length || string.IsNullOrWhiteSpace(args[i + 1]) ||
           args[i + 1].StartsWith("--", StringComparison.Ordinal) || !options.TryAdd(key, args[i + 1]) {
            return Usage()
        }
        i += 2
    }
    if (!check && !update) || (options.ContainsKey("--golden-dir") && options.ContainsKey("--out-dir")) {
        return Usage()
    }
    let schemaDir = options.GetValueOrDefault("--schema-dir", "schema")
    let goldenDir = if options.TryGetValue("--golden-dir", out let gDir) {
        gDir
    } else if options.TryGetValue("--out-dir", out let oDir) {
        oDir
    } else {
        Path.Combine("src", "Galaxy.Contracts", "Generated")
    }
    return RunErrors(() -> if update { GoldenGate.Update(schemaDir, goldenDir) } else { GoldenGate.Check(schemaDir, goldenDir) })
}

func ParseKeyValues(
    args []string,
    allowedKeys []string,
    allowEmptyKeys []string,
    options Dictionary[string, string]
) bool {
    var i = 1
    while i < args.Length {
        let key = args[i]
        var known = false
        for candidate in allowedKeys {
            if candidate == key {
                known = true
                break
            }
        }
        if !known || i + 1 == args.Length {
            return false
        }
        let value = args[i + 1]
        var allowEmpty = false
        for candidate in allowEmptyKeys {
            if candidate == key {
                allowEmpty = true
                break
            }
        }
        if (!allowEmpty && string.IsNullOrWhiteSpace(value)) ||
           value.StartsWith("--", StringComparison.Ordinal) ||
           !options.TryAdd(key, value) {
            return false
        }
        i += 2
    }
    return true
}

func RunErrors(action Func[[]string]) int32 {
    try {
        let errors = action()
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
    Console.Error.WriteLine("Usage: Galaxy.SchemaGen lint [--schema-dir <dir>]")
    Console.Error.WriteLine("       Galaxy.SchemaGen bundle --schema-dir <dir> --runtime-version <version> --out-dir <dir>")
    Console.Error.WriteLine("       Galaxy.SchemaGen generate [--schema-dir <dir>] [--out-dir <dir>]")
    Console.Error.WriteLine("       Galaxy.SchemaGen compat --base <git-ref-or-dir> [--candidate <dir>] [--labels <csv>]")
    Console.Error.WriteLine("       Galaxy.SchemaGen golden --check|--update [--schema-dir <dir>] [--golden-dir <dir>]")
    return 2
}
