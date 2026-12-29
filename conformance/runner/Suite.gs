package Galaxy.Conformance

import Galaxy.Conformance.Patterns
import Json.Schema
import System
import System.Collections.Generic
import System.IO
import System.Linq
import System.Text
import System.Text.Encodings.Web
import System.Text.Json
import System.Text.RegularExpressions

internal shared class ScenarioJson {
    internal func ObservationMilliseconds(limit JsonElement) int32 {
        if !ExactJsonNumber.TryGetNonNegativeInt32(limit, out let ms) {
            throw InvalidDataException("withinMs must be an integer from 0 through 2147483647")
        }
        return ms
    }

    internal func SchemaInput(scenario JsonElement, file string) JsonElement {
        if scenario.ValueKind != JsonValueKind.Object {
            return scenario
        }
        if scenario.TryGetProperty("steps", out let steps) && steps.ValueKind == JsonValueKind.Array {
            for i in 0 ... steps.GetArrayLength() {
                let step = steps[i]
                if step.ValueKind != JsonValueKind.Object {
                    continue
                }
                if step.TryGetProperty("op", out let op) && op.ValueKind == JsonValueKind.String && op.GetString() == "observe" &&
                   TryField(step, "args", "withinMs", out let limit) {
                    try {
                        let _ = ObservationMilliseconds(limit)
                    } catch (e InvalidDataException) {
                        throw InvalidDataException("$file: schema validation failed: /steps/$i/args/withinMs: ${e.Message}", e)
                    }
                }
                if step.TryGetProperty("expect", out let expectation) {
                    CheckExpectedCode(expectation, "$file: schema validation failed: /steps/$i/expect")
                }
                if step.TryGetProperty("expectFor", out let overrides) && overrides.ValueKind == JsonValueKind.Object {
                    for sdk in overrides.EnumerateObject() {
                        if sdk.Value.ValueKind == JsonValueKind.Object && sdk.Value.TryGetProperty("expect", out let expected) {
                            CheckExpectedCode(expected, "$file: schema validation failed: /steps/$i/expectFor/${sdk.Name}/expect")
                        }
                    }
                }
            }
        }
        if scenario.TryGetProperty("peer", out let peer) {
            if peer.ValueKind == JsonValueKind.Object && peer.TryGetProperty("incarnations", out let scripts) &&
               scripts.ValueKind == JsonValueKind.Array {
                for i in 0 ... scripts.GetArrayLength() {
                    CheckScriptIntegers(scripts[i], "$file: schema validation failed: /peer/incarnations/$i")
                }
            } else {
                CheckScriptIntegers(peer, "$file: schema validation failed: /peer")
            }
        }
        return ConformanceJson.WithCanonicalIntegers(scenario, SuiteJson.MaxDepth)
    }

    private func CheckExpectedCode(expectation JsonElement, path string) {
        if TryField(expectation, "error", "code", out let code) && !ExactJsonNumber.IsInteger(code) {
            throw InvalidDataException("$path/error/code: code must be an integer")
        }
    }

    private func CheckScriptIntegers(script JsonElement, path string) {
        if script.ValueKind != JsonValueKind.Array {
            return
        }
        for i in 0 ... script.GetArrayLength() {
            let entry = script[i]
            for verb in []string{"wait", "quiet"} {
                if TryField(entry, verb, "ms", out let ms) && !ExactJsonNumber.TryGetNonNegativeInt32(ms, out _) {
                    throw InvalidDataException("$path/$i/$verb/ms: ms must be an integer from 0 through 2147483647")
                }
            }
            if TryField(entry, "exit", "code", out let code) && !ExactJsonNumber.IsInteger(code) {
                throw InvalidDataException("$path/$i/exit/code: code must be an integer")
            }
        }
    }

    private func TryField(value JsonElement, parent string, name string, out field JsonElement) bool {
        field = JsonElement()
        return value.ValueKind == JsonValueKind.Object && value.TryGetProperty(parent, out let child) &&
               child.ValueKind == JsonValueKind.Object && child.TryGetProperty(name, out field)
    }
}

public class ConformanceSuite {
    public let Scenarios SortedDictionary[string, JsonElement] = SortedDictionary[string, JsonElement](StringComparer.Ordinal)
    public let Skips Dictionary[string, Dictionary[string, string]] = Dictionary[string, Dictionary[string, string]](StringComparer.Ordinal)
    public let Missing List[string] = List[string]()
    private let sections SortedDictionary[string, SortedSet[string]] = SortedDictionary[string, SortedSet[string]](StringComparer.Ordinal)
    private let tables JsonElement
    private let root string

