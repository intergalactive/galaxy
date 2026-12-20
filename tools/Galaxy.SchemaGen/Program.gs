package Galaxy.Tools.SchemaGen

import Galaxy.Base.Configuration
import System
import System.Collections.Generic
import System.Globalization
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
        case "settings": RunSettings(args)
        default: Usage()
    }
}

func RunSettings(args []string) int32 {
    if args.Length != 3 || (args[1] != "--check" && args[1] != "--update") {
        return Usage()
    }
    let update = args[1] == "--update"
    let directory = args[2]
    return RunErrors(() -> {
        let errors = List[string]()
        if update { let _ = Directory.CreateDirectory(directory) }
        for artifact in [](string, []uint8){
            (SettingsArtifacts.SchemaFile, SettingsArtifacts.GenerateSchema()),
            (SettingsArtifacts.MetadataFile, SettingsArtifacts.GenerateMetadata())} {
            let (name, bytes) = artifact
            let path = Path.Combine(directory, name)
            if update { File.WriteAllBytes(path, bytes) }
            else if !File.Exists(path) || !bytes.AsSpan().SequenceEqual(File.ReadAllBytes(path)) {
                errors.Add("SETTINGS: missing or stale generated file: $path")
            }
        }
        return errors.ToArray()
    })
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
    var waiveExperimental = false
    let options = Dictionary[string, string](StringComparer.Ordinal)
    var i = 1
    while i < args.Length {
        let key = args[i]
        if key == "--waive-experimental" {
            if waiveExperimental {
                return Usage()
            }
            waiveExperimental = true
            i += 1
            continue
        }
        let allowEmpty = key == "--labels"
        if (key != "--base-git" && key != "--base-dir" && key != "--candidate" && key != "--schema-dir" && key != "--labels" && key != "--as-of") ||
           i + 1 == args.Length {
            return Usage()
        }
        let value = args[i + 1]
        if (!allowEmpty && string.IsNullOrWhiteSpace(value)) ||
           value.StartsWith("--", StringComparison.Ordinal) ||
           !options.TryAdd(key, value) {
            return Usage()
        }
        i += 2
    }
    if options.ContainsKey("--base-git") == options.ContainsKey("--base-dir") ||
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
    let labelList = List[string]()
    if waiveExperimental {
        labelList.Add(SchemaCompat.BreakOkLabel)
    } else {
        let rawLabels = if options.TryGetValue("--labels", out let cliLabels) {
            cliLabels
        } else {
            Environment.GetEnvironmentVariable("GITHUB_PR_LABELS")
        }
        labelList.AddRange(SchemaCompat.ParseLabels(rawLabels))
    }
    var timeProvider TimeProvider = TimeProvider.System
    if options.TryGetValue("--as-of", out let asOfRaw) {
        if !DateTimeOffset.TryParse(asOfRaw, CultureInfo.InvariantCulture, DateTimeStyles.AssumeUniversal | DateTimeStyles.AdjustToUniversal, out let parsedAsOf) {
            Console.Error.WriteLine("COMPAT: invalid --as-of timestamp '$asOfRaw'. Expected ISO-8601 date or timestamp.")
            return 2
        }
        timeProvider = FixedTimeProvider(parsedAsOf)
    }
    try {
        let report = if options.TryGetValue("--base-git", out let gitRef) {
            SchemaCompat.CheckGitBase(gitRef, candidate, labelList.ToArray(), timeProvider)
        } else {
            SchemaCompat.CheckDirectories(options["--base-dir"], candidate, labelList.ToArray(), timeProvider)
        }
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

internal class FixedTimeProvider : TimeProvider {
    private let utcNow DateTimeOffset

    internal init(utcNow DateTimeOffset) {
        this.utcNow = utcNow
    }

    public override func GetUtcNow() DateTimeOffset -> utcNow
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
    Console.Error.WriteLine("       Galaxy.SchemaGen compat (--base-git <ref> | --base-dir <dir>) [--candidate <dir>] [--labels <csv>] [--waive-experimental] [--as-of <YYYY-MM-DD>]")
    Console.Error.WriteLine("       Galaxy.SchemaGen golden --check|--update [--schema-dir <dir>] [--golden-dir <dir>]")
    Console.Error.WriteLine("       Galaxy.SchemaGen settings --check|--update <dir>")
    return 2
}
