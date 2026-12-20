package Galaxy.Base.Configuration

import System
import System.Buffers
import System.Collections.Generic
import System.Collections.ObjectModel
import System.IO
import System.Linq
import System.Text.Json
import System.Threading
import System.Threading.Tasks

public sealed class SettingsSnapshot : IConfigSection {
    public let Values IReadOnlyDictionary[string, JsonElement]
    public let Problems IReadOnlyList[ConfigurationProblem]

    internal init(values OrderedDictionary[string, JsonElement], problems List[ConfigurationProblem]) {
        Values = ReadOnlyDictionary[string, JsonElement](values)
        Problems = problems.AsReadOnly()
    }

    public func Get(key string) JsonElement? ->
        if Values.TryGetValue(key, out let value) { value } else { nil }
}

public sealed class SettingsFile {
    private let path string
    private let store JsonFileStore
    private let metadata SettingsMetadata
    private let repository bool
    private let source string

    public convenience init(path string, clock TimeProvider, repository bool = false) {
        init(path, clock, SettingsRegistry.Product, repository)
    }

    internal init(path string, clock TimeProvider, metadata SettingsMetadata, repository bool = false) {
        this.path = Path.GetFullPath(path)
        store = JsonFileStore(this.path, clock)
        this.metadata = metadata
        this.repository = repository
        source = if repository { ConfigurationSource.Repo } else { ConfigurationSource.User }
    }

    public async func ReadAsync(cancellationToken CancellationToken) Task[SettingsSnapshot] {
        let raw = await store.ReadAsync(cancellationToken).ConfigureAwait(false)
        return Project(raw)
    }

    // A nil argument removes a key; JSON null is a supplied value.
    public async func WriteKeyAsync(key string, value JsonElement?, cancellationToken CancellationToken) Task[SettingsSnapshot] {
        let name = metadata.Root.Find(key)?.Name ?? key
        let raw = await store.MutateAsync((current, values) -> {
            // Work from the freshly parsed file, never from the projected defaults.
            if Project(current).Problems.Any(problem -> problem.Code == ConfigurationProblemCodes.MalformedFile) {
                throw InvalidConfigurationException(path)
            }
            let touched = HashSet[string](StringComparer.Ordinal)
            for entry in values.Keys.ToArray() {
                if (metadata.Root.Find(entry)?.Name ?? entry) == name || (repository && IsPrototypeKey(entry)) {
                    let _ = values.Remove(entry)
                    let _ = touched.Add(entry)
                } else if repository {
                    values[entry] = StripPrototypeKeys(values[entry])
                }
            }
            if value != nil && !(repository && IsPrototypeKey(name)) {
                values[name] = if repository { StripPrototypeKeys(value.Value) } else { value.Value.Clone() }
            }
            let _ = touched.Add(name)
            return touched
        }, cancellationToken).ConfigureAwait(false)
        return Project(raw)
    }

    private func Project(raw JsonFileSnapshot) SettingsSnapshot {
        let problems = List[ConfigurationProblem]()
        for problem in raw.Problems {
            problems.Add(ConfigurationProblem(problem.Code, source, problem.Path, problem.Key, problem.Line, problem.ByteOffset))
        }
        try {
            return SettingsSnapshot(ProjectObject(raw.Values, metadata.Root, problems), problems)
        } catch (InvalidOperationException) {
            // JsonElement cannot decode a property name containing an isolated surrogate.
            problems.Clear()
            Report(problems, ConfigurationProblemCodes.MalformedFile, nil)
            return SettingsSnapshot(ProjectObject(OrderedDictionary[string, JsonElement](), metadata.Root, problems), problems)
        }
    }

    private func ProjectObject(members IEnumerable[KeyValuePair[string, JsonElement]], node SettingsNode,
                               problems List[ConfigurationProblem]) OrderedDictionary[string, JsonElement] {
        let result = OrderedDictionary[string, JsonElement](StringComparer.Ordinal)
        for member in members {
            if repository && IsPrototypeKey(member.Key) { continue }
            if node.Path.Length == 0 && member.Key == "$$schema" {
                if member.Value.ValueKind != JsonValueKind.String {
                    Report(problems, ConfigurationProblemCodes.InvalidValue, member.Key)
                }
                continue
            }
            let child = node.Find(member.Key)
            if child == nil {
                Report(problems, ConfigurationProblemCodes.UnknownKey,
                    if node.Path.Length == 0 { member.Key } else { node.Path + "." + member.Key })
                result[member.Key] = if repository { StripPrototypeKeys(member.Value) } else { member.Value }
                continue
            }
            let value = ProjectValue(member.Value, child, problems)
            if value != nil { result[child.Name] = value.Value }
            else { let _ = result.Remove(child.Name) }
        }
        for child in node.Children.Values {
            if !result.ContainsKey(child.Name) {
                let fallback = Fallback(child)
                if fallback != nil { result.Add(child.Name, fallback.Value) }
            }
        }
        return result
    }

