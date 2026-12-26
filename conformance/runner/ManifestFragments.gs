package Galaxy.Conformance

import System
import System.Collections.Generic
import System.IO
import System.Text
import System.Text.Json

internal class FragmentEntries {
    internal let Values OrderedDictionary[string, JsonElement] = OrderedDictionary[string, JsonElement](StringComparer.Ordinal)
    internal let Sources Dictionary[string, string] = Dictionary[string, string](StringComparer.Ordinal)

    internal func Add(key string, value JsonElement, file string) {
        if Sources.TryGetValue(key, out let previous) {
            throw InvalidDataException("$file: duplicate key '$key' (first declared in $previous)")
        }
        Sources.Add(key, file)
        Values.Add(key, value)
    }
}

internal shared class ManifestFragments {
    internal func Files(dir string) []string {
        if !Directory.Exists(dir) { return []string{} }
        let files = Directory.GetFiles(dir, "*.json")
        Array.Sort(files, StringComparer.Ordinal)
        return files
    }

    internal func Coverage(files []string) FragmentEntries {
        let entries = FragmentEntries()
        for file in files {
            for row in ReadObject(file).EnumerateObject() {
                CheckStrings(row.Value, "$file: '${row.Name}'")
                entries.Add(row.Name, row.Value, file)
            }
        }
        return entries
    }

    internal func SpecTables(dir string) JsonElement {
        let files = Files(dir)
        if files.Length == 0 { throw InvalidDataException("$dir: no spec-table fragments") }
        let names = []string{"areas", "divergences", "features", "otherSections", "requiredSections", "testCoverage"}
        let tables = Dictionary[string, FragmentEntries](StringComparer.Ordinal)
        let declared = HashSet[string](StringComparer.Ordinal)
        for name in names { tables.Add(name, FragmentEntries()) }
        for file in files {
            for table in ReadObject(file).EnumerateObject() {
                let name = table.Name
                if !tables.TryGetValue(name, out let entries) { throw InvalidDataException("$file: unknown table '$name'") }
                let _ = declared.Add(name)
                let path = "$file: '$name'"
                if IsSectionList(name) {
                    CheckStrings(table.Value, path)
                    for section in table.Value.EnumerateArray() {
                        entries.Add(section.GetString()!!, section, file)
                    }
                } else {
                    RequireKind(table.Value, JsonValueKind.Object, path)
                    for row in table.Value.EnumerateObject() {
                        CheckTableRow(name, row, "$path row '${row.Name}'")
                        entries.Add(row.Name, row.Value, file)
                    }
                }
            }
        }
        for name in names {
            if name != "testCoverage" && !declared.Contains(name) {
                throw InvalidDataException("$dir: missing spec table '$name'")
            }
        }
        return SuiteJson.Parse(Encoding.UTF8.GetString(NdjsonCodec.EncodeLine(writer -> {
            writer.WriteStartObject()
            for name in names {
                if IsSectionList(name) {
                    writer.WriteStartArray(name)
                    for _, value in tables[name].Values { value.WriteTo(writer) }
                    writer.WriteEndArray()
                } else {
                    writer.WriteStartObject(name)
                    for key, value in tables[name].Values {
                        writer.WritePropertyName(key)
                        value.WriteTo(writer)
                    }
                    writer.WriteEndObject()
                }
            }
            writer.WriteEndObject()
        })))
    }

    private func ReadObject(file string) JsonElement {
        try {
            let value = SuiteJson.Parse(UTF8Encoding(false, true).GetString(File.ReadAllBytes(file)))
            RequireKind(value, JsonValueKind.Object, file)
            return value
        } catch (e JsonException) {
            throw InvalidDataException("$file: invalid JSON: ${e.Message}", e)
        } catch (e DecoderFallbackException) {
            throw InvalidDataException("$file: invalid UTF-8", e)
        }
    }

    private func IsSectionList(name string) bool -> name == "otherSections" || name == "requiredSections"

    private func CheckTableRow(table string, row JsonProperty, path string) {
        if table == "areas" || table == "testCoverage" {
            CheckStrings(row.Value, path)
        } else {
            RequireKind(row.Value, JsonValueKind.Object, path)
            for field in row.Value.EnumerateObject() {
                let key = field.Name
                if table == "divergences" && key == "declaredFor" {
                    CheckStrings(field.Value, "$path field '$key'")
                } else {
                    RequireKind(field.Value, JsonValueKind.String, "$path field '$key'")
                }
            }
            if table == "divergences" && !row.Value.TryGetProperty("declaredFor", out _) {
                throw InvalidDataException("$path: missing 'declaredFor'")
            }
        }
    }

    private func CheckStrings(value JsonElement, path string) {
        RequireKind(value, JsonValueKind.Array, path)
        for item in value.EnumerateArray() { RequireKind(item, JsonValueKind.String, "$path entry") }
    }

    private func RequireKind(value JsonElement, expected JsonValueKind, path string) {
        if value.ValueKind != expected {
            throw InvalidDataException("$path: expected JSON $expected, got ${value.ValueKind}")
        }
    }
}
