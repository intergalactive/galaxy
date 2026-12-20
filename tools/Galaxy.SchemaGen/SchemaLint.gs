package Galaxy.Tools.SchemaGen

import System
import System.Collections.Generic
import System.IO
import System.Text
import System.Text.Json

public shared class SchemaLint {
    public func Check(schemaDir string) []string -> Load(schemaDir).Errors.ToArray()

    internal func Load(schemaDir string) SchemaInputs {
        let inputs = LoadForGeneration(schemaDir)
        if inputs.Errors.Count == 0 && inputs.Documents.TryGetValue("session-events.schema.json", out let events) {
            let names = HashSet[string](StringComparer.Ordinal)
            let session = WireEmitter("SessionEventsJsonContext", names, inputs.References)
            let rpc = if inputs.References.HasEventDependencies { WireEmitter("RpcJsonContext", names, inputs.References) } else { nil }
            try {
                if let peer = rpc {
                    peer.Definitions(inputs.Documents["api.schema.json"])
                    peer.Definitions(inputs.Documents["lifecycle-diagnostics.schema.json"])
                    session.ImportAssignmentTypes(peer)
                }
                session.Events(events, inputs.Events)
                let _ = session.Finish(rpc)
            } catch (_ InvalidDataException) {
                // Other projection diagnostics remain the responsibility of contract generation.
                return inputs
            }
            try {
                EventBuilderEmitter(session, rpc).ValidateTraversal()
            } catch (e InvalidDataException) {
                inputs.Errors.Add("SG024: ${e.Message}")
            }
        }
        return inputs
    }

    // Contract generation checks assignment traversal on its actual emitted types.
    internal func LoadForGeneration(schemaDir string) SchemaInputs {
        let inputs = SchemaInputs(schemaDir)
        if inputs.Errors.Count == 0 {
            GenerationProfile.Check(inputs)
        }
        inputs.CheckEvents()
        return inputs
    }
}

internal class SchemaInputs {
    internal let Errors List[string] = List[string]()
    internal let Documents Dictionary[string, JsonElement] = Dictionary[string, JsonElement](StringComparer.Ordinal)
    internal let References ApiReferences = ApiReferences(contractProfile: true)
    internal let Events EventCatalog = EventCatalog()
    internal var Version int32 = 0

    internal init(schemaDir string) {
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

        let rules = SchemaRules(Errors, References, true)
        var apiRules ApiRules? = nil
        let definitionOwners = Dictionary[string, (string, string)](StringComparer.Ordinal)
        for name in []string{"api.schema.json", "session-events.schema.json", "lifecycle-diagnostics.schema.json", "remote.schema.json"} {
            if name == "remote.schema.json" && !File.Exists(Path.Combine(schemaDir, name)) {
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
            if SchemaBundle.IsBundleSchema(name) {
                for key in []string{"definitions", "$$defs"} {
                    let definitions = Field(schema, key)
                    if definitions.ValueKind != JsonValueKind.Object { continue }
                    for item in definitions.EnumerateObject() {
                        let location = "$path/$key/${SchemaRules.Escape(item.Name)}"
                        if definitionOwners.TryGetValue(item.Name, out let owner) {
                            let (ownerName, ownerLocation) = owner
                            if ownerName != name {
                                Errors.Add("SG026 $location: definition '${item.Name}' is also declared at $ownerLocation.")
                            }
                        } else {
                            definitionOwners.Add(item.Name, (name, location))
                        }
                    }
                }
            }
            if name == "api.schema.json" {
                let checker = ApiRules(schema, Errors, rules, path)
                checker.Register()
                apiRules = checker
            } else {
                let isEvents = name == "session-events.schema.json"
                let position = ApiPosition(path, path)
                rules.Check(schema, path, position)
                if name == "remote.schema.json" {
                    for group in CompatSchemaIndex.ApiGroupNames(schema, true) {
                        CompatSchemaIndex.VisitApiGroup(Field(schema, group), "$path/${SchemaRules.Escape(group)}",
                            (contract, here) -> {
                                rules.Check(contract, here, position)
                                References.AddContractRoot(here)
                            })
                    }
                } else if isEvents {
                    if Field(schema, "events").ValueKind == JsonValueKind.Object {
                        for entry in Field(schema, "events").EnumerateObject() {
                            rules.Check(entry.Value, "$path/events/${SchemaRules.Escape(entry.Name)}", position)
                        }
                    }
                }
            }
        }
        References.CheckContractTargets(Errors)
        apiRules?.CheckReferences()
        rules.CheckFeatures()
    }

    internal func CheckEvents() {
        if Errors.Count == 0 && Documents.TryGetValue("session-events.schema.json", out let events) {
            try {
                Events.Check(events, "session-events.schema.json#", Errors, References)
            } catch (e InvalidDataException) {
                Errors.Add("SG033 session-events.schema.json#: ${e.Message}")
            }
        }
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