    private func ProjectValue(raw JsonElement, node SettingsNode, problems List[ConfigurationProblem]) JsonElement? {
        let leaf = node.Leaf
        let value = if repository && leaf != nil { StripPrototypeKeys(raw) } else { raw }
        if leaf != nil {
            let valid = leaf.Validate(value)
            if valid != nil { return valid }
        } else {
            if node.ArrayItems && value.ValueKind == JsonValueKind.Array {
                return Encode(writer -> {
                    writer.WriteStartArray()
                    for item in value.EnumerateArray() {
                        if item.ValueKind == JsonValueKind.Object {
                            WriteObject(writer, ProjectObject(PersistenceJson.CopyObject(item), node, problems))
                        } else {
                            WriteRaw(writer, item)
                        }
                    }
                    writer.WriteEndArray()
                })
            }
            if value.ValueKind == JsonValueKind.Object && !node.ArrayItems && node.Children.Count != 0 {
                return Encode(writer -> WriteObject(writer, ProjectObject(PersistenceJson.CopyObject(value), node, problems)))
            }
            if node.BooleanAlias && IsSettingsBoolean(value) {
                let alias = OrderedDictionary[string, JsonElement](StringComparer.Ordinal)
                alias.Add("enabled", value)
                return Encode(writer -> WriteObject(writer, ProjectObject(alias, node, problems)))
            }
            if node.Description == nil {
                if value.ValueKind == JsonValueKind.Object && !node.ArrayItems {
                    return Encode(writer -> WriteObject(writer, ProjectObject(PersistenceJson.CopyObject(value), node, problems)))
                }
                return if repository { StripPrototypeKeys(value) } else { value }
            }
        }
        Report(problems, ConfigurationProblemCodes.InvalidValue, node.Path)
        return Fallback(node)
    }

    private func Fallback(node SettingsNode) JsonElement? {
        let leaf = node.Leaf
        if leaf != nil { return leaf.DefaultValue }
        let defaults = OrderedDictionary[string, JsonElement](StringComparer.Ordinal)
        for child in node.Children.Values {
            let value = Fallback(child)
            if value != nil { defaults.Add(child.Name, value.Value) }
        }
        return if defaults.Count == 0 { nil } else { Encode(writer -> WriteObject(writer, defaults)) }
    }

    private func Report(problems List[ConfigurationProblem], code string, key string?) {
        problems.Add(ConfigurationProblem(code, source, path, key))
    }

    private func IsPrototypeKey(key string) bool ->
        key == "__proto__" || key == "constructor" || key == "prototype"

    private func StripPrototypeKeys(value JsonElement) JsonElement {
        if value.ValueKind != JsonValueKind.Object && value.ValueKind != JsonValueKind.Array { return value }
        return Encode(writer -> WriteStripped(writer, value))
    }

    private func WriteStripped(writer Utf8JsonWriter, value JsonElement) {
        switch value.ValueKind {
            case JsonValueKind.Object: {
                writer.WriteStartObject()
                for member in value.EnumerateObject() {
                    if IsPrototypeKey(member.Name) { continue }
                    writer.WritePropertyName(member.Name)
                    WriteStripped(writer, member.Value)
                }
                writer.WriteEndObject()
            }
            case JsonValueKind.Array: {
                writer.WriteStartArray()
                for item in value.EnumerateArray() { WriteStripped(writer, item) }
                writer.WriteEndArray()
            }
            default: WriteRaw(writer, value)
        }
    }

    private func WriteObject(writer Utf8JsonWriter, values OrderedDictionary[string, JsonElement]) {
        writer.WriteStartObject()
        for member in values {
            writer.WritePropertyName(member.Key)
            WriteRaw(writer, member.Value)
        }
        writer.WriteEndObject()
    }

    private func WriteRaw(writer Utf8JsonWriter, value JsonElement) {
        writer.WriteRawValue(value.GetRawText(), skipInputValidation: true)
    }

    private func Encode(write Action[Utf8JsonWriter]) JsonElement {
        let buffer = ArrayBufferWriter[uint8]()
        using let writer = Utf8JsonWriter(buffer)
        write(writer)
        writer.Flush()
        return JsonElement.Parse(buffer.WrittenSpan,
            JsonDocumentOptions{CommentHandling: JsonCommentHandling.Skip, AllowTrailingCommas: true})
    }
}
