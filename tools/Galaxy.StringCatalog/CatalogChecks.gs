package Galaxy.Tools.StringCatalog

import Galaxy.Architecture.Metadata
import Galaxy.Base.Strings
import System
import System.Collections.Generic
import System.IO
import System.Linq
import System.Text.Json
import System.Text.RegularExpressions
import System.Xml

public shared class CatalogChecks {
    private const xmlNameToken string = "[^\\s<>/'\"=]+"
    private const xmlAttribute string = "\\s+" + xmlNameToken + "\\s*=\\s*(?:\"[^\"]*\"|'[^']*')"
    private let xmlTags Regex = Regex("<(?<closing>/)?(?<name>" + xmlNameToken + ")" +
        "(?<suffix>(?:" + xmlAttribute + ")*\\s*/?)>",
        RegexOptions.CultureInvariant | RegexOptions.NonBacktracking)
    private let angleTokens Regex = Regex("<([^<>\\r\\n]+)>", RegexOptions.CultureInvariant | RegexOptions.NonBacktracking)

    public func CheckIndex(json string, markdown string? = nil) CatalogIndex {
        let index = CatalogIndex.Read(json)
        if index.ToJson() != json {
            throw InvalidDataException("strings.index.json is not in canonical generated form.")
        }
        if markdown != nil && MarkdownCatalog.Parse(markdown).ToJson(false) != index.ToJson(false) {
            throw InvalidDataException("strings.index.json differs from the supplied source; regenerate the index.")
        }
        for row in index.Entries.Values {
            if row.AliasOf == "" {
                for slot in row.Slots {
                    try {
                        let _ = StringSlot(slot.Value, "")
                    } catch (e ArgumentException) {
                        throw InvalidDataException("${row.Id}: invalid public slot name '${slot.Value}'.", e)
                    }
                }
                let seen = HashSet[string](StringComparer.Ordinal)
                for pattern in row.Patterns() {
                    CheckAngleText(row, pattern, seen)
                }
                for part in row.Parts {
                    for example in part.Tokens {
                        CheckAngleText(row, example, seen)
                    }
                }
                CheckUsedIntent(row.Id, row.Slots.Keys.Concat(row.Literals), seen)
            } else if row.Slots.Count != 0 || row.Literals.Count != 0 {
                throw InvalidDataException("${row.Id}: aliases inherit angle intent from their canonical entry.")
            }
        }
        return index
    }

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
            CheckBindings(row, entry)
        }
    }

    private func CheckBindings(row CatalogRow, entry StringEntry) {
        if entry.Bindings.Count != row.Slots.Count ||
           entry.Bindings.Any(b -> !row.Slots.TryGetValue(b.Spelling, out let name) || b.Name != name) {
            throw InvalidDataException("${entry.Id}: runtime bindings differ from index slots.")
        }
        let seen = HashSet[string](StringComparer.Ordinal)
        for text in entry.Texts {
            CheckAngleText(row, text, seen)
        }
        // Literal examples can describe surroundings that the resource does not emit.
        CheckUsedIntent(row.Id, row.Slots.Keys, seen)
    }

    private func CheckUsedIntent(id string, spellings IEnumerable[string], seen HashSet[string]) {
        for spelling in spellings {
            if !seen.Contains(spelling) {
                throw InvalidDataException("$id: declared angle token <$spelling> occurs in no variant.")
            }
        }
    }

    private func CheckAngleText(row CatalogRow, text string, seen HashSet[string]) {
        let literalTags = List[Match]()
        for tag in xmlTags.Matches(text) {
            let closing = tag.Groups["closing"].Success
            let suffix = tag.Groups["suffix"].Value.Trim()
            if (closing && suffix != "") || (!closing && suffix == "") {
                continue
            }
            let name = tag.Groups["name"].Value
            try {
                let _ = XmlConvert.VerifyName(name)
            } catch (XmlException) {
                continue
            }
            if row.Slots.ContainsKey(name) {
                throw InvalidDataException("${row.Id}: declared slot <$name> also appears as literal XML.")
            }
            literalTags.Add(tag)
        }
        var i = 0
        for token in angleTokens.Matches(text) {
            let spelling = token.Groups[1].Value
            while i < literalTags.Count && literalTags[i].Index + literalTags[i].Length <= token.Index {
                i += 1
            }
            let overlaps = i < literalTags.Count && literalTags[i].Index < token.Index + token.Length
            if row.Slots.ContainsKey(spelling) {
                if overlaps || row.Literals.Contains(spelling) {
                    throw InvalidDataException("${row.Id}: declared slot <$spelling> overlaps literal XML or literal angle text.")
                }
                let _ = seen.Add(spelling)
            } else if !overlaps {
                if !row.Literals.Contains(spelling) {
                    throw InvalidDataException("${row.Id}: unclassified angle token <$spelling>.")
                }
                let _ = seen.Add(spelling)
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
        CheckMap(json, resources.Select(entry -> entry.Id), assemblies)
    }

    public func CheckMap(json string, keys IEnumerable[string], assemblies IReadOnlyDictionary[string, string]) {
        let missing = HashSet[string](keys, StringComparer.Ordinal)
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
                if !Regex.IsMatch(slice, "\\AP[0-9]{2}\\.[0-9]{2,3}\\z") {
                    throw InvalidDataException("$id: expected an emitting slice ID.")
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
        if assembly.Name == "Galaxy.Base.Strings" {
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
