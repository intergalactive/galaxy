package Galaxy.Tools.SpikeCheck

import System
import System.Collections.Generic
import System.Linq
import System.Text.RegularExpressions

internal shared class P00ExitMetadata {
    private let headingLine Regex = Regex("^#{1,6}\\s+(.+)$")
    private let bullet Regex = Regex("^(?:[-+*]|[0-9]+[.)])\\s+")
    private let fieldLine Regex = Regex("^([*_]*[A-Za-z][A-Za-z0-9 _*-]*):\\s*(.*)$")
    private let phaseColon Regex = Regex("^[*_]*P[0-9]{2}[*_\\s]*:", RegexOptions.IgnoreCase)
    private let idShape Regex = Regex("\\AP[0-9]{2}(?:\\.[0-9]{2,3})?\\z", RegexOptions.IgnoreCase)

    public func Validate(
        lines []string,
        fenced []bool,
        source string,
        anyFail bool,
        planIds HashSet[string],
        errors List[string]
    ) {
        let acceptance = ReadField(lines, fenced, source,
            []string{"p00 acceptance", "acceptance", "acceptance status", "p00 acceptance status"}, errors)
        if acceptance != nil && !Regex.IsMatch(
            acceptance.Trim('*', '_', '`').Trim(), "\\A(?:closed|pass)\\z", RegexOptions.IgnoreCase
        ) {
            errors.Add("$source: P00 acceptance is unresolved: '$acceptance'.")
        }

        let decision = ReadField(lines, fenced, source, []string{"owner decision"}, errors)
        if anyFail && (decision == nil || SpikeCheckConstants.IsPlaceholder(decision)) {
            errors.Add("$source: fail verdict must record a non-empty Owner Decision.")
        }

        let blocked = ReadField(lines, fenced, source,
            []string{"blocked phases", "blocked phase", "blocked slices", "blocked slice"}, errors)
        if blocked == nil || SpikeCheckConstants.IsPlaceholder(blocked) {
            if anyFail || (blocked != nil && !string.Equals(blocked.Trim('`'), "none", StringComparison.OrdinalIgnoreCase)) {
                errors.Add("$source: Blocked Phases must list only later phase or slice IDs for a failed verdict.")
            }
            return
        }
        if Regex.IsMatch(blocked, "\\bP00\\b", RegexOptions.IgnoreCase) {
            errors.Add("$source: Blocked Phases includes P00: '$blocked'.")
            return
        }
        let list = string.Join("\n", blocked.Split('\n').Select(line -> bullet.Replace(line.Trim(), "")))
        for item in Regex.Split(list, "\\s*[,;]\\s*|\\n\\s*") {
            let id = item.Trim().Trim('`', '*', '_').Trim()
            if !idShape.IsMatch(id) {
                errors.Add("$source: Blocked Phases must list only later phase or slice IDs; invalid entry '$item'.")
            } else if !planIds.Contains(id) {
                errors.Add("$source: unknown phase or slice ID '$id' in Blocked Phases.")
            }
        }
    }

    public func ReadField(
        lines []string,
        fenced []bool,
        source string,
        names []string,
        errors List[string]
    ) string? {
        var firstLine = -1
        var value string? = nil
        for i in 0 ... lines.Length {
            if fenced[i] {
                continue
            }
            let line = lines[i].Trim()
            let heading = headingLine.Match(line)
            let field = fieldLine.Match(bullet.Replace(line, ""))
            let name = if heading.Success { heading.Groups[1].Value.TrimEnd('#') } else { field.Groups[1].Value }
            if !names.Contains(name.Replace("*", "").Replace("_", "").Trim(), StringComparer.OrdinalIgnoreCase) {
                continue
            }
            if firstLine >= 0 {
                errors.Add("$source:${i + 1}: duplicate ${names[0]} declaration (first at line ${firstLine + 1}).")
                continue
            }
            firstLine = i
            let contents = List[string]()
            let inlineValue = StripClosingLabelEmphasis(field.Groups[2].Value)
            if !heading.Success && inlineValue.Length > 0 {
                contents.Add(inlineValue)
            }
            let indent = lines[i].Length - lines[i].TrimStart().Length
            var afterBlank = false
            for j in i + 1 ... lines.Length {
                if fenced[j] {
                    continue
                }
                let part = lines[j].Trim()
                let indented = lines[j].Length - lines[j].TrimStart().Length > indent
                let unbulleted = bullet.Replace(part, "")
                // A phase followed by a colon is part of the value, not a new field.
                let nextField = fieldLine.IsMatch(unbulleted) && !phaseColon.IsMatch(unbulleted)
                if headingLine.IsMatch(part) || (!indented && nextField) ||
                   (!heading.Success && !indented && (bullet.IsMatch(part) || (afterBlank && part.Length > 0))) {
                    break
                }
                if part.Length == 0 {
                    afterBlank = true
                } else {
                    contents.Add(part)
                    afterBlank = false
                }
            }
            value = string.Join("\n", contents)
        }
        return value
    }

    private func StripClosingLabelEmphasis(value string) string {
        if value.StartsWith("**", StringComparison.Ordinal) || value.StartsWith("__", StringComparison.Ordinal) {
            return value.Substring(2).Trim()
        }
        return value.Trim()
    }
}