    public init(directory string) {
        root = Path.GetFullPath(directory)
        tables = ManifestFragments.SpecTables(Path.Combine(root, "spec-tables"))
        for area in tables.GetProperty("areas").EnumerateObject() {
            AddSections(area.Value)
        }
        AddSections(tables.GetProperty("requiredSections"))
        AddSections(tables.GetProperty("otherSections"))
        if tables.TryGetProperty("testCoverage", out let tests) {
            for entry in tests.EnumerateObject() {
                let ids = SortedSet[string](StringComparer.Ordinal)
                for test in entry.Value.EnumerateArray() { let _ = ids.Add(test.GetString()!!) }
                sections.Add(entry.Name, ids)
            }
        }
        ReadUnitCoverage()

        let retired = HashSet[string](StringComparer.Ordinal)
        for entry in SuiteJson.Read(Path.Combine(root, "retired-ids.json")).EnumerateArray() {
            let id = entry.GetString()!!
            if !Regex.IsMatch(id, "^[a-z]+-[0-9]{3}\\z") || !retired.Add(id) {
                throw InvalidDataException("Invalid or duplicate retired id: $id")
            }
        }

        let schema = JsonSchema.Build(SuiteJson.Read(Path.Combine(root, "schema", "scenario.schema.json")))
        let dir = Path.Combine(root, "scenarios")
        let files = Directory.GetFiles(dir, "*.json", SearchOption.AllDirectories)
        Array.Sort(files, StringComparer.Ordinal)
        let paths = Dictionary[string, string](StringComparer.Ordinal)
        for file in files {
            let scenario = Validate(schema, file, true)
            let id = SuiteJson.Text(scenario, "id")
            if !Scenarios.TryAdd(id, scenario) {
                throw InvalidDataException("$file: duplicate scenario id '$id'")
            }
            paths.Add(id, file)
            if retired.Contains(id) {
                throw InvalidDataException("$file: retired id '$id'")
            }
        }
        for id, scenario in Scenarios {
            let area = id.Substring(0, id.IndexOf('-'))
            let file = paths[id]
            if !Regex.IsMatch(id, "^[a-z]+-[0-9]{3}\\z") || !tables.GetProperty("areas").TryGetProperty(area, out _) ||
               file != Path.Combine(dir, area, "$id.json") {
                throw InvalidDataException("$file: expected scenarios/<area>/<area>-<nnn>.json for '$id'")
            }
            if scenario.TryGetProperty("recording", out let recording) {
                CheckFixture("recording", RecordingsDirectory, recording.GetString()!!)
            }
            let steps = scenario.GetProperty("steps")
            CheckSteps(id, steps, tables)
            if scenario.TryGetProperty("eventGolden", out let golden) {
                CheckFixture("eventGolden", GoldensDirectory, SuiteJson.Text(golden, "file"))
                for field in []string{"afterStep", "sessionFrom"} {
                    let name = SuiteJson.Text(golden, field)
                    if !steps.EnumerateArray().Any(step -> step.TryGetProperty("id", out let key) && key.ValueEquals(name)) {
                        throw InvalidDataException("$id: eventGolden.$field must name a scenario step: '$name'")
                    }
                }
            }
            for item in scenario.GetProperty("covers").EnumerateArray() {
                Cover(id, item.GetString()!!)
            }
        }
        for section in tables.GetProperty("requiredSections").EnumerateArray() {
            let key = section.GetString()!!
            if sections[key].Count == 0 {
                Missing.Add(key)
            }
        }
        CheckManifests()
    }

