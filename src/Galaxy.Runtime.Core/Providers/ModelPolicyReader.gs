package Galaxy.Runtime.Core.Providers

import System
import System.Collections.Generic
import System.Collections.Immutable
import System.Globalization
import System.IO
import System.Text.Json

internal shared class ModelPolicyReader {
    internal func Read(reader TextReader, catalog ModelCatalog) ModelPolicyCatalog {
        let definitions = Index[[]string]()
        let profiles = Index[ModelPolicy]()
        let rows = Index[ModelPolicyRow]()
        let copies = Index[[]string]()
        let ranks = Index[int32]()
        let overlays = Index[ModelPolicyOverlay]()
        let caps = ImmutableArray.CreateBuilder[ModelOutputCap]()
        var toolDefaults ModelToolVariant? = nil
        var legacyCap = 0
        var defaultModel string? = nil
        var defaultCap = 0
        var requestDefaults = ImmutableHashSet.Create[string](StringComparer.Ordinal)

        while let line = reader.ReadLine() {
            if line.Length == 0 || line.StartsWith('#') { continue }
            let cells = line.Split('|')
            switch cells[0] {
                case "profile" when cells.Length == 9 { AddAll(definitions, cells[1], cells) }
                case "row" when cells.Length == 11 {
                    AddAll(rows, cells[1], ModelPolicyRow(cells[2], Optional(cells[3]), Optional(cells[4]),
                        Slot(cells[5]), Optional(cells[6]), Optional(cells[7]), Optional(cells[8]), Updates(cells[9], cells[10]), nil))
                }
                case "copy" when cells.Length == 6 { AddAll(copies, cells[1], cells) }
                case "rank" when cells.Length == 3 { AddAll(ranks, cells[2], Nonnegative(cells[1])) }
                case "overlay" when cells.Length == 5 {
                    let headers = switch cells[4] {
                        case "yes": true
                        case "-": false
                        default: throw InvalidDataException("Invalid reasoning header setting: $line")
                    }
                    AddAll(overlays, cells[1], ModelPolicyOverlay(Bag(cells[2]), Bag(cells[3]), headers))
                }
                case "cap" when cells.Length == 4 && (cells[1] is "date" or "tail") {
                    for id in cells[2].Split(',') {
                        caps.Add(ModelOutputCap(id, cells[1] == "tail", Positive(cells[3])))
                    }
                }
                case "legacy-cap" when cells.Length == 2 && legacyCap == 0 { legacyCap = Positive(cells[1]) }
                case "anthropic-default" when cells.Length == 3 && defaultModel == nil {
                    defaultModel = cells[1]
                    defaultCap = Positive(cells[2])
                }
                case "request-default" when cells.Length == 2 && requestDefaults.IsEmpty {
                    requestDefaults = requestDefaults.Union(cells[1].Split(','))
                }
                case "tool-defaults" when cells.Length == 3 && toolDefaults == nil {
                    toolDefaults = ModelToolVariant(cells[1], cells[2])
                }
                default { throw InvalidDataException("Invalid model policy record: $line") }
            }
        }

        for id in definitions.Keys {
            let _ = Resolve(id, definitions, profiles, HashSet[string](StringComparer.Ordinal), catalog)
        }
        for id, cells in copies {
            if !rows.TryGetValue(cells[2], out let source) || copies.ContainsKey(cells[2]) {
                throw InvalidDataException("Invalid tuning source for $id.")
            }
            rows.Add(id, source with {
                Slot = Slot(cells[3]), Advisor = nil, Updates = Updates(cells[4], cells[5]), TuningSource = cells[2]
            })
        }
        if rows.Count != catalog.Rows.Count || !profiles.ContainsKey("default") || !profiles.ContainsKey("local") ||
            !profiles.ContainsKey("gpt56") || legacyCap == 0 || toolDefaults == nil || defaultModel == nil ||
            !rows.ContainsKey(defaultModel) || requestDefaults.IsEmpty {
            throw InvalidDataException("The built-in model policy is incomplete.")
        }
        for id, row in rows {
            if !catalog.Rows.ContainsKey(id) || !profiles.ContainsKey(row.Profile) ||
                (row.LegacyProfile != nil && !profiles.ContainsKey(row.LegacyProfile)) ||
                (row.RefusalFallbackOff != nil && !rows.ContainsKey(row.RefusalFallbackOff)) ||
                (row.RefusalFallbackOn != nil && !rows.ContainsKey(row.RefusalFallbackOn)) ||
                (row.Advisor != nil && catalog.Find(row.Advisor) == nil) {
                throw InvalidDataException("Invalid model policy row: $id")
            }
        }
        for id in overlays.Keys { RequireRow(rows, id) }
        for id in ranks.Keys { RequireRow(rows, id) }
        for id in requestDefaults { RequireRow(rows, id) }
        return ModelPolicyCatalog(catalog, profiles.ToImmutable(), rows.ToImmutable(), ranks.ToImmutable(),
                                  overlays.ToImmutable(), caps.ToImmutable(), legacyCap, defaultModel,
                                  defaultCap, requestDefaults, toolDefaults)
    }

    private func Resolve(id string, definitions ImmutableDictionary[string, []string].Builder,
                         profiles ImmutableDictionary[string, ModelPolicy].Builder, pending HashSet[string],
                         catalog ModelCatalog) ModelPolicy {
        if profiles.TryGetValue(id, out let done) { return done }
        if !definitions.TryGetValue(id, out let cells) || !pending.Add(id) {
            throw InvalidDataException("Missing or cyclic model policy profile: $id")
        }
        let parent = if let name = Optional(cells[2]) { Resolve(name, definitions, profiles, pending, catalog) } else { nil }
        let options = ModelPolicy(id, cells[3], Merge(parent?.Supports, Bag(cells[6])),
            Merge(parent?.ClientOptions, Bag(cells[7])), Merge(parent?.ToolConfigOverrides, Bag(cells[8])),
            if let effort = Optional(cells[4]) { catalog.ParseEfforts(effort) }
            else { parent?.Efforts ?? catalog.EffortSets["(none)"] },
            Optional(cells[5]) ?? parent?.ReasoningPickerType, false)
        profiles.Add(id, options)
        let _ = pending.Remove(id)
        return options
    }

    private func Index[T]() ImmutableDictionary[string, T].Builder ->
        ImmutableDictionary.CreateBuilder[string, T](StringComparer.Ordinal)

    private func AddAll[T](target ImmutableDictionary[string, T].Builder, ids string, value T) {
        for id in ids.Split(',') {
            if id.Length == 0 || target.ContainsKey(id) { throw InvalidDataException("Invalid or duplicate model policy key: $id") }
            target.Add(id, value)
        }
    }

    private func RequireRow(rows ImmutableDictionary[string, ModelPolicyRow].Builder, id string) {
        if !rows.ContainsKey(id) { throw InvalidDataException("Unknown model policy row: $id") }
    }

    private func Merge(parent ImmutableDictionary[string, JsonElement]?,
                       child ImmutableDictionary[string, JsonElement]) ImmutableDictionary[string, JsonElement] ->
        parent?.SetItems(child) ?? child

    private func Bag(json string) ImmutableDictionary[string, JsonElement] {
        let values = Index[JsonElement]()
        using let doc = JsonDocument.Parse(json)
        for property in doc.RootElement.EnumerateObject() {
            if values.ContainsKey(property.Name) { throw InvalidDataException("Duplicate model policy option: ${property.Name}") }
            values.Add(property.Name, property.Value.Clone())
        }
        return values.ToImmutable()
    }

    private func Optional(cell string) string? -> if cell == "-" { nil } else { cell }

    private func Nonnegative(text string) int32 {
        if !int32.TryParse(text, NumberStyles.None, CultureInfo.InvariantCulture, out let value) {
            throw InvalidDataException("Invalid model policy number: $text")
        }
        return value
    }

    private func Positive(text string) int32 {
        let value = Nonnegative(text)
        if value == 0 { throw InvalidDataException("Expected a positive model policy number.") }
        return value
    }

    private func Slot(cell string) ModelPolicySlot -> switch cell {
        case "no": ModelPolicySlot.No
        case "yes": ModelPolicySlot.Public
        case "internal": ModelPolicySlot.Internal
        default: throw InvalidDataException("Invalid model policy slot: $cell")
    }

    private func Updates(reasoning string, tools string) ModelUpdates -> ModelUpdates(Encoding(reasoning), Encoding(tools))

    private func Encoding(cell string) ModelUpdateEncoding -> switch cell {
        case "-": ModelUpdateEncoding.None
        case "A": ModelUpdateEncoding.Anthropic
        case "O": ModelUpdateEncoding.Responses
        default: throw InvalidDataException("Invalid model update encoding: $cell")
    }
}
