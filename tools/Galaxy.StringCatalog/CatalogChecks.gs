package Galaxy.Tools.StringCatalog

import Galaxy.Architecture.Metadata
import Galaxy.Base.Strings
import System
import System.Collections.Generic
import System.IO
import System.Linq
import System.Text.Json
import System.Text.RegularExpressions

public shared class CatalogChecks {
    public func CheckResources(index CatalogIndex, resources IEnumerable[StringEntry], pending IEnumerable[string]) {
        let remaining = HashSet[string](index.Entries.Keys, StringComparer.Ordinal)
        let active = Dictionary[string, StringEntry](StringComparer.Ordinal)
        for id in index.WithdrawnIds {
            if remaining.Contains(id) {
                throw InvalidDataException("Withdrawn id in index: $id.")
            }
        }
        for row in index.Entries.Values {
            if row.AliasOf != "" {
                CheckAlias(index, row)
            }
        }
        for entry in resources {
            Claim(index, remaining, entry.Id)
            active.Add(entry.Id, entry)
        }
        for id in pending {
            Claim(index, remaining, id)
        }
        if remaining.Count > 0 {
            throw InvalidDataException("Missing id: ${remaining.First()}.")
        }
        for entry in active.Values {
            let row = index.Entries[entry.Id]
            if row.AliasOf != entry.AliasOf || row.AliasLine != entry.AliasLine {
                throw InvalidDataException("${row.Id}: alias target must be '${row.AliasOf}'.")
            }
            if row.AliasOf != "" {
                if !active.TryGetValue(row.AliasOf, out let target) {
                    throw InvalidDataException("${row.Id}: alias must reference an active resource.")
                }
                if row.AliasLine > 0 && (target.Patterns.Count != 1 || target.Contract.Contains('\n')) {
                    throw InvalidDataException("${row.Id}: a line alias requires one message with stable line boundaries.")
                }
                continue
            }
            if !row.Patterns().SequenceEqual(entry.Patterns) {
                throw InvalidDataException("${row.Id}: literal differs from index.")
            }
            let target = row.Parts.Sum(p -> p.TargetWordCount)
            let words = Regex.Count(entry.Contract, "\\S+")
            if words * 4 < target * 3 || words * 4 > target * 5 || (target == 0 && entry.Contract != "") {
                throw InvalidDataException("${row.Id}: $words words; expected $target ±25%.")
            }
        }
    }

    private func Claim(index CatalogIndex, remaining HashSet[string], id string) {
        if index.WithdrawnIds.Contains(id) {
            throw InvalidDataException("Withdrawn id: $id.")
        }
        if !index.Entries.ContainsKey(id) {
            throw InvalidDataException("Unknown id: $id.")
        }
        if !remaining.Remove(id) {
            throw InvalidDataException("Duplicate id: $id.")
        }
    }

    private func CheckAlias(index CatalogIndex, row CatalogRow) {
        if !index.Entries.TryGetValue(row.AliasOf, out let target) || target.AliasOf != "" {
            throw InvalidDataException("${row.Id}: not a canonical target: ${row.AliasOf}.")
        }
        var expected = target.Patterns()
        var expectedWords = target.Parts.Sum(p -> p.TargetWordCount)
        if row.AliasLine != 0 {
            if expected.Length != 1 {
                throw InvalidDataException("${row.Id}: line alias requires a single message.")
            }
            let lines = expected[0].Split('\n')
            if row.AliasLine < 1 || row.AliasLine > lines.Length {
                throw InvalidDataException("${row.Id}: invalid alias line.")
            }
            expected = []string{lines[row.AliasLine - 1]}
            if !expected[0].Contains("{contract}", StringComparison.Ordinal) {
                expectedWords = 0
            }
        }
        if row.Parts.Count > 0 && (!expected.SequenceEqual(row.Patterns()) ||
           row.Parts.Sum(p -> p.TargetWordCount) != expectedWords) {
            throw InvalidDataException("${row.Id}: alias differs from ${row.AliasOf}.")
        }
    }

    public func CheckMap(json string, resources IEnumerable[StringEntry], assemblies IReadOnlyDictionary[string, string]) {
        let missing = HashSet[string](resources.Select(entry -> entry.Id), StringComparer.Ordinal)
        var options = JsonDocumentOptions()
        options.AllowDuplicateProperties = false
        using let document = JsonDocument.Parse(json, options)
        let groups = document.RootElement.EnumerateObject().GroupBy(p -> p.Value.GetProperty("testAssembly").GetString()!!)
        for group in groups {
            let name = group.Key
            if !assemblies.TryGetValue(name, out let path) {
                throw InvalidDataException("Missing test assembly '$name'.")
            }
            using let assembly = ManagedAssembly(path)
            if assembly.Name != name {
                throw InvalidDataException("Expected $name, found ${assembly.Name}.")
            }
            for mapping in group {
                let id = mapping.Name
                if !missing.Remove(id) {
                    throw InvalidDataException("No active resource for mapping: $id.")
                }
                let item = mapping.Value
                let slice = item.GetProperty("sliceId").GetString()!!
                let typeName = item.GetProperty("testType").GetString()!!
                let method = item.GetProperty("testMethod").GetString()!!
                if string.IsNullOrWhiteSpace(slice) {
                    throw InvalidDataException("$id: missing slice.")
                }
                TestReferences.RequireKey(assembly, typeName, method, id)
            }
        }
        if missing.Count > 0 {
            throw InvalidDataException("Unmapped active id: ${missing.First()}.")
        }
    }
}

