package Galaxy.Runtime.Core.Providers

import System
import System.Collections.Generic
import System.Collections.Immutable
import System.Globalization
import System.IO
import System.Linq

internal shared class ModelCatalogReader {
    internal func Read(reader TextReader) ModelCatalog {
        let efforts = ImmutableDictionary.CreateBuilder[string, CatalogEffortSet](StringComparer.Ordinal)
        let endpoints = ImmutableDictionary.CreateBuilder[string, ImmutableArray[string]](StringComparer.Ordinal)
        let lists = ImmutableDictionary.CreateBuilder[CatalogList, ImmutableArray[string]]()
        let aliases = ImmutableDictionary.CreateBuilder[string, string](StringComparer.Ordinal)
        let lifecycle = Dictionary[string, CatalogLifecycle](StringComparer.Ordinal)
        let vendors = ImmutableArray.CreateBuilder[CatalogVendorRule]()
        let rows = Dictionary[string, []string](StringComparer.Ordinal)
        let aliasesByRow = Dictionary[string, ImmutableArray[string].Builder](StringComparer.Ordinal)
        let vendorPrefixes = HashSet[string](StringComparer.Ordinal)
        let vendorNames = HashSet[CatalogVendor]()

        while let line = reader.ReadLine() {
            if line.Length == 0 || line.StartsWith('#') { continue }
            let cells = line.Split('|')
            switch cells[0] {
                case "effort" when cells.Length == 3 {
                    AddUnique(efforts, cells[1], ReadEffortSet(cells[1], cells[2]))
                }
                case "endpoint" when cells.Length == 3 {
                    let values = Split(cells[2])
                    if values.IsEmpty || values.Distinct().Count() != values.Length {
                        throw InvalidDataException("Invalid endpoint set: $line")
                    }
                    for value in values {
                        if value is not (ProviderEndpoint.Messages or ProviderEndpoint.ChatCompletions or ProviderEndpoint.Responses) {
                            throw InvalidDataException("Unknown catalog endpoint: $value")
                        }
                    }
                    AddUnique(endpoints, cells[1], values)
                }
                case "row" when cells.Length == 11 {
                    AddUnique(rows, cells[2], cells)
                }
                case "alias" when cells.Length == 3 {
                    AddUnique(aliases, cells[1], cells[2])
                    if !aliasesByRow.TryGetValue(cells[2], out var members) {
                        members = ImmutableArray.CreateBuilder[string]()
                        aliasesByRow.Add(cells[2], members)
                    }
                    members.Add(cells[1])
                }
                case "lifecycle" when cells.Length == 6 {
                    AddUnique(lifecycle, cells[1], ReadLifecycle(cells))
                }
                case "list" when cells.Length == 3 {
                    if !Enum.TryParse[CatalogList](cells[1], out let name) || name.ToString() != cells[1] || !Enum.IsDefined(name) {
                        throw InvalidDataException("Unknown model list: ${cells[1]}")
                    }
                    AddUnique(lists, name, Split(cells[2]))
                }
                case "vendor" when cells.Length == 4 {
                    let vendor = ReadVendor(cells[2])
                    if cells[1].Length == 0 || vendor == CatalogVendor.Unknown ||
                        !vendorPrefixes.Add(cells[1]) || !vendorNames.Add(vendor) {
                        throw InvalidDataException("Invalid vendor rule: $line")
                    }
                    let ceiling = ParseEfforts(efforts, cells[3])
                    if ceiling.Kind is CatalogEffortKind.Fixed or CatalogEffortKind.Vendor {
                        throw InvalidDataException("Invalid vendor ceiling: $line")
                    }
                    vendors.Add(CatalogVendorRule(cells[1], vendor, ceiling))
                }
                default { throw InvalidDataException("Invalid model catalog record: $line") }
            }
        }

        for alias, target in aliases {
            RequireRow(rows, target)
            if alias.Length == 0 || rows.ContainsKey(alias) { throw InvalidDataException("Invalid model alias: $alias") }
        }
        for id, item in lifecycle {
            RequireRow(rows, id)
            if let target = item.RedirectTo { RequireRow(rows, target) }
        }
        for name in Enum.GetValues[CatalogList]() {
            if !lists.TryGetValue(name, out let members) || members.Distinct().Count() != members.Length {
                throw InvalidDataException("Missing or invalid model list: $name")
            }
            for id in members { RequireRow(rows, id) }
        }

        let result = ImmutableDictionary.CreateBuilder[string, CatalogRow](StringComparer.Ordinal)
        for id, cells in rows {
            let status = lifecycle.GetValueOrDefault(id)
            let rowAliases = if aliasesByRow.TryGetValue(id, out let members) { members.ToImmutable() }
                             else { ImmutableArray[string].Empty }
            result.Add(id, ReadRow(cells, efforts, endpoints, status, rowAliases))
        }
        return ModelCatalog(result.ToImmutable(), efforts.ToImmutable(), endpoints.ToImmutable(), lists.ToImmutable(),
                            vendors.ToImmutable(), aliases.ToImmutable())
    }

    internal func ParseEfforts(sets IReadOnlyDictionary[string, CatalogEffortSet], cell string) CatalogEffortSet {
        if cell == "(from vendor)" {
            return CatalogEffortSet(cell, CatalogEffortKind.Vendor, ImmutableArray[CatalogEffort].Empty)
        }
        if sets.TryGetValue(cell, out let value) { return value }
        throw InvalidDataException("Unknown effort set: $cell")
    }

    private func ReadEffortSet(code string, cell string) CatalogEffortSet {
        let kind = switch code {
            case "(none)": CatalogEffortKind.None
            case "(fixed)": CatalogEffortKind.Fixed
            default: CatalogEffortKind.Levels
        }
        let values = ImmutableArray.CreateBuilder[CatalogEffort]()
        var previous = -1
        for value in Split(cell) {
            let effort = ReadEffort(value)
            if int32(effort) <= previous { throw InvalidDataException("Out-of-order effort set: $code") }
            values.Add(effort)
            previous = int32(effort)
        }
        if (kind == CatalogEffortKind.Levels) != (values.Count != 0) || code == "(from vendor)" {
            throw InvalidDataException("Invalid effort set: $code")
        }
        return CatalogEffortSet(code, kind, values.ToImmutable())
    }

    private func ReadRow(cells []string, efforts IReadOnlyDictionary[string, CatalogEffortSet],
                         endpoints IReadOnlyDictionary[string, ImmutableArray[string]], lifecycle CatalogLifecycle?,
                         aliases ImmutableArray[string]) CatalogRow {
        let id = cells[2]
        if id.Length == 0 { throw InvalidDataException("Empty model id.") }
        let line = ReadVendor(cells[1])
        let limits = ModelCatalogRules.Limits(id, line, ReadLimit(cells[3]), ReadLimit(cells[4]), ReadLimit(cells[5]))
        let preference bool? = switch cells[6] {
            case "yes": true
            case "no": false
            case "-": nil
            default: throw InvalidDataException("Invalid Responses preference for $id.")
        }
        let routes = if cells[7] == "-" { ImmutableArray[string].Empty }
                     else if endpoints.TryGetValue(cells[7], out let routesForRow) { routesForRow }
                     else { throw InvalidDataException("Unknown endpoint set for $id.") }
        let set = ParseEfforts(efforts, cells[8])
        return CatalogRow(id, line, limits, preference, routes, set, ReadDefault(cells[9], set), ReadDefault(cells[10], set),
                          ModelCatalogRules.Tier(id, line, lifecycle), lifecycle, aliases)
    }

    private func ReadLifecycle(cells []string) CatalogLifecycle {
        let status = switch cells[2] {
            case "retired": CatalogLifecycleStatus.Retired
            case "deprecated": CatalogLifecycleStatus.Deprecated
            case "limited-availability": CatalogLifecycleStatus.LimitedAvailability
            default: throw InvalidDataException("Unknown lifecycle status: ${cells[2]}")
        }
        let start = ReadDate(cells[3])
        let end = ReadDate(cells[4])
        if let latest = end {
            if start == nil || start > latest { throw InvalidDataException("Invalid lifecycle date range: ${cells[1]}") }
        }
        return CatalogLifecycle(status, start, end, if cells[5] == "-" { nil } else { cells[5] })
    }

    private func ReadDate(value string) DateOnly? ->
        if value == "-" { nil }
        else { DateOnly.ParseExact(value, "yyyy-MM-dd", CultureInfo.InvariantCulture) }

    private func ReadLimit(value string) int32? {
        if value == "-" { return nil }
        if int32.TryParse(value, NumberStyles.None, CultureInfo.InvariantCulture, out let limit) && limit > 0 { return limit }
        throw InvalidDataException("Invalid catalog token limit: $value")
    }

    private func ReadDefault(value string, set CatalogEffortSet) CatalogEffort? {
        if value == "-" { return nil }
        let level = ReadEffort(value)
        if !set.Levels.Contains(level) { throw InvalidDataException("Invalid default effort '$value' for ${set.Code}.") }
        return level
    }

    private func ReadEffort(value string) CatalogEffort {
        return switch value {
            case "none": CatalogEffort.None
            case "minimal": CatalogEffort.Minimal
            case "low": CatalogEffort.Low
            case "medium": CatalogEffort.Medium
            case "high": CatalogEffort.High
            case "xhigh": CatalogEffort.XHigh
            case "max": CatalogEffort.Max
            default: throw InvalidDataException("Unknown effort: $value")
        }
    }

    private func ReadVendor(name string) CatalogVendor {
        if Enum.TryParse[CatalogVendor](name, out let value) && value.ToString() == name && Enum.IsDefined(value) { return value }
        throw InvalidDataException("Unknown model vendor: $name")
    }

    private func Split(cell string) ImmutableArray[string] ->
        if cell.Length == 0 { ImmutableArray[string].Empty } else { ImmutableArray.CreateRange(cell.Split(',')) }

    private func AddUnique[K, V](table IDictionary[K, V], key K, value V) {
        if table.ContainsKey(key) { throw InvalidDataException("Duplicate model catalog key: $key") }
        table.Add(key, value)
    }

    private func RequireRow(rows Dictionary[string, []string], id string) {
        if !rows.ContainsKey(id) { throw InvalidDataException("Model catalog reference has no row: $id") }
    }
}
