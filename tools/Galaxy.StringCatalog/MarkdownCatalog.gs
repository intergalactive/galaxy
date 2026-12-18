package Galaxy.Tools.StringCatalog

import System
import System.Collections.Generic
import System.Globalization
import System.IO
import System.Text.RegularExpressions

public shared class MarkdownCatalog {
    private const idPattern string = "S(?:[0-9]{2}|X)-[0-9]{3}"
    private let rowStart Regex = Regex("^\\|\\s*(" + idPattern + ")\\s*\\|")
    private let alias Regex = Regex("^Alias of (?:line (-?[0-9]+) of )?(" + idPattern + ")\\b")
    private let withdrawn Regex = Regex("(" + idPattern + "(?:(?:,?\\s+and\\s+|,\\s*)" + idPattern +
        ")*)\\s+(?:is|are|was|were) withdrawn\\b")
    private let token Regex = Regex("``(.*?)``|`((?:\\\\`|[^`])*)`|" +
        "(?i:\\bcontract\\b)(?=[^`]*?(?:~|about\\s+)[0-9]+ words?)")
    private let wordCount Regex = Regex("(?:~|about\\s+)([0-9]+) words?")
    private let delimiter Regex = Regex("⏎(?:\\s*⏎)?|·|(?<!\\w)/(?!\\w)")
    private let alternative Regex = Regex("(:|use message|defaults to|followed by|rules as|joined| /)\\s*$")

    public func Parse(source string) CatalogIndex {
        let index = CatalogIndex()
        using let reader = StringReader(source)
        for {
            let line = reader.ReadLine()
            if line == nil {
                break
            }
            let text = line.Trim()
            if !text.StartsWith('|') {
                for note in withdrawn.Matches(text.Replace("`", "").Replace("*", "")) {
                    for id in Regex.Matches(note.Groups[1].Value, idPattern) {
                        let _ = index.WithdrawnIds.Add(id.Value)
                    }
                }
                continue
            }
            let start = rowStart.Match(text)
            if !start.Success {
                continue
            }
            let id = start.Groups[1].Value
            let cells = Regex.Split(text, "(?<!\\\\)\\|")
            if cells.Length < 5 {
                throw InvalidDataException("$id: missing exact text cell.")
            }
            index.Add(ParseRow(id, cells[2], cells[3].Trim()))
        }
        if index.Entries.Count == 0 {
            throw InvalidDataException("No string rows in source.")
        }
        return index
    }

    private func ParseRow(id string, description string, exact string) CatalogRow {
        let row = CatalogRow(id)
        let target = alias.Match(exact)
        if target.Success {
            row.AliasOf = target.Groups[2].Value
            if target.Groups[1].Success {
                if !int32.TryParse(target.Groups[1].Value, NumberStyles.AllowLeadingSign, CultureInfo.InvariantCulture, out let line) ||
                   line < 1 {
                    throw InvalidDataException("$id: alias line must be a positive integer.")
                }
                row.AliasLine = line
            }
        }
        if description.Contains("one message", StringComparison.OrdinalIgnoreCase) {
            row.Layout = "oneMessage"
            if description.Contains("two lines are one message", StringComparison.OrdinalIgnoreCase) {
                row.Layout = "pairs"
            } else if description.Contains("Line 1 is fixed", StringComparison.OrdinalIgnoreCase) {
                row.Layout = "fixedFirst"
            }
        }
        var previous = 0
        var pendingSeparator = ""
        var parentheses = 0
        var contract CatalogPart? = nil
        for span in token.Matches(exact) {
            let gap = exact.Substring(previous, span.Index - previous)
            previous = span.Index + span.Length
            if gap.Contains('`') {
                throw InvalidDataException("$id: malformed backtick span.")
            }
            if gap.Contains("The classifier also matches", StringComparison.Ordinal) &&
               exact.EndsWith("not a phrase", StringComparison.Ordinal) {
                previous = exact.Length
                break
            }
            for c in gap {
                if c == '(' { parentheses += 1 }
                if c == ')' { parentheses -= 1 }
            }
            var separator = delimiter.Match(gap).Value
            if separator == "" {
                separator = pendingSeparator
            }
            pendingSeparator = ""
            if separator.Length > 1 {
                separator = "⏎ ⏎"
            }
            if !span.Groups[1].Success && !span.Groups[2].Success {
                let count = wordCount.Match(exact, previous)
                let words = int32.Parse(count.Groups[1].Value, CultureInfo.InvariantCulture)
                if gap.Contains("one space", StringComparison.OrdinalIgnoreCase) {
                    separator = " "
                }
                contract = CatalogPart("{contract}", separator, words)
                row.Parts.Add(contract)
                continue
            }
            var literal = span.Groups[2].Value
            if span.Groups[1].Success {
                literal = span.Groups[1].Value
                if literal.Length >= 2 && literal.StartsWith(' ') && literal.EndsWith(' ') {
                    literal = literal.Substring(1, literal.Length - 2)
                }
            }
            literal = literal.Replace("\\`", "`").Replace("\\|", "|").Replace("⏎ ⏎", "\n\n").Replace("⏎", "\n")
            if contract == nil {
                // A by-value table labels descriptions with enum keys; a parenthesis may
                // explain a field or method, or explicitly introduce another emitted text.
                if description.Contains("by value", StringComparison.OrdinalIgnoreCase) &&
                   exact.Substring(previous).StartsWith(": `", StringComparison.Ordinal) {
                    pendingSeparator = separator
                    continue
                }
                if (parentheses > 0 && !alternative.IsMatch(gap)) ||
                   (literal.StartsWith('<') && literal.EndsWith('>') &&
                    (gap.EndsWith("where ", StringComparison.Ordinal) ||
                     exact.Substring(previous).StartsWith(" is ", StringComparison.Ordinal))) {
                    pendingSeparator = if separator == "/" { "" } else { separator }
                    continue
                }
            }
            // Inline examples in a contract describe its wording, not additional message lines.
            if contract != nil && separator == "" && !gap.Contains('+') {
                contract.Tokens.Add(literal)
            } else {
                contract = nil
                row.Parts.Add(CatalogPart(literal, separator))
            }
        }
        if exact.Substring(previous).Contains('`') || (row.Parts.Count == 0 && row.AliasOf == "") {
            throw InvalidDataException("$id: malformed or empty exact text cell.")
        }
        return row
    }
}
