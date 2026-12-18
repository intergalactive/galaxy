package Galaxy.Tools.SchemaGen

import System
import System.Collections.Generic
import System.IO
import System.Text
import System.Text.Json

public shared class SchemaLint {
    public func Check(schemaDir string) []string {
        return SchemaInputs(schemaDir, true).Errors.ToArray()
    }
}

internal class SchemaInputs {
    internal let Errors List[string] = List[string]()
    internal let Documents Dictionary[string, JsonElement] = Dictionary[string, JsonElement](StringComparer.Ordinal)
    internal let References ApiReferences = ApiReferences()
    internal var Version int32 = 0

    internal init(schemaDir string, includeRemote bool, indexContracts bool = false) {
        let versionFile = "protocol-version.json"
        Read(schemaDir, versionFile)
        if Documents.TryGetValue(versionFile, out let root) {
            if root.ValueKind != JsonValueKind.Object || root.GetPropertyCount() != 1 ||
               !root.TryGetProperty("version", out let version) || version.ValueKind != JsonValueKind.Number ||
               !version.TryGetInt32(out let number) || number < 1 {
                Errors.Add("SG004 $versionFile#/version: expected the sole field 'version' to be a positive integer.")
            } else if number != 1 {
                Errors.Add("SG004 $versionFile#/version: unsupported protocol version $number; only version 1 has lint rules.")
                return
            } else {
                Version = number
            }
        }

        let rules = SchemaRules(Errors, References, indexContracts)
        for name in []string{"api.schema.json", "session-events.schema.json", "lifecycle-diagnostics.schema.json", "remote.schema.json"} {
            if name == "remote.schema.json" && (!includeRemote || !File.Exists(Path.Combine(schemaDir, name))) {
                continue
            }
            Read(schemaDir, name)
            if !Documents.TryGetValue(name, out let schema) {
                continue
            }
            let path = "$name#"
            if schema.ValueKind != JsonValueKind.Object {
                Errors.Add("SG003 $path: expected a schema object.")
                continue
            }
            if !schema.TryGetProperty("$$schema", out _) {
                Errors.Add("SG002 $path/$$schema: expected ${SchemaRules.Draft201909}.")
            }
            if name == "api.schema.json" {
                ApiRules(schema, Errors, rules, path).Check()
            } else {
                let position = if indexContracts { ApiPosition(path, path) } else { nil }
                rules.Check(schema, path, position)
                if indexContracts && name == "session-events.schema.json" &&
                   schema.TryGetProperty("events", out let events) && events.ValueKind == JsonValueKind.Object {
                    for entry in events.EnumerateObject() {
                        rules.Check(entry.Value, "$path/events/${SchemaRules.Escape(entry.Name)}", position)
                        References.AddContractRoot(entry.Value)
                    }
                }
            }
            if indexContracts {
                References.AddContractRoot(schema)
                // The emitter consumes every top-level entry, not only referenced definitions.
                for key in []string{"definitions", "$$defs"} {
                    let definitions = Field(schema, key)
                    if definitions.ValueKind == JsonValueKind.Object {
                        for item in definitions.EnumerateObject() {
                            References.AddContractRoot(item.Value)
                        }
                    }
                }
            }
        }
        rules.CheckFeatures()
    }

    private func Read(dir string, file string) {
        try {
            let text = UTF8Encoding(false, true).GetString(File.ReadAllBytes(Path.Combine(dir, file)))
            using let doc = JsonDocument.Parse(text, JsonDocumentOptions{AllowDuplicateProperties: false})
            // JsonDocument decodes escaped strings lazily, including malformed surrogate pairs.
            if text.Contains("\\u", StringComparison.Ordinal) {
                using let sink = Utf8JsonWriter(Stream.Null)
                doc.WriteTo(sink)
            }
            Documents.Add(file, doc.RootElement.Clone())
        } catch (e JsonException) {
            Errors.Add("SG001 $file: ${e.Message}")
        } catch (e InvalidOperationException) {
            Errors.Add("SG001 $file: ${e.Message}")
        } catch (e DecoderFallbackException) {
            Errors.Add("SG001 $file: ${e.Message}")
        } catch (e IOException) {
            Errors.Add("SG001 $file: ${e.Message}")
        } catch (e UnauthorizedAccessException) {
            Errors.Add("SG001 $file: ${e.Message}")
        }
    }
}
