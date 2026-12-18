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

public shared class SuiteJson {
    // The framing scenarios can contain 1,000 nested payload levels plus the harness envelope.
    public func Parse(text string) JsonElement {
        let value = JsonElement.Parse(text, JsonDocumentOptions{MaxDepth: 1100, AllowDuplicateProperties: false})
        // Escaped strings are normally decoded lazily, including unpaired surrogates.
        if text.Contains("\\u", StringComparison.Ordinal) {
            using let writer = Utf8JsonWriter(Stream.Null, JsonWriterOptions{MaxDepth: 1100})
            value.WriteTo(writer)
        }
        return value
    }

    public func Read(path string) JsonElement {
        try {
            return Parse(UTF8Encoding(false, true).GetString(File.ReadAllBytes(path)))
        } catch (e JsonException) {
            throw InvalidDataException("$path: ${e.Message}", e)
        }
    }

    public func Text(value JsonElement, field string) string -> value.GetProperty(field).GetString()!!

    internal func ObservationMilliseconds(limit JsonElement) int32 {
        if !ExactJsonNumber.TryGetNonNegativeInt32(limit, out let ms) {
            throw InvalidDataException("withinMs must be an integer from 0 through 2147483647")
        }
        return ms
    }

    // JsonSchema.Net treats some exponent spellings as non-integer. Validate
    // the exact range first and canonicalize only this protocol field for it.
    internal func WithCanonicalObservationDeadlines(scenario JsonElement, file string) JsonElement {
        if scenario.ValueKind != JsonValueKind.Object || !scenario.TryGetProperty("steps", out let steps) ||
           steps.ValueKind != JsonValueKind.Array {
            return scenario
        }
        let replacements = Dictionary[int32, int32]()
        for i in 0 ... steps.GetArrayLength() {
            let step = steps[i]
            if step.ValueKind != JsonValueKind.Object || !step.TryGetProperty("op", out let op) ||
               op.ValueKind != JsonValueKind.String || op.GetString() != "observe" ||
               !step.TryGetProperty("args", out let args) || args.ValueKind != JsonValueKind.Object ||
               !args.TryGetProperty("withinMs", out let limit) {
                continue
            }
            try {
                let ms = ObservationMilliseconds(limit)
                if !limit.TryGetInt32(out _) {
                    replacements.Add(i, ms)
                }
            } catch (e InvalidDataException) {
                throw InvalidDataException("$file: schema validation failed: /steps/$i/args/withinMs: ${e.Message}", e)
            }
        }
        if replacements.Count == 0 {
            return scenario
        }
        using let buffer = MemoryStream()
        using let writer = Utf8JsonWriter(buffer, JsonWriterOptions{MaxDepth: 1100})
        writer.WriteStartObject()
        for field in scenario.EnumerateObject() {
            if field.NameEquals("steps") {
                writer.WriteStartArray("steps")
                for i in 0 ... steps.GetArrayLength() {
                    if replacements.TryGetValue(i, out let ms) {
                        WriteObservationStep(writer, steps[i], ms)
                    } else {
                        steps[i].WriteTo(writer)
                    }
                }
                writer.WriteEndArray()
            } else {
                field.WriteTo(writer)
            }
        }
        writer.WriteEndObject()
        writer.Flush()
        return Parse(Encoding.UTF8.GetString(buffer.ToArray()))
    }

    private func WriteObservationStep(writer Utf8JsonWriter, step JsonElement, ms int32) {
        writer.WriteStartObject()
        for field in step.EnumerateObject() {
            if field.NameEquals("args") {
                writer.WriteStartObject("args")
                for argument in field.Value.EnumerateObject() {
                    if argument.NameEquals("withinMs") {
                        writer.WriteNumber("withinMs", ms)
                    } else {
                        argument.WriteTo(writer)
                    }
                }
                writer.WriteEndObject()
            } else {
                field.WriteTo(writer)
            }
        }
        writer.WriteEndObject()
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
        tables = SuiteJson.Read(Path.Combine(root, "spec-tables.json"))
        for area in tables.GetProperty("areas").EnumerateObject() {
            AddSections(area.Value)
        }
        AddSections(tables.GetProperty("requiredSections"))
        AddSections(tables.GetProperty("otherSections"))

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
                CheckRecording(recording.GetString()!!)
            }
            CheckSteps(id, scenario.GetProperty("steps"), tables)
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
        let input = if scenario { SuiteJson.WithCanonicalObservationDeadlines(value, file) } else { value }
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

    private func CheckRecording(name string) {
        let dir = DirectoryInfo(Path.Combine(root, "recordings"))
        let file = FileInfo(Path.Combine(dir.FullName, name))
        if name == "." || name == ".." || name.IndexOfAny([]char{'/', '\\', ':'}) >= 0 ||
           Path.IsPathRooted(name) || !file.Exists || dir.LinkTarget != nil || file.LinkTarget != nil ||
           (file.Attributes & FileAttributes.ReparsePoint) != FileAttributes.None ||
           (dir.Attributes & FileAttributes.ReparsePoint) != FileAttributes.None {
            throw InvalidDataException("recording must name an existing file under recordings/: $name")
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

    public func Coverage() []uint8 {
        using let bytes = MemoryStream()
        using let writer = Utf8JsonWriter(bytes, JsonWriterOptions{
            Indented: true, NewLine: "\n", Encoder: JavaScriptEncoder.UnsafeRelaxedJsonEscaping
        })
        writer.WriteStartObject()
        for section, ids in sections {
            writer.WriteStartArray(section)
            for id in ids {
                writer.WriteStringValue(id)
            }
            writer.WriteEndArray()
        }
        writer.WriteEndObject()
        writer.Flush()
        bytes.WriteByte(10)
        return bytes.ToArray()
    }

    public func CheckCoverage(write bool, strict bool) {
        let path = Path.Combine(root, "coverage.json")
        let data = Coverage()
        if write {
            File.WriteAllBytes(path, data)
        } else if !File.Exists(path) || !data.SequenceEqual(File.ReadAllBytes(path)) {
            throw InvalidDataException("coverage.json differs; regenerate with --write-coverage")
        }
        if strict && Missing.Count > 0 {
            throw InvalidDataException("Uncovered required sections: " + string.Join(", ", Missing))
        }
    }
}