    shared {
    public func LoadStandaloneScenarios(root string, scenarioPath string) SortedDictionary[string, JsonElement] {
        let schema = JsonSchema.Build(SuiteJson.Read(Path.Combine(root, "schema", "scenario.schema.json")))
        let files = if Directory.Exists(scenarioPath) {
            Directory.GetFiles(scenarioPath, "*.json", SearchOption.AllDirectories)
        } else if File.Exists(scenarioPath) {
            []string{scenarioPath}
        } else {
            throw FileNotFoundException("Self-test scenario path not found: '$scenarioPath'.")
        }
        Array.Sort(files, StringComparer.Ordinal)
        if files.Length == 0 {
            throw InvalidDataException("No scenario files found under '$scenarioPath'.")
        }
        let scenarios = SortedDictionary[string, JsonElement](StringComparer.Ordinal)
        for file in files {
            let scenario = Validate(schema, file, true)
            let id = SuiteJson.Text(scenario, "id")
            if !scenarios.TryAdd(id, scenario) {
                throw InvalidDataException("$file: duplicate scenario id '$id'")
            }
            CheckSteps(id, scenario.GetProperty("steps"), nil)
        }
        return scenarios
    }

    private func Validate(schema JsonSchema, file string, scenario bool = false) JsonElement {
        let value = SuiteJson.Read(file)
        let input = if scenario { ScenarioJson.SchemaInput(value, file) } else { value }
        let result = schema.Evaluate(input, EvaluationOptions{OutputFormat: OutputFormat.List})
        if !result.IsValid {
            let messages = List[string]()
            for finding in result.Details ?? List[EvaluationResults]() {
                if !finding.IsValid && finding.Errors != nil {
                    for keyword, message in finding.Errors!! {
                        messages.Add("${finding.InstanceLocation} [$keyword] $message")
                    }
                }
            }
            throw InvalidDataException("$file: schema validation failed: " + string.Join("; ", messages))
        }
        return value
    }

    private func CheckSteps(id string, steps JsonElement, tables JsonElement?) {
        let named = HashSet[string](StringComparer.Ordinal)
        let pending = HashSet[string](StringComparer.Ordinal)
        for step in steps.EnumerateArray() {
            let op = SuiteJson.Text(step, "op")
            let startsCall = step.TryGetProperty("async", out let start) && start.GetBoolean()
            if startsCall && (op == "observe" || op == "await" || op == "cancel") {
                throw InvalidDataException("$id: $op cannot start a pending operation")
            }
            if op == "cancel" || op == "await" {
                let target = SuiteJson.Text(step.GetProperty("args"), "step")
                if !pending.Contains(target) {
                    throw InvalidDataException("$id: $op references a non-pending step '$target'")
                }
                if op == "await" {
                    let _ = pending.Remove(target)
                }
            }
            if step.TryGetProperty("id", out let key) {
                let name = key.GetString()!!
                if !named.Add(name) {
                    throw InvalidDataException("$id: duplicate step '$name'")
                }
                if startsCall {
                    let _ = pending.Add(name)
                }
            }
            if let declared = tables {
                if step.TryGetProperty("expectFor", out let overrides) {
                    for item in overrides.EnumerateObject() {
                        let row = SuiteJson.Text(item.Value, "divergence")
                        if !declared.GetProperty("divergences").TryGetProperty(row, out let divergence) ||
                           !divergence.GetProperty("declaredFor").EnumerateArray().Any(sdk -> sdk.GetString() == item.Name) {
                            throw InvalidDataException("$id: no divergence '$row' for ${item.Name}")
                        }
                    }
                }
            }
        }
    }
    }

    internal prop RecordingsDirectory string -> Path.GetFullPath(Path.Combine(root, "recordings"))
    internal prop GoldensDirectory string -> Path.GetFullPath(Path.Combine(root, "goldens"))

    private func CheckFixture(kind string, directory string, name string) {
        let dir = DirectoryInfo(directory)
        let file = FileInfo(Path.Combine(dir.FullName, name))
        if name == "." || name == ".." || name.IndexOfAny([]char{'/', '\\', ':'}) >= 0 ||
           Path.IsPathRooted(name) || !file.Exists || dir.LinkTarget != nil || file.LinkTarget != nil ||
           (file.Attributes & FileAttributes.ReparsePoint) != FileAttributes.None ||
           (dir.Attributes & FileAttributes.ReparsePoint) != FileAttributes.None {
            throw InvalidDataException("$kind must name an existing file under ${dir.Name}/: $name")
        }
    }

    private func CheckManifests() {
        let schema = JsonSchema.Build(SuiteJson.Read(Path.Combine(root, "schema", "manifest.schema.json")))
        let dir = Path.Combine(root, "manifests")
        for sdk in []string{"dotnet", "python", "typescript"} {
            let manifest = Validate(schema, Path.Combine(dir, "$sdk.json"))
            let skips = Dictionary[string, string](StringComparer.Ordinal)
            Skips.Add(sdk, skips)
            for skip in manifest.GetProperty("skip").EnumerateArray() {
                let id = SuiteJson.Text(skip, "id")
                let feature = SuiteJson.Text(skip, "feature")
                if !Scenarios.ContainsKey(id) || !skips.TryAdd(id, SuiteJson.Text(skip, "reason")) {
                    throw InvalidDataException("$sdk: unknown or duplicate skip '$id'")
                }
                if !tables.GetProperty("features").TryGetProperty(feature, out let row) ||
                   !row.TryGetProperty(sdk, out let status) ||
                   (status.GetString() != "later" && status.GetString() != "not planned") {
                    throw InvalidDataException("$sdk: '$feature' cannot justify skipping '$id'")
                }
            }
        }
        if Directory.GetFiles(dir, "*.json", SearchOption.AllDirectories).Length != Skips.Count {
            throw InvalidDataException("Unexpected SDK manifest in $dir")
        }
    }

