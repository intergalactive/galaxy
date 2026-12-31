package Galaxy.Architecture.Tests

import Galaxy.Base.Strings
import System
import System.Collections.Generic
import System.IO
import System.Linq
import System.Text
import System.Text.RegularExpressions

// One row of the 18 §12 tag index: its backtick items and the
// replay marking of its Section column.
internal data class TagIndexRow(Items IReadOnlyList[string], Tags IReadOnlyList[string], Direct bool, Indirect bool)

// The tag-index lint (18 §1.4, §12; 19 §2). The runtime catalog, the index and the replay
// normalization table must agree, and model-visible code builds tags only from the catalog.
internal shared class TagIndexLint {
    // The catalog's one-character stand-in for an interpolation hole inside a scanned literal.
    internal const Hole char = '\u0001'

    private let backtick Regex = Regex("`([^`]+)`", RegexOptions.CultureInvariant)
    private let tagName Regex = Regex("^</?([A-Za-z][A-Za-z0-9_-]*)", RegexOptions.CultureInvariant)
    private let tagCall Regex = Regex("\\bModelVisibleTags\\s*\\.\\s*(Open|Close|Start|Wrap|Block)\\s*\\(",
        RegexOptions.CultureInvariant)
    private let catalogReference Regex = Regex("^ModelVisibleTags\\s*\\.\\s*([A-Za-z_][A-Za-z0-9_]*)$", RegexOptions.CultureInvariant)
    private let identifier Regex = Regex("^[A-Za-z_][A-Za-z0-9_]*$", RegexOptions.CultureInvariant)
    private let tagLiteral Regex = Regex("(?<!\\(\\?)</?(?:[A-Za-z][A-Za-z0-9_-]*(?=[\\s>/\\x01]|$)|\\x01)|\\[\\[PLAN\\]\\]",
        RegexOptions.CultureInvariant)

    internal func ReadIndex(markdown string) IReadOnlyList[TagIndexRow] {
        let rows = List[TagIndexRow]()
        var tagTable = false
        for raw in markdown.Split('\n') {
            let line = raw.TrimEnd('\r')
            if !line.StartsWith("|", StringComparison.Ordinal) { continue }
            let cells = Cells(line)
            if cells.Count == 0 || cells[0].StartsWith("---", StringComparison.Ordinal) { continue }
            if cells[0] == "Tag / marker" || cells[0] == "Marker" {
                tagTable = cells[0] == "Tag / marker"
                continue
            }
            let items = backtick.Matches(cells[0]).Select(match -> match.Groups[1].Value).ToList()
            let tags = List[string]()
            if tagTable && !cells[0].Contains("(literal value, not a tag)", StringComparison.Ordinal) {
                for item in items {
                    let name = tagName.Match(item)
                    if name.Success { tags.Add(name.Groups[1].Value) }
                }
            }
            let section = cells[cells.Count - 1]
            // Parsed independently, so a row carrying both annotations fails as "both".
            let indirect = section.Contains("(replay: inside", StringComparison.Ordinal)
            let direct = section.Contains("(replay)", StringComparison.Ordinal) ||
                section.Contains("(replay: stripped)", StringComparison.Ordinal)
            rows.Add(TagIndexRow(items, tags, direct, indirect))
        }
        return rows
    }

    // The direct removal set of 19 §2: the user-message rows, not nested inside another block,
    // whose result is `removed`. Each yields its opening tag or the leading `[[PLAN]]` marker.
    internal func ReadReplayRemovals(markdown string) IReadOnlySet[string] {
        let removed = HashSet[string](StringComparer.Ordinal)
        for raw in markdown.Split('\n') {
            let line = raw.TrimEnd('\r')
            if !line.StartsWith("|", StringComparison.Ordinal) { continue }
            let cells = Cells(line)
            if cells.Count < 3 || !cells[0].StartsWith("User message", StringComparison.Ordinal) ||
                cells[0].Contains("inside", StringComparison.Ordinal) || cells[2] != "removed" { continue }
            let first = backtick.Match(cells[1])
            if !first.Success { continue }
            let name = tagName.Match(first.Groups[1].Value)
            let _ = removed.Add(if name.Success { "<${name.Groups[1].Value}>" } else { first.Groups[1].Value })
        }
        return removed
    }

    // Catalog entries the index does not list.
    internal func Undeclared(tags IEnumerable[string], markers IEnumerable[string],
                             rows IReadOnlyList[TagIndexRow]) IReadOnlyList[string] {
        let indexTags = HashSet[string](rows.SelectMany(row -> row.Tags), StringComparer.Ordinal)
        let indexItems = HashSet[string](rows.SelectMany(row -> row.Items), StringComparer.Ordinal)
        let missing = List[string]()
        for tag in tags {
            if !indexTags.Contains(tag) { missing.Add("tag <$tag> is not in the 18 §12 index") }
        }
        for marker in markers {
            if !indexItems.Contains(marker) { missing.Add("marker '$marker' is not in the 18 §12 index") }
        }
        return missing
    }

    // Disagreements between the catalog's direct replay set, the index rows marked for direct
    // replay removal, and the 19 §2 removed rows, in every direction.
    internal func ReplayMismatches(catalogDirect IEnumerable[string], rows IReadOnlyList[TagIndexRow],
                                   removals IReadOnlySet[string]) IReadOnlyList[string] {
        let catalog = HashSet[string](catalogDirect, StringComparer.Ordinal)
        let index = HashSet[string](StringComparer.Ordinal)
        for row in rows {
            if !row.Direct { continue }
            if row.Tags.Count > 0 {
                for tag in row.Tags { let _ = index.Add("<$tag>") }
            } else {
                for item in row.Items { let _ = index.Add(item) }
            }
        }
        let problems = List[string]()
        for row in rows {
            if !row.Direct || !row.Indirect { continue }
            problems.Add("index row ${string.Join(", ", row.Items)} is marked both direct and inside another block")
        }
        Compare("index direct row", index, "19 §2 removed row", removals, problems)
        Compare("catalog direct entry", catalog, "19 §2 removed row", removals, problems)
        Compare("19 §2 removed row", removals, "catalog direct entry", catalog, problems)
        Compare("19 §2 removed row", removals, "index direct row", index, problems)
        return problems
    }

    // String literals in model-visible code that spell a tag instead of using the catalog.
    internal func TagLiterals(name string, source string) IReadOnlyList[string] {
        let hits = List[string]()
        for found in Literals(source) {
            // Spec 08 §9.2.3's shell-busy result is bracketed prose, not a <command> tag.
            if name == "Galaxy.Runtime.Tools/ToolPhase.gs" && found.Item2 ==
                "<command with shellId: \u0001 is already running, wait for output with read_\u0001, stop it with stop_\u0001 tool>" {
                continue
            }
            if tagLiteral.IsMatch(found.Item2) {
                hits.Add("$name:${found.Item1}: tag literal \"${found.Item2.Replace(Hole, '$')}\"; use ModelVisibleTags")
            }
        }
        return hits
    }

    internal func InterfaceMarkup(id string, resource StringEntry, template string,
                                  rows IReadOnlyList[TagIndexRow]) IReadOnlyList[string] {
        let excluded string? = switch resource.Id {
            case "S06-003": "<tool result has no content this model can read>"
            case "S08-012": "<error>Failed to execute `<tool>` tool with arguments: <json></error>"
            case "S08-164": "<shell context is being reconfigured; retry the command>"
            case "S18-013": "<an image attachment was omitted from this request because image input is unavailable for the current model>"
            default: nil
        }
        // These exact forms are bracketed prose, except for S08-012's session-log-only variant.
        if template == excluded { return Array.Empty[string]() }
        var text = template
        for binding in resource.Bindings {
            text = text.Replace("<${binding.Spelling}>", "", StringComparison.Ordinal)
        }
        return PromptMarkup(id, text, rows, interfaceId: id)
    }

    internal func PromptMarkup(name string, text string, rows IReadOnlyList[TagIndexRow],
                               interfaceId string? = nil) IReadOnlyList[string] {
        let hits = List[string]()
        for token in tagLiteral.Matches(text) {
            let tag = tagName.Match(token.Value)
            if tag.Success && rows.Any(row -> row.Tags.Contains(tag.Groups[1].Value)) { continue }
            let end = token.Index + token.Length
            let literal = token.Value + (if tag.Success && end < text.Length && text[end] == '>' { ">" } else { "" })
            if rows.Any(row -> row.Items.Contains(literal)) || WebFetchTagAwaitingIndex(interfaceId, literal) { continue }
            hits.Add("$name: '${token.Value}' is not in the 18 §12 index")
        }
        return hits
    }

    // intergalactive/galaxy#804: keep the specified outputs pending a ruling on 18 §12.
    private func WebFetchTagAwaitingIndex(id string?, token string) bool ->
        (id == "S08-064" && (token is "<note>" or "</note>")) ||
        (id == "S08-065" && (token is "<error>" or "</error>"))

    // Disagreements between the catalog's const fields and Tags ∪ Markers: a const that neither
    // list carries escapes the index check, and a list entry without a const has no single source.
    internal func CatalogDrift(consts IEnumerable[(string, string)], tags IEnumerable[string],
                               markers IEnumerable[string]) IReadOnlyList[string] {
        let listed = List[string](tags)
        listed.AddRange(markers)
        let values = HashSet[string](StringComparer.Ordinal)
        let problems = List[string]()
        for (name, value) in consts.OrderBy(item -> item.Item1, StringComparer.Ordinal) {
            if !values.Add(value) { problems.Add("const $name repeats the catalog value '$value'") }
            if !listed.Contains(value, StringComparer.Ordinal) {
                problems.Add("const $name ('$value') is in neither Tags nor Markers")
            }
        }
        let seen = HashSet[string](StringComparer.Ordinal)
        for value in listed {
            if !values.Contains(value) { problems.Add("Tags/Markers entry '$value' is not a catalog const") }
            if !seen.Add(value) { problems.Add("Tags/Markers lists '$value' twice") }
        }
        return problems
    }

    // Calls to the catalog's tag builders whose tag argument is not a catalog tag const. A plain
    // identifier passes only when the file binds it from a field whose []string initializer holds
    // nothing but catalog tag consts (and the empty string), by `for x in F` or `let x = F[...]`.
    internal func TagArguments(name string, source string, tagConsts IReadOnlySet[string]) IReadOnlyList[string] {
        let code = Lex(source).Item2
        let hits = List[string]()
        for call in tagCall.Matches(code) {
            let argument = FirstArgument(code, call.Index + call.Length)
            if Resolves(argument, code, tagConsts) { continue }
            let line = 1 + code.Take(call.Index).Count(c -> c == '\n')
            hits.Add("$name:$line: ModelVisibleTags.${call.Groups[1].Value}(${argument.Replace(Hole, '…')}) " +
                "does not take a catalog tag const")
        }
        return hits
    }

    private func Resolves(argument string, code string, tagConsts IReadOnlySet[string]) bool {
        let reference = catalogReference.Match(argument)
        if reference.Success { return tagConsts.Contains(reference.Groups[1].Value) }
        if !identifier.IsMatch(argument) { return false }
        let id = Regex.Escape(argument)
        if Regex.IsMatch(code, "[(,]\\s*$id\\s+[A-Za-z_\\[]", RegexOptions.CultureInvariant) { return false }
        let bindings = Regex.Matches(code, "\\bfor\\s+$id\\s+in\\s+([A-Za-z_][A-Za-z0-9_]*)\\s*\\{|" +
            "\\blet\\s+$id\\s*=\\s*([A-Za-z_][A-Za-z0-9_]*)\\s*\\[", RegexOptions.CultureInvariant)
        if bindings.Count == 0 { return false }
        for binding in bindings {
            let field = if binding.Groups[1].Success { binding.Groups[1].Value } else { binding.Groups[2].Value }
            let initializer = Regex.Match(code, "\\b${Regex.Escape(field)}\\s+\\[\\]string\\s*=\\s*\\[\\]string\\s*\\{([^{}]*)\\}",
                RegexOptions.CultureInvariant)
            if !initializer.Success { return false }
            for item in initializer.Groups[1].Value.Split(',') {
                let entry = item.Trim()
                if entry == "\"\"" { continue }
                let element = catalogReference.Match(entry)
                if !element.Success || !tagConsts.Contains(element.Groups[1].Value) { return false }
            }
        }
        return true
    }

    // The text of a call's first argument, up to its top-level comma or closing parenthesis.
    private func FirstArgument(code string, start int32) string {
        var depth = 0
        var i = start
        while i < code.Length {
            let c = code[i]
            if c is '(' or '[' or '{' {
                depth++
            } else if c is ')' or ']' or '}' {
                if depth == 0 { break }
                depth--
            } else if c == ',' && depth == 0 {
                break
            }
            i++
        }
        return code.Substring(start, i - start).Trim()
    }

    // Returns each string literal with its starting line. Interpolation holes become Hole; the
    // interpolated expressions are scanned as code, so literals nested in them are returned too.
    internal func Literals(source string) IReadOnlyList[(int32, string)] -> Lex(source).Item1

    // Lexes the source once. Item1 holds each string literal; Item2 is the code with comments
    // removed and literal text replaced by Hole, keeping newlines and interpolated expressions.
    private func Lex(source string) (IReadOnlyList[(int32, string)], string) {
        let found = List[(int32, string)]()
        let code = StringBuilder(source.Length)
        var line = 1
        var i = 0
        // Each open string tracks its text, start line and the brace depth of its current hole.
        let strings = Stack[(StringBuilder, int32)]()
        let depths = Stack[int32]()
        while i < source.Length {
            let c = source[i]
            if strings.Count > 0 && depths.Peek() < 0 {
                let (text, start) = strings.Peek()
                if c == '\\' && i + 1 < source.Length {
                    let _ = text.Append(source[i + 1])
                    let _ = code.Append(if source[i + 1] == '\n' { '\n' } else { Hole })
                    if source[i + 1] == '\n' { line++ }
                    i += 2
                } else if c == '"' {
                    let _ = strings.Pop()
                    let _ = depths.Pop()
                    found.Add((start, text.ToString()))
                    let _ = code.Append(c)
                    i++
                } else if c == '$' && i + 1 < source.Length && source[i + 1] == '{' {
                    let _ = text.Append(Hole)
                    let _ = code.Append(Hole)
                    let _ = depths.Pop()
                    depths.Push(0)
                    i += 2
                } else if c == '$' && i + 1 < source.Length && (Char.IsLetter(source[i + 1]) || source[i + 1] == '_') {
                    let _ = text.Append(Hole)
                    let _ = code.Append(Hole)
                    i++
                    while i < source.Length && (Char.IsLetterOrDigit(source[i]) || source[i] == '_') { i++ }
                } else {
                    if c == '\n' { line++ }
                    let _ = text.Append(c)
                    let _ = code.Append(if c == '\n' { '\n' } else { Hole })
                    i++
                }
                continue
            }
            if c == '\n' {
                line++
                let _ = code.Append(c)
                i++
            } else if c == '/' && i + 1 < source.Length && source[i + 1] == '/' {
                while i < source.Length && source[i] != '\n' { i++ }
            } else if c == '/' && i + 1 < source.Length && source[i + 1] == '*' {
                i += 2
                while i + 1 < source.Length && !(source[i] == '*' && source[i + 1] == '/') {
                    if source[i] == '\n' {
                        line++
                        let _ = code.Append('\n')
                    }
                    i++
                }
                i += 2
            } else if c == '\'' {
                let _ = code.Append(Hole)
                i++
                while i < source.Length && source[i] != '\'' {
                    i += if source[i] == '\\' { 2 } else { 1 }
                }
                i++
            } else if c == '"' {
                let _ = code.Append(c)
                strings.Push((StringBuilder(), line))
                depths.Push(-1)
                i++
            } else if strings.Count > 0 && c == '{' {
                let _ = code.Append(c)
                depths.Push(depths.Pop() + 1)
                i++
            } else if strings.Count > 0 && c == '}' {
                let depth = depths.Pop()
                let _ = code.Append(c)
                depths.Push(if depth == 0 { -1 } else { depth - 1 })
                i++
            } else {
                let _ = code.Append(c)
                i++
            }
        }
        return (found, code.ToString())
    }

    private func Compare(leftName string, left IEnumerable[string], rightName string, right IReadOnlySet[string],
                         problems List[string]) {
        for item in left.Order(StringComparer.Ordinal) {
            if !right.Contains(item) { problems.Add("$leftName '$item' has no matching $rightName") }
        }
    }

    private func Cells(line string) List[string] {
        let trimmed = line.Trim()
        let inner = trimmed.Substring(1, if trimmed.EndsWith("|", StringComparison.Ordinal) && trimmed.Length > 1 {
            trimmed.Length - 2
        } else {
            trimmed.Length - 1
        })
        return inner.Split('|').Select(cell -> cell.Trim()).ToList()
    }
}
