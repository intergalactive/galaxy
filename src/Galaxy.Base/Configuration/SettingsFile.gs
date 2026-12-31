package Galaxy.Base.Configuration

import System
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
    internal let LayerValues IReadOnlyDictionary[string, JsonElement]
    internal let ModelFamily string?
    internal let ConfiguredTools JsonElement

    internal init(values OrderedDictionary[string, JsonElement], problems List[ConfigurationProblem], modelFamily string? = nil,
                  configuredTools JsonElement = default(JsonElement)) {
        LayerValues = ReadOnlyDictionary[string, JsonElement](values)
        Values = SettingsMerge.EffectiveValues(LayerValues)
        Problems = problems.AsReadOnly()
        ModelFamily = modelFamily
        ConfiguredTools = configuredTools
    }

    public func Get(key string) JsonElement? ->
        if Values.TryGetValue(key, out let value) { value } else { nil }

    internal func ReadModelFamily() string? {
        guard let service = Get("service") else { return nil }
        return if service.ValueKind == JsonValueKind.Object &&
            service.TryGetProperty("agent", out let agent) && agent.ValueKind == JsonValueKind.Object &&
            agent.TryGetProperty("modelFamily", out let key) && key.ValueKind == JsonValueKind.String {
            PersistenceJson.DecodeString(key)
        } else { nil }
    }

}

public sealed class SettingsFile {
    private let path string
    private let store JsonFileStore
    private let metadata SettingsMetadata
    private let repository bool

    public convenience init(path string, clock TimeProvider, repository bool = false) {
        init(path, clock, SettingsRegistry.Product, repository)
    }

    internal init(path string, clock TimeProvider, metadata SettingsMetadata, repository bool = false) {
        this.path = Path.GetFullPath(path)
        store = JsonFileStore(this.path, clock, false, settings: metadata.Root)
        this.metadata = metadata
        this.repository = repository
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
                if (metadata.Root.Find(entry)?.Name ?? entry) == name || (repository && SettingsInput.IsPrototypeKey(entry)) {
                    let _ = values.Remove(entry)
                    let _ = touched.Add(entry)
                } else if repository {
                    values[entry] = SettingsInput.PrepareRepository(values[entry])
                }
            }
            if value != nil && !(repository && SettingsInput.IsPrototypeKey(name)) {
                values[name] = if repository { SettingsInput.PrepareRepository(value.Value) } else { value.Value.Clone() }
            }
            let _ = touched.Add(name)
            return touched
        }, cancellationToken).ConfigureAwait(false)
        return Project(raw)
    }

    private func Project(raw JsonFileSnapshot) SettingsSnapshot {
        let source = if repository { ConfigurationSource.Repo } else { ConfigurationSource.User }
        return SettingsProjection(path, metadata, source, repository, true).Project(raw.Values,
            List[ConfigurationProblem](raw.Problems.Select(p ->
                ConfigurationProblem(p.Code, source, p.Path, p.Key, p.Line, p.ByteOffset))))
    }
}

