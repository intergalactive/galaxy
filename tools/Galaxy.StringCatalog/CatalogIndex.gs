package Galaxy.Tools.StringCatalog

import System
import System.Collections.Generic
import System.IO
import System.Linq
import System.Text
import System.Text.Encodings.Web
import System.Text.Json

public class CatalogPart {
    public let Text string
    public let Separator string
    public let TargetWordCount int32
    public let Tokens List[string] = List[string]()

    public init(text string, separator string, targetWordCount int32 = 0) {
        Text = text
        Separator = separator
        TargetWordCount = targetWordCount
    }
}

public class CatalogRow {
    public let Id string
    public var AliasOf string = ""
    public var AliasLine int32 = 0
    public var Layout string = ""
    public let Parts List[CatalogPart] = List[CatalogPart]()
    public let Slots SortedDictionary[string, string] = SortedDictionary[string, string](StringComparer.Ordinal)
    public let Literals SortedSet[string] = SortedSet[string](StringComparer.Ordinal)

    public init(id string) {
        Id = id
    }

    public func Patterns() []string {
        if Layout == "pairs" {
            let pairs = List[string]()
            var i = 0
            while i < Parts.Count {
                pairs.Add(Parts[i].Text + "\n" + Parts[i + 1].Text)
                i += 2
            }
            return pairs.ToArray()
        }
        if Layout == "fixedFirst" {
            let alternatives = List[string]()
            var prefix = Parts[0].Text + "\n"
            for part in Parts.Skip(1) {
                if part.Separator == "·" && alternatives.Count != 0 {
                    // The next group supplies values for slots in the alternatives.
                    prefix = ""
                }
                alternatives.Add(prefix + part.Text)
            }
            return alternatives.ToArray()
        }
        if Layout == "" && !Parts.Any(p -> p.TargetWordCount > 0) {
            return Parts.Select(p -> p.Text).ToArray()
        }
        let messages = List[string]()
        let text = StringBuilder()
        for part in Parts {
            if part.Separator == "/" || part.Separator == "·" {
                messages.Add(text.ToString())
                let _ = text.Clear()
            }
            let separator = switch part.Separator {
                case "⏎": "\n"
                case "⏎ ⏎": "\n\n"
                case " ": " "
                default: ""
            }
            let _ = text.Append(separator).Append(part.Text)
        }
        messages.Add(text.ToString())
        return messages.ToArray()
    }
}

public class CatalogIndex {
    public let Entries SortedDictionary[string, CatalogRow] = SortedDictionary[string, CatalogRow](StringComparer.Ordinal)
    public let WithdrawnIds SortedSet[string] = SortedSet[string](StringComparer.Ordinal)

    public func Add(row CatalogRow) {
        if !Entries.TryAdd(row.Id, row) {
            throw InvalidDataException("Duplicate catalog id: ${row.Id}.")
        }
    }

    public func ToJson(includeIntent bool = true) string {
        using let buffer = MemoryStream()
        var options = JsonWriterOptions()
        options.Indented = true
        options.Encoder = JavaScriptEncoder.UnsafeRelaxedJsonEscaping
        options.NewLine = "\n"
        using let writer = Utf8JsonWriter(buffer, options)
        writer.WriteStartObject()
        writer.WriteStartArray("entries")
        for row in Entries.Values {
            writer.WriteStartObject()
            writer.WriteString("id", row.Id)
            if row.AliasOf != "" {
                writer.WriteString("aliasOf", row.AliasOf)
                if row.AliasLine != 0 {
                    writer.WriteNumber("aliasLine", row.AliasLine)
                }
            }
            if includeIntent {
                writer.WriteStartObject("slots")
                for slot in row.Slots {
                    writer.WriteString(slot.Key, slot.Value)
                }
                writer.WriteEndObject()
                if row.Literals.Count > 0 {
                    WriteStrings(writer, "literals", row.Literals)
                }
            }
            writer.WriteStartArray("parts")
            for part in row.Parts {
                writer.WriteStartObject()
                if part.Separator != "" {
                    writer.WriteString("separator", part.Separator)
                }
                if part.TargetWordCount > 0 {
                    writer.WriteNumber("targetWordCount", part.TargetWordCount)
                    WriteStrings(writer, "tokens", part.Tokens)
                } else {
                    writer.WriteString("text", part.Text)
                }
                writer.WriteEndObject()
            }
            writer.WriteEndArray()
            if row.Layout != "" {
                writer.WriteString("layout", row.Layout)
                WriteStrings(writer, "messages", row.Patterns())
            }
            writer.WriteEndObject()
        }
        writer.WriteEndArray()
        WriteStrings(writer, "withdrawnIds", WithdrawnIds)
        writer.WriteEndObject()
        writer.Flush()
        return Encoding.UTF8.GetString(buffer.ToArray()) + "\n"
    }

    private func WriteStrings(writer Utf8JsonWriter, name string, values IEnumerable[string]) {
        writer.WriteStartArray(name)
        for value in values {
            writer.WriteStringValue(value)
        }
        writer.WriteEndArray()
    }

    shared {
        public func Read(json string) CatalogIndex {
            var options = JsonDocumentOptions()
            options.AllowDuplicateProperties = false
            using let document = JsonDocument.Parse(json, options)
            let index = CatalogIndex()
            for item in document.RootElement.GetProperty("entries").EnumerateArray() {
                let row = CatalogRow(item.GetProperty("id").GetString()!!)
                if item.TryGetProperty("aliasOf", out let alias) {
                    row.AliasOf = alias.GetString()!!
                }
                if item.TryGetProperty("aliasLine", out let line) {
                    row.AliasLine = line.GetInt32()
                }
                for slot in item.GetProperty("slots").EnumerateObject() {
                    row.Slots.Add(slot.Name, slot.Value.GetString()!!)
                }
                if item.TryGetProperty("literals", out let literals) {
                    for literal in literals.EnumerateArray() {
                        if !row.Literals.Add(literal.GetString()!!) {
                            throw InvalidDataException("${row.Id}: duplicate literal angle token.")
                        }
                    }
                }
                for data in item.GetProperty("parts").EnumerateArray() {
                    let separator = if data.TryGetProperty("separator", out let sep) { sep.GetString()!! } else { "" }
                    if data.TryGetProperty("targetWordCount", out let count) {
                        let part = CatalogPart("{contract}", separator, count.GetInt32())
                        if part.TargetWordCount <= 0 {
                            throw InvalidDataException("${row.Id}: invalid word target.")
                        }
                        for token in data.GetProperty("tokens").EnumerateArray() {
                            part.Tokens.Add(token.GetString()!!)
                        }
                        row.Parts.Add(part)
                    } else {
                        row.Parts.Add(CatalogPart(data.GetProperty("text").GetString()!!, separator))
                    }
                }
                if item.TryGetProperty("layout", out let layout) {
                    row.Layout = layout.GetString()!!
                    let messages = item.GetProperty("messages").EnumerateArray().Select(m -> m.GetString()!!)
                    if !row.Patterns().SequenceEqual(messages) {
                        throw InvalidDataException("${row.Id}: joined message differs from its parts.")
                    }
                }
                index.Add(row)
            }
            for id in document.RootElement.GetProperty("withdrawnIds").EnumerateArray() {
                if !index.WithdrawnIds.Add(id.GetString()!!) {
                    throw InvalidDataException("Duplicate withdrawn id.")
                }
            }
            return index
        }
    }
}