public class LiteralLint {
    private let literals Dictionary[string, string] = Dictionary[string, string](StringComparer.Ordinal)
    private let allowed Dictionary[string, HashSet[string]] = Dictionary[string, HashSet[string]](StringComparer.Ordinal)

    public init(index CatalogIndex, resources IEnumerable[StringEntry], allowlist IEnumerable[string]) {
        for row in index.Entries.Values {
            for part in row.Parts {
                if part.TargetWordCount == 0 {
                    let _ = literals.TryAdd(part.Text, row.Id)
                }
            }
            if row.Layout != "" && !row.Parts.Any(p -> p.TargetWordCount > 0) {
                for pattern in row.Patterns() {
                    let _ = literals.TryAdd(pattern, row.Id)
                }
            }
        }
        for entry in resources {
            if entry.AliasOf == "" {
                for text in entry.Texts {
                    let _ = literals.TryAdd(text, entry.Id)
                }
                if entry.Contract != "" {
                    let _ = literals.TryAdd(entry.Contract, entry.Id)
                }
            }
        }
        for line in allowlist {
            if line.StartsWith('#') || string.IsNullOrWhiteSpace(line) {
                continue
            }
            let pair = line.Split(' ', 2)
            if pair.Length != 2 || pair[0] == "" {
                throw InvalidDataException("Invalid literal exception: $line")
            }
            using let value = JsonDocument.Parse(pair[1])
            let literal = value.RootElement.GetString()!!
            if !allowed.ContainsKey(literal) {
                allowed.Add(literal, HashSet[string](StringComparer.Ordinal))
            }
            if !allowed[literal].Add(pair[0]) {
                throw InvalidDataException("Duplicate literal exception: $line")
            }
        }
    }

    public func Check(assembly ManagedAssembly) {
        if assembly.Name == "Galaxy.Base" {
            return
        }
        for text in assembly.UserStrings() {
            if allowed.TryGetValue(text, out let owners) && (owners.Contains("*") || owners.Contains(assembly.Name)) {
                continue
            }
            if literals.TryGetValue(text, out let id) {
                throw InvalidDataException("${assembly.Name}: catalog literal $id in #US: '$text'.")
            }
        }
    }
}