internal sealed class SettingsProjection(path string, metadata SettingsMetadata, source string,
                                         repository bool = false, includeDefaults bool = false) {
    internal func Read(bytes ReadOnlyMemory[uint8]?) SettingsSnapshot {
        let problems = List[ConfigurationProblem]()
        if bytes != nil {
            let payload = PersistenceJson.WithoutBom(bytes.Value)
            try {
                using let json = PersistenceJson.ParseJsonc(payload)
                return Project(PersistenceJson.CopyObject(json.RootElement.Clone()), problems)
            } catch (e JsonException) {
                if !PersistenceJson.IsTriviaOnly(payload.Span) {
                    problems.Add(ConfigurationProblem(ConfigurationProblemCodes.MalformedFile, source, path, nil,
                        e.LineNumber, e.BytePositionInLine))
                }
            } catch (InvalidOperationException) {
                Report(problems, ConfigurationProblemCodes.MalformedFile, nil)
            }
        }
        return Project(OrderedDictionary[string, JsonElement](), problems)
    }

    internal func ReadObject(value JsonElement) SettingsSnapshot {
        let problems = List[ConfigurationProblem]()
        try {
            return Project(PersistenceJson.CopyObject(value.Clone()), problems)
        } catch (e Exception) when (e is JsonException or InvalidOperationException) {
            Report(problems, ConfigurationProblemCodes.MalformedFile, nil)
            return Project(OrderedDictionary[string, JsonElement](), problems)
        }
    }

    internal func Project(values IReadOnlyDictionary[string, JsonElement], problems List[ConfigurationProblem]) SettingsSnapshot {
        try {
            return SettingsSnapshot(ProjectObject(values, metadata.Root, problems, ""), problems)
        } catch (InvalidOperationException) {
            // JsonElement cannot decode a property name containing an isolated surrogate.
            problems.Clear()
            Report(problems, ConfigurationProblemCodes.MalformedFile, nil)
            return SettingsSnapshot(ProjectObject(OrderedDictionary[string, JsonElement](), metadata.Root, problems, ""), problems)
        }
    }

    private func ProjectObject(members IEnumerable[KeyValuePair[string, JsonElement]], node SettingsNode,
                               problems List[ConfigurationProblem], location string) OrderedDictionary[string, JsonElement] {
        let result = OrderedDictionary[string, JsonElement](StringComparer.Ordinal)
        for member in members {
            if repository && SettingsInput.IsPrototypeKey(member.Key) { continue }
            if node.Path.Length == 0 && member.Key == "$$schema" {
                if member.Value.ValueKind != JsonValueKind.String {
                    Report(problems, ConfigurationProblemCodes.InvalidValue, member.Key)
                }
                continue
            }
            let child = node.Find(member.Key)
            if child == nil {
                Report(problems, ConfigurationProblemCodes.UnknownKey, Join(location, member.Key))
                result[member.Key] = Opaque(member.Value)
                continue
            }
            if child.Path == "service.agent.modelFamily" && source is ("option" or "client" or "machine") { continue }
            let value = ProjectValue(member.Value, child, problems, Join(location, child.Name))
            if value != nil { result[child.Name] = value.Value }
            else { let _ = result.Remove(child.Name) }
        }
        if includeDefaults {
            for child in node.Children.Values {
                if !result.ContainsKey(child.Name) {
                    let fallback = Fallback(child)
                    if fallback != nil { result.Add(child.Name, fallback.Value) }
                }
            }
        }
        return result
    }

    private func ProjectValue(raw JsonElement, node SettingsNode, problems List[ConfigurationProblem], location string) JsonElement? {
        let leaf = node.Leaf
        if leaf != nil {
            let valid = leaf.Validate(Opaque(raw))
            if valid != nil { return valid }
        } else if node.ClosedObject {
            let valid = ProjectClosedObject(raw, node, problems, location)
            if valid != nil { return valid }
        } else {
            if node.ArrayItems && raw.ValueKind == JsonValueKind.Array {
                return SettingsInput.Encode(writer -> {
                    writer.WriteStartArray()
                    for item in raw.EnumerateArray() {
                        if item.ValueKind == JsonValueKind.Object {
                            WriteObject(writer, ProjectObject(PersistenceJson.CopyObject(item), node, problems, location))
                        } else {
                            SettingsInput.WriteRaw(writer, Opaque(item))
                        }
                    }
                    writer.WriteEndArray()
                })
            }
            if raw.ValueKind == JsonValueKind.Object && !node.ArrayItems {
                let entry = node.MapEntry
                if entry != nil {
                    return ProjectMap(raw, entry, problems, location)
                }
                if node.Description == nil && node.Children.Count == 0 { return Opaque(raw) }
                return SettingsInput.Encode(writer ->
                    WriteObject(writer, ProjectObject(PersistenceJson.CopyObject(raw), node, problems, location)))
            }
            if node.BooleanAlias && IsSettingsBoolean(raw) {
                let alias = OrderedDictionary[string, JsonElement](StringComparer.Ordinal)
                alias.Add("enabled", raw)
                return SettingsInput.Encode(writer -> WriteObject(writer, ProjectObject(alias, node, problems, location)))
            }
            if node.Description == nil { return Opaque(raw) }
        }
        Report(problems, ConfigurationProblemCodes.InvalidValue, location)
        if node.Path == SettingsMerge.HeadersProviderPath { return SettingsMerge.DisabledHeadersProvider }
        return Fallback(node)
    }

    private func ProjectClosedObject(raw JsonElement, node SettingsNode,
                                     problems List[ConfigurationProblem], location string) JsonElement? {
        if raw.ValueKind != JsonValueKind.Object { return nil }
        let fields = CopyClosedObject(raw)
        if fields == nil { return nil }
        let members = OrderedDictionary[string, JsonElement?](StringComparer.Ordinal)
        var invalidSpelling = false
        for member in fields {
            if repository && SettingsInput.IsPrototypeKey(member.Key) { continue }
            let child = node.Find(member.Key)
            let leaf = child?.Leaf
            if child == nil || leaf == nil { return nil }
            let valid = leaf.Validate(member.Value)
            if valid == nil { invalidSpelling = true }
            members[child.Name] = valid
        }
        let result = OrderedDictionary[string, JsonElement](StringComparer.Ordinal)
        for child in node.Children.Values {
            let leaf = child.Leaf
            if leaf == nil { continue }
            if members.TryGetValue(child.Name, out let value) {
                if value == nil { return nil }
                result.Add(child.Name, value.Value)
            } else {
                if leaf.Required { return nil }
                if includeDefaults && leaf.DefaultValue != nil { result.Add(child.Name, leaf.DefaultValue.Value) }
            }
        }
        if invalidSpelling { Report(problems, ConfigurationProblemCodes.InvalidValue, location) }
        return SettingsInput.EncodeObject(result)
    }

    private func CopyClosedObject(raw JsonElement) OrderedDictionary[string, JsonElement]? {
        try { return PersistenceJson.CopyObject(raw) }
        catch (InvalidOperationException) { return nil }
    }

    private func ProjectMap(raw JsonElement, entry SettingsNode, problems List[ConfigurationProblem], location string) JsonElement {
        let result = OrderedDictionary[string, JsonElement](StringComparer.Ordinal)
        for member in PersistenceJson.CopyObject(raw) {
            if repository && SettingsInput.IsPrototypeKey(member.Key) { continue }
            let value JsonElement? = if entry.Children.Count == 0 { Opaque(member.Value) }
                else { ProjectValue(member.Value, entry, problems, Join(location, member.Key)) }
            if value != nil { result.Add(member.Key, value.Value) }
        }
        return SettingsInput.Encode(writer -> WriteObject(writer, result))
    }

    private func Opaque(value JsonElement) JsonElement -> if repository { SettingsInput.PrepareRepository(value) } else { value }

    private func Join(location string, key string) string -> if location.Length == 0 { key } else { location + "." + key }

    private func Fallback(node SettingsNode) JsonElement? {
        if !includeDefaults || node.ClosedObject { return nil }
        let leaf = node.Leaf
        if leaf != nil { return leaf.DefaultValue }
        let defaults = OrderedDictionary[string, JsonElement](StringComparer.Ordinal)
        for child in node.Children.Values {
            let value = Fallback(child)
            if value != nil { defaults.Add(child.Name, value.Value) }
        }
        return if defaults.Count == 0 { nil } else { SettingsInput.Encode(writer -> WriteObject(writer, defaults)) }
    }

    private func Report(problems List[ConfigurationProblem], code string, key string?) {
        problems.Add(ConfigurationProblem(code, source, path, key))
    }

    private func WriteObject(writer Utf8JsonWriter, values OrderedDictionary[string, JsonElement]) {
        writer.WriteStartObject()
        for member in values {
            writer.WritePropertyName(member.Key)
            SettingsInput.WriteRaw(writer, member.Value)
        }
        writer.WriteEndObject()
    }
}