    private func AddSections(items JsonElement) {
        for item in items.EnumerateArray() {
            let _ = sections.TryAdd(item.GetString()!!, SortedSet[string](StringComparer.Ordinal))
        }
    }

    private func ReadUnitCoverage() {
        // Unit-only evidence is maintained in the index; other entries are derived from scenarios.
        let coverage = ManifestFragments.Coverage(ManifestFragments.Files(Path.Combine(root, "coverage")))
        for key, value in coverage.Values {
            if !Regex.IsMatch(key, "^[0-9]{2}(?:-[0-9]+)?-U[0-9]{3}\\z") || sections.ContainsKey(key) {
                continue
            }
            let tests = SortedSet[string](StringComparer.Ordinal)
            for reference in value.EnumerateArray() {
                let test = reference.GetString()!!
                if !Regex.IsMatch(test, "^xunit:(?:[A-Za-z_][A-Za-z0-9_]*\\.)+[A-Za-z_][A-Za-z0-9_]*\\z") ||
                    !tests.Add(test) {
                    throw InvalidDataException("${coverage.Sources[key]}: invalid or duplicate unit coverage reference for $key: $test")
                }
            }
            if tests.Count == 0 { throw InvalidDataException("${coverage.Sources[key]}: missing unit coverage reference for $key") }
            sections.Add(key, tests)
        }
    }

    private func Cover(id string, section string) {
        var key = section
        for {
            if !sections.TryGetValue(key, out let ids) {
                throw InvalidDataException("$id: unknown section '$key'")
            }
            let _ = ids.Add(id)
            let dot = key.LastIndexOf('.')
            if dot < 0 {
                return
            }
            key = key.Substring(0, dot)
        }
    }

    public func Coverage() []uint8 -> SerializeCoverage(sections.Keys)

    private func SerializeCoverage(keys IEnumerable[string]) []uint8 {
        using let bytes = MemoryStream()
        using let writer = Utf8JsonWriter(bytes, JsonWriterOptions{
            Indented: true, NewLine: "\n", Encoder: JavaScriptEncoder.UnsafeRelaxedJsonEscaping
        })
        writer.WriteStartObject()
        for section in keys {
            writer.WriteStartArray(section)
            for id in sections[section] {
                writer.WriteStringValue(id)
            }
            writer.WriteEndArray()
        }
        writer.WriteEndObject()
        writer.Flush()
        bytes.WriteByte(10)
        return bytes.ToArray()
    }

    public func CheckCoverage(write bool, strict bool, fragment string? = nil) {
        let dir = Path.Combine(root, "coverage")
        let files = ManifestFragments.Files(dir)
        let coverage = ManifestFragments.Coverage(files)
        let byFile = SortedDictionary[string, List[string]](StringComparer.Ordinal)
        for file in files { byFile.Add(file, List[string]()) }
        var destination string? = nil
        if let name = fragment {
            if !write || !Regex.IsMatch(name, "^[A-Za-z0-9][A-Za-z0-9._-]*\\.json\\z") {
                throw InvalidDataException("--coverage-fragment requires --write-coverage and a JSON filename")
            }
            let path = Path.Combine(dir, name)
            if !byFile.ContainsKey(path) && File.Exists(path) {
                throw InvalidDataException("Use the existing spelling of coverage fragment '$name'")
            }
            destination = path
        }
        for key in sections.Keys {
            if coverage.Sources.TryGetValue(key, out let file) {
                byFile[file].Add(key)
            } else if let path = destination {
                if !byFile.ContainsKey(path) { byFile.Add(path, List[string]()) }
                byFile[path].Add(key)
            } else {
                throw InvalidDataException("Coverage key '$key' has no fragment; regenerate with --write-coverage --coverage-fragment <slice>.json")
            }
        }
        for path, keys in byFile {
            let data = SerializeCoverage(keys)
            if File.Exists(path) && data.SequenceEqual(File.ReadAllBytes(path)) { continue }
            if !write {
                throw InvalidDataException("$path differs; regenerate with --write-coverage")
            }
            let _ = Directory.CreateDirectory(dir)
            File.WriteAllBytes(path, data)
        }
        if strict && Missing.Count > 0 {
            throw InvalidDataException("Uncovered required sections: " + string.Join(", ", Missing))
        }
    }
}
