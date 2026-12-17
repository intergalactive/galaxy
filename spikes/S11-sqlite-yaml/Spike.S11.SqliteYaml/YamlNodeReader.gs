package Spike.S11.SqliteYaml

import System
import System.Collections.Generic
import System.Globalization
import System.Text

public class YamlParseException : Exception {
    public prop Line int32

    public init(message string, line int32) : base("YAML parse error at line $line: $message") {
        Line = line
    }
}

internal data class YamlSourceLine(
    Number int32,
    Raw string,
    Indent int32,
    IsBlankOrComment bool
)

internal data class NodeProperties(
    Anchor string?,
    AnchorLine int32,
    Tag string?,
    TagLine int32,
    NextIndex int32
)

internal data class KeySplitResult(
    Found bool,
    KeyText string,
    KeyStyle string,
    KeyAnchor string?,
    KeyTag string?,
    ColonIndex int32,
    AfterColonIndex int32
)

// Clean, zero-dependency, trim/AOT-safe YAML node reader for front matter and replay recordings.
// Supports block/flow mappings, block/flow sequences, plain/single/double-quoted scalars,
// literal (|) and folded (>) block scalars with chomping & explicit indentation, comments,
// document markers (--- / ...), and single-pass detection of anchors (&), aliases (*), and
// tags (!) with exact 1-based line numbers without expanding aliases.
public class YamlNodeReader {
    private const MaxNestingDepth int32 = 64

    private let lines []YamlSourceLine
    private var lineIndex int32 = 0
    private let anchors List[YamlFeatureOccurrence] = List[YamlFeatureOccurrence]()
    private let aliases List[YamlFeatureOccurrence] = List[YamlFeatureOccurrence]()
    private let tags List[YamlFeatureOccurrence] = List[YamlFeatureOccurrence]()

    private init(lines []YamlSourceLine) {
        this.lines = lines
    }

    shared {
        public func Parse(yamlText string) YamlParseResult {
            ArgumentNullException.ThrowIfNull(yamlText)
            let normalized = NormalizeInput(yamlText)
            let sourceLines = SplitSourceLines(normalized)
            let reader = YamlNodeReader(sourceLines)
            return reader.ParseDocument()
        }

        private func NormalizeInput(text string) string {
            var s = text
            if s.Length > 0 && s[0] == '\uFEFF' {
                s = s.Substring(1)
            }
            return s.Replace("\r\n", "\n", StringComparison.Ordinal).Replace('\r', '\n')
        }

        private func SplitSourceLines(normalized string) []YamlSourceLine {
            if normalized.Length == 0 {
                return Array.Empty[YamlSourceLine]()
            }
            let rawLines = normalized.Split('\n')
            var count = rawLines.Length
            // Ignore trailing empty element after final newline.
            if count > 0 && rawLines[count - 1].Length == 0 {
                count -= 1
            }
            let result = [count]YamlSourceLine
            for i in 0 ... count {
                let raw = rawLines[i]
                var indent = 0
                while indent < raw.Length && raw[indent] == ' ' {
                    indent += 1
                }
                let isBlank = indent >= raw.Length || raw[indent] == '#' || IsOnlyWhitespaceOrComment(raw, indent)
                result[i] = YamlSourceLine(i + 1, raw, indent, isBlank)
            }
            return result
        }

        private func IsOnlyWhitespaceOrComment(raw string, start int32) bool {
            var i = start
            while i < raw.Length && (raw[i] == ' ' || raw[i] == '\t') {
                i += 1
            }
            return i >= raw.Length || raw[i] == '#'
        }

        private func IsDocumentStartMarker(raw string) bool {
            if !raw.StartsWith("---", StringComparison.Ordinal) {
                return false
            }
            if raw.Length == 3 {
                return true
            }
            let next = raw[3]
            return next == ' ' || next == '\t'
        }

        private func IsDocumentEndMarker(raw string) bool {
            if !raw.StartsWith("...", StringComparison.Ordinal) {
                return false
            }
            if raw.Length == 3 {
                return true
            }
            return IsOnlyWhitespaceOrComment(raw, 3)
        }

        private func IsSequenceDashAt(raw string, col int32) bool {
            if col >= raw.Length || raw[col] != '-' {
                return false
            }
            if col + 1 >= raw.Length {
                return true
            }
            let ch = raw[col + 1]
            return ch == ' ' || ch == '\t'
        }

        private func IsAnchorNameChar(ch char) bool {
            return !char.IsWhiteSpace(ch) && ch != ',' && ch != '[' && ch != ']' && ch != '{' && ch != '}'
        }

        private func IsTagChar(ch char) bool {
            return !char.IsWhiteSpace(ch) && ch != ',' && ch != '[' && ch != ']' && ch != '{' && ch != '}'
        }

        private func IsPlainNull(value string) bool {
            return value.Length == 0 ||
                   string.Equals(value, "null", StringComparison.Ordinal) ||
                   string.Equals(value, "Null", StringComparison.Ordinal) ||
                   string.Equals(value, "NULL", StringComparison.Ordinal) ||
                   string.Equals(value, "~", StringComparison.Ordinal)
        }

        private func StripInlineComment(raw string, start int32) string {
            var i = start
            while i < raw.Length {
                if raw[i] == '#' && (i == start || raw[i - 1] == ' ' || raw[i - 1] == '\t') {
                    return raw.Substring(start, i - start).TrimEnd(' ', '\t')
                }
                i += 1
            }
            return raw.Substring(start).TrimEnd(' ', '\t')
        }
    }

    private func ParseDocument() YamlParseResult {
        SkipBlankAndComments()

        // Skip optional YAML directives (%YAML / %TAG) before document start.
        while lineIndex < lines.Length && lines[lineIndex].Indent == 0 && lines[lineIndex].Raw.StartsWith("%", StringComparison.Ordinal) {
            lineIndex += 1
            SkipBlankAndComments()
        }

        var rootNode YamlNodeDto? = nil
        if lineIndex < lines.Length && lines[lineIndex].Indent == 0 && IsDocumentStartMarker(lines[lineIndex].Raw) {
            let markerLine = lines[lineIndex]
            let afterMarker = SkipSpaces(markerLine.Raw, 3)
            if afterMarker < markerLine.Raw.Length && markerLine.Raw[afterMarker] != '#' {
                // Inline root node on the '---' line (e.g. `--- "scalar"` or `--- !tag value`).
                lineIndex += 1
                rootNode = ParseInlineOrNestedValue(markerLine, afterMarker, -1, 0)
            } else {
                lineIndex += 1
                SkipBlankAndComments()
            }
        }

        if rootNode == nil {
            if lineIndex >= lines.Length || IsAtDocumentBoundary() {
                let empty = YamlNodeDto()
                empty.Kind = "scalar"
                empty.Line = if lineIndex < lines.Length { lines[lineIndex].Number } else { 1 }
                empty.Style = "plain"
                empty.Value = ""
                empty.IsNull = true
                rootNode = empty
            } else {
                ValidateNoTabIndentation(lines[lineIndex])
                rootNode = ParseBlockNode(lines[lineIndex].Indent, 0, nil, nil)
            }
        }

        // Consume optional trailing document end marker ('...') or front-matter closing fence ('---').
        SkipBlankAndComments()
        if lineIndex < lines.Length && lines[lineIndex].Indent == 0 {
            if IsDocumentEndMarker(lines[lineIndex].Raw) {
                lineIndex += 1
                SkipBlankAndComments()
            } else if IsDocumentStartMarker(lines[lineIndex].Raw) {
                let closingLine = lines[lineIndex]
                lineIndex += 1
                SkipBlankAndComments()
                if lineIndex < lines.Length {
                    throw YamlParseException("Multiple YAML documents are not supported in single-document mode.", closingLine.Number)
                }
            }
        }

        SkipBlankAndComments()
        if lineIndex < lines.Length {
            throw YamlParseException("Unexpected trailing content at top level: '${lines[lineIndex].Raw.Trim()}'.", lines[lineIndex].Number)
        }

        let res = YamlParseResult()
        res.Root = rootNode
        res.Anchors = anchors
        res.Aliases = aliases
        res.Tags = tags
        res.HasDisallowedFeatures = anchors.Count > 0 || aliases.Count > 0 || tags.Count > 0
        return res
    }

    private func SkipBlankAndComments() {
        while lineIndex < lines.Length && lines[lineIndex].IsBlankOrComment {
            lineIndex += 1
        }
    }

    private func IsAtDocumentBoundary() bool {
        if lineIndex >= lines.Length {
            return true
        }
        let line = lines[lineIndex]
        if line.Indent != 0 {
            return false
        }
        return IsDocumentStartMarker(line.Raw) || IsDocumentEndMarker(line.Raw)
    }

    private func ValidateNoTabIndentation(line YamlSourceLine) {
        if line.Indent < line.Raw.Length && line.Raw[line.Indent] == '\t' {
            throw YamlParseException("Tab characters cannot be used for YAML block indentation.", line.Number)
        }
    }

    private func EnsureDepth(depth int32, lineNumber int32) {
        if depth > MaxNestingDepth {
            throw YamlParseException("YAML nesting depth exceeds maximum allowed ($MaxNestingDepth).", lineNumber)
        }
    }

    private func RecordAnchor(name string, lineNumber int32) {
        let occ = YamlFeatureOccurrence()
        occ.Kind = "anchor"
        occ.Name = name
        occ.Line = lineNumber
        anchors.Add(occ)
    }

    private func RecordAlias(name string, lineNumber int32) {
        let occ = YamlFeatureOccurrence()
        occ.Kind = "alias"
        occ.Name = name
        occ.Line = lineNumber
        aliases.Add(occ)
    }

    private func RecordTag(name string, lineNumber int32) {
        let occ = YamlFeatureOccurrence()
        occ.Kind = "tag"
        occ.Name = name
        occ.Line = lineNumber
        tags.Add(occ)
    }

    private func SkipSpaces(raw string, start int32) int32 {
        var i = start
        while i < raw.Length && (raw[i] == ' ' || raw[i] == '\t') {
            i += 1
        }
        return i
    }

    private func ParseNodeProperties(raw string, start int32, lineNumber int32) NodeProperties {
        var pos = SkipSpaces(raw, start)
        var anchor string? = nil
        var anchorLine int32 = 0
        var tag string? = nil
        var tagLine int32 = 0

        while pos < raw.Length {
            let ch = raw[pos]
            if ch == '&' {
                if anchor != nil {
                    throw YamlParseException("Duplicate anchor property on the same node.", lineNumber)
                }
                let nameStart = pos + 1
                var nameEnd = nameStart
                while nameEnd < raw.Length && IsAnchorNameChar(raw[nameEnd]) {
                    nameEnd += 1
                }
                if nameEnd == nameStart {
                    throw YamlParseException("Anchor '&' must be followed by a non-empty anchor name.", lineNumber)
                }
                let name = raw.Substring(nameStart, nameEnd - nameStart)
                anchor = name
                anchorLine = lineNumber
                RecordAnchor(name, lineNumber)
                pos = SkipSpaces(raw, nameEnd)
                continue
            }
            if ch == '!' {
                if tag != nil {
                    throw YamlParseException("Duplicate tag property on the same node.", lineNumber)
                }
                var tagEnd = pos + 1
                if tagEnd < raw.Length && raw[tagEnd] == '<' {
                    // Verbatim tag: !<tag:yaml.org,2002:str>
                    tagEnd += 1
                    while tagEnd < raw.Length && raw[tagEnd] != '>' {
                        tagEnd += 1
                    }
                    if tagEnd >= raw.Length {
                        throw YamlParseException("Unterminated verbatim tag '!<...>'.", lineNumber)
                    }
                    tagEnd += 1
                } else {
                    while tagEnd < raw.Length && IsTagChar(raw[tagEnd]) {
                        tagEnd += 1
                    }
                }
                let tagText = raw.Substring(pos, tagEnd - pos)
                tag = tagText
                tagLine = lineNumber
                RecordTag(tagText, lineNumber)
                pos = SkipSpaces(raw, tagEnd)
                continue
            }
            break
        }

        return NodeProperties(anchor, anchorLine, tag, tagLine, pos)
    }

    private func ApplyProperties(node YamlNodeDto, anchor string?, tag string?) YamlNodeDto {
        if let a = anchor {
            if node.Anchor != nil {
                throw YamlParseException("Duplicate anchor on node.", node.Line)
            }
            node.Anchor = a
        }
        if let t = tag {
            if node.Tag != nil {
                throw YamlParseException("Duplicate tag on node.", node.Line)
            }
            node.Tag = t
        }
        return node
    }

    private func ParseBlockNode(
        expectedIndent int32,
        depth int32,
        pendingAnchor string?,
        pendingTag string?
    ) YamlNodeDto {
        SkipBlankAndComments()
        if lineIndex >= lines.Length || IsAtDocumentBoundary() {
            let empty = YamlNodeDto()
            empty.Kind = "scalar"
            empty.Line = if lineIndex < lines.Length { lines[lineIndex].Number } else { 1 }
            empty.Style = "plain"
            empty.Value = ""
            empty.IsNull = true
            return ApplyProperties(empty, pendingAnchor, pendingTag)
        }

        let line = lines[lineIndex]
        ValidateNoTabIndentation(line)
        EnsureDepth(depth, line.Number)

        if IsSequenceDashAt(line.Raw, line.Indent) {
            let seq = ParseBlockSequence(line.Indent, depth)
            return ApplyProperties(seq, pendingAnchor, pendingTag)
        }

        let keyCheck = TrySplitMappingEntry(line.Raw, line.Indent, line.Number, false)
        if keyCheck.Found {
            let mapping = ParseBlockMapping(line.Indent, depth)
            return ApplyProperties(mapping, pendingAnchor, pendingTag)
        }

        // Single standalone value / flow collection / property line at block level.
        let props = ParseNodeProperties(line.Raw, line.Indent, line.Number)
        let mergedAnchor = MergeProperty(pendingAnchor, props.Anchor, line.Number, "anchor")
        let mergedTag = MergeProperty(pendingTag, props.Tag, line.Number, "tag")

        if props.NextIndex >= line.Raw.Length || line.Raw[props.NextIndex] == '#' {
            // Standalone property line preceding the actual node on the next line.
            lineIndex += 1
            SkipBlankAndComments()
            if lineIndex < lines.Length && !IsAtDocumentBoundary() && lines[lineIndex].Indent >= expectedIndent {
                return ParseBlockNode(lines[lineIndex].Indent, depth, mergedAnchor, mergedTag)
            }
            let empty = YamlNodeDto()
            empty.Kind = "scalar"
            empty.Line = line.Number
            empty.Style = "plain"
            empty.Value = ""
            empty.IsNull = true
            return ApplyProperties(empty, mergedAnchor, mergedTag)
        }

        lineIndex += 1
        let val = ParseInlineValueAfterProperties(line, props.NextIndex, expectedIndent - 1, depth, mergedAnchor, mergedTag)
        return val
    }

    private func MergeProperty(first string?, second string?, lineNumber int32, label string) string? {
        if first != nil && second != nil {
            throw YamlParseException("Duplicate $label on node.", lineNumber)
        }
        return first ?? second
    }

    private func ParseBlockMapping(baseIndent int32, depth int32) YamlNodeDto {
        EnsureDepth(depth, lines[lineIndex].Number)
        let startLine = lines[lineIndex].Number
        let entries = List[YamlMappingEntryDto]()

        while true {
            SkipBlankAndComments()
            if lineIndex >= lines.Length || IsAtDocumentBoundary() {
                break
            }

            let line = lines[lineIndex]
            ValidateNoTabIndentation(line)
            if line.Indent < baseIndent {
                break
            }
            if line.Indent > baseIndent {
                throw YamlParseException(
                    "Unexpected indentation (${line.Indent} spaces; expected $baseIndent) inside block mapping.",
                    line.Number
                )
            }
            if IsSequenceDashAt(line.Raw, line.Indent) {
                break
            }

            let split = TrySplitMappingEntry(line.Raw, line.Indent, line.Number, true)
            if !split.Found {
                throw YamlParseException(
                    "Expected mapping entry 'key: value' at indent $baseIndent, got '${line.Raw.Trim()}'.",
                    line.Number
                )
            }

            lineIndex += 1
            let valNode = ParseInlineOrNestedValue(line, split.AfterColonIndex, baseIndent, depth + 1)

            let entry = YamlMappingEntryDto()
            entry.Key = split.KeyText
            entry.KeyLine = line.Number
            entry.KeyStyle = split.KeyStyle
            entry.KeyAnchor = split.KeyAnchor
            entry.KeyTag = split.KeyTag
            entry.Value = valNode
            entries.Add(entry)
        }

        let node = YamlNodeDto()
        node.Kind = "mapping"
        node.Line = startLine
        node.Entries = entries
        return node
    }

    private func ParseBlockSequence(baseIndent int32, depth int32) YamlNodeDto {
        EnsureDepth(depth, lines[lineIndex].Number)
        let startLine = lines[lineIndex].Number
        let items = List[YamlNodeDto]()

        while true {
            SkipBlankAndComments()
            if lineIndex >= lines.Length || IsAtDocumentBoundary() {
                break
            }

            let line = lines[lineIndex]
            ValidateNoTabIndentation(line)
            if line.Indent < baseIndent {
                break
            }
            if line.Indent > baseIndent {
                throw YamlParseException(
                    "Unexpected indentation (${line.Indent} spaces; expected $baseIndent) inside block sequence.",
                    line.Number
                )
            }
            if !IsSequenceDashAt(line.Raw, line.Indent) {
                break
            }

            let afterDash = SkipSpaces(line.Raw, line.Indent + 1)
            lineIndex += 1

            if afterDash >= line.Raw.Length || line.Raw[afterDash] == '#' {
                // Sequence item value appears on indented following lines, or is empty null.
                SkipBlankAndComments()
                if lineIndex < lines.Length && !IsAtDocumentBoundary() {
                    ValidateNoTabIndentation(lines[lineIndex])
                    if lines[lineIndex].Indent > baseIndent {
                        items.Add(ParseBlockNode(lines[lineIndex].Indent, depth + 1, nil, nil))
                        continue
                    }
                }
                let empty = YamlNodeDto()
                empty.Kind = "scalar"
                empty.Line = line.Number
                empty.Style = "plain"
                empty.Value = ""
                empty.IsNull = true
                items.Add(empty)
                continue
            }

            let itemNode = ParseSequenceInlineItem(line, afterDash, baseIndent, depth + 1)
            items.Add(itemNode)
        }

        let node = YamlNodeDto()
        node.Kind = "sequence"
        node.Line = startLine
        node.Items = items
        return node
    }

    private func ParseSequenceInlineItem(
        line YamlSourceLine,
        col int32,
        dashIndent int32,
        depth int32
    ) YamlNodeDto {
        EnsureDepth(depth, line.Number)

        // Nested compact sequence: `- - item`
        if IsSequenceDashAt(line.Raw, col) {
            let nestedItems = List[YamlNodeDto]()
            let afterInner = SkipSpaces(line.Raw, col + 1)
            if afterInner >= line.Raw.Length || line.Raw[afterInner] == '#' {
                SkipBlankAndComments()
                if lineIndex < lines.Length && !IsAtDocumentBoundary() && lines[lineIndex].Indent > col {
                    nestedItems.Add(ParseBlockNode(lines[lineIndex].Indent, depth + 1, nil, nil))
                } else {
                    let empty = YamlNodeDto()
                    empty.Kind = "scalar"
                    empty.Line = line.Number
                    empty.Style = "plain"
                    empty.Value = ""
                    empty.IsNull = true
                    nestedItems.Add(empty)
                }
            } else {
                nestedItems.Add(ParseSequenceInlineItem(line, afterInner, col, depth + 1))
            }

            // Collect any continuation sequence items at `col`.
            while true {
                SkipBlankAndComments()
                if lineIndex >= lines.Length || IsAtDocumentBoundary() {
                    break
                }
                let nextLine = lines[lineIndex]
                ValidateNoTabIndentation(nextLine)
                if nextLine.Indent != col || !IsSequenceDashAt(nextLine.Raw, col) {
                    break
                }
                let more = ParseBlockSequence(col, depth)
                if let moreItems = more.Items {
                    nestedItems.AddRange(moreItems)
                }
                break
            }

            let seq = YamlNodeDto()
            seq.Kind = "sequence"
            seq.Line = line.Number
            seq.Items = nestedItems
            return seq
        }

        // Check if this inline item is a compact block mapping (`- key: value`).
        let split = TrySplitMappingEntry(line.Raw, col, line.Number, false)
        if split.Found {
            // Re-run with recordProperties=true to record any anchor/tag on the first key.
            let recordedSplit = TrySplitMappingEntry(line.Raw, col, line.Number, true)
            let entries = List[YamlMappingEntryDto]()
            let firstVal = ParseInlineOrNestedValue(line, recordedSplit.AfterColonIndex, col, depth + 1)

            let firstEntry = YamlMappingEntryDto()
            firstEntry.Key = recordedSplit.KeyText
            firstEntry.KeyLine = line.Number
            firstEntry.KeyStyle = recordedSplit.KeyStyle
            firstEntry.KeyAnchor = recordedSplit.KeyAnchor
            firstEntry.KeyTag = recordedSplit.KeyTag
            firstEntry.Value = firstVal
            entries.Add(firstEntry)

            // Subsequent keys aligned at `col` belong to this same compact mapping.
            SkipBlankAndComments()
            if lineIndex < lines.Length && !IsAtDocumentBoundary() {
                ValidateNoTabIndentation(lines[lineIndex])
                if lines[lineIndex].Indent == col && !IsSequenceDashAt(lines[lineIndex].Raw, col) {
                    let restMap = ParseBlockMapping(col, depth)
                    if let restEntries = restMap.Entries {
                        entries.AddRange(restEntries)
                    }
                }
            }

            let mapping = YamlNodeDto()
            mapping.Kind = "mapping"
            mapping.Line = line.Number
            mapping.Entries = entries
            return mapping
        }

        // Otherwise parse as an ordinary inline/nested value (scalar, alias, flow, block scalar, or properties + nested block).
        return ParseInlineOrNestedValue(line, col, dashIndent, depth)
    }

    private func ParseInlineOrNestedValue(
        line YamlSourceLine,
        startCol int32,
        parentIndent int32,
        depth int32
    ) YamlNodeDto {
        EnsureDepth(depth, line.Number)
        let props = ParseNodeProperties(line.Raw, startCol, line.Number)
        let pos = props.NextIndex

        if pos >= line.Raw.Length || line.Raw[pos] == '#' {
            // Value is on nested indented lines (or a block sequence at same indent as mapping key).
            SkipBlankAndComments()
            if lineIndex < lines.Length && !IsAtDocumentBoundary() {
                let nextLine = lines[lineIndex]
                ValidateNoTabIndentation(nextLine)
                if nextLine.Indent > parentIndent ||
                   (nextLine.Indent == parentIndent && IsSequenceDashAt(nextLine.Raw, nextLine.Indent)) {
                    return ParseBlockNode(nextLine.Indent, depth, props.Anchor, props.Tag)
                }
            }

            let empty = YamlNodeDto()
            empty.Kind = "scalar"
            empty.Line = line.Number
            empty.Style = "plain"
            empty.Value = ""
            empty.IsNull = true
            return ApplyProperties(empty, props.Anchor, props.Tag)
        }

        return ParseInlineValueAfterProperties(line, pos, parentIndent, depth, props.Anchor, props.Tag)
    }

    private func ParseInlineValueAfterProperties(
        line YamlSourceLine,
        pos int32,
        parentIndent int32,
        depth int32,
        anchor string?,
        tag string?
    ) YamlNodeDto {
        let ch = line.Raw[pos]

        // Alias: *name
        if ch == '*' {
            if anchor != nil || tag != nil {
                throw YamlParseException("Aliases cannot carry anchors or tags.", line.Number)
            }
            return ParseBlockAlias(line.Raw, pos, line.Number)
        }

        // Block scalar: | or >
        if ch == '|' || ch == '>' {
            let blockNode = ParseBlockScalar(line, pos, parentIndent)
            return ApplyProperties(blockNode, anchor, tag)
        }

        // Flow collection: [...] or {...}
        if ch == '[' || ch == '{' {
            let flowNode = ParseFlowValueStartingAt(line, pos, depth)
            return ApplyProperties(flowNode, anchor, tag)
        }

        // Quoted scalar: "..." or '...'
        if ch == '"' || ch == '\'' {
            let quotedNode = ParseBlockQuotedScalar(line, pos)
            return ApplyProperties(quotedNode, anchor, tag)
        }

        // Plain scalar (with optional multi-line continuation lines indented deeper than parentIndent).
        let plainText = ParseMultilinePlainScalar(line, pos, parentIndent)
        let node = YamlNodeDto()
        node.Kind = "scalar"
        node.Line = line.Number
        node.Style = "plain"
        node.Value = plainText
        node.IsNull = tag == nil && IsPlainNull(plainText)
        return ApplyProperties(node, anchor, tag)
    }

    private func ParseBlockAlias(raw string, start int32, lineNumber int32) YamlNodeDto {
        let nameStart = start + 1
        var nameEnd = nameStart
        while nameEnd < raw.Length && IsAnchorNameChar(raw[nameEnd]) {
            nameEnd += 1
        }
        if nameEnd == nameStart {
            throw YamlParseException("Alias '*' must be followed by a non-empty anchor name.", lineNumber)
        }
        let trailing = SkipSpaces(raw, nameEnd)
        if trailing < raw.Length && raw[trailing] != '#' {
            throw YamlParseException("Unexpected trailing tokens after alias '*${raw.Substring(nameStart, nameEnd - nameStart)}'.", lineNumber)
        }

        let name = raw.Substring(nameStart, nameEnd - nameStart)
        RecordAlias(name, lineNumber)

        let node = YamlNodeDto()
        node.Kind = "alias"
        node.Line = lineNumber
        node.AliasName = name
        return node
    }

    private func ParseBlockScalar(headerLine YamlSourceLine, headerPos int32, parentIndent int32) YamlNodeDto {
        let indicator = headerLine.Raw[headerPos]
        let isFolded = indicator == '>'
        var chomp = 0 // 0=clip, -1=strip, 1=keep
        var explicitIndent = 0
        var pos = headerPos + 1

        while pos < headerLine.Raw.Length {
            let c = headerLine.Raw[pos]
            if c == '-' {
                if chomp != 0 {
                    throw YamlParseException("Duplicate chomping indicator in block scalar header.", headerLine.Number)
                }
                chomp = -1
                pos += 1
            } else if c == '+' {
                if chomp != 0 {
                    throw YamlParseException("Duplicate chomping indicator in block scalar header.", headerLine.Number)
                }
                chomp = 1
                pos += 1
            } else if c >= '1' && c <= '9' {
                if explicitIndent != 0 {
                    throw YamlParseException("Duplicate indentation indicator in block scalar header.", headerLine.Number)
                }
                explicitIndent = int32(c) - int32('0')
                pos += 1
            } else if c == ' ' || c == '\t' || c == '#' {
                break
            } else {
                throw YamlParseException("Invalid character '$c' in block scalar header.", headerLine.Number)
            }
        }

        let afterHeader = SkipSpaces(headerLine.Raw, pos)
        if afterHeader < headerLine.Raw.Length && headerLine.Raw[afterHeader] != '#' {
            throw YamlParseException("Unexpected trailing characters in block scalar header.", headerLine.Number)
        }

        let minParentIndent = if parentIndent < 0 { 0 } else { parentIndent }
        var blockIndent = if explicitIndent > 0 { minParentIndent + explicitIndent } else { -1 }

        // Collect all raw content lines belonging to this block scalar.
        let collected = List[string]()
        var maxBlankIndent = 0
        while lineIndex < lines.Length {
            let candidate = lines[lineIndex]
            let raw = candidate.Raw

            // Blank line (spaces only).
            if IsAllSpaces(raw) {
                if blockIndent < 0 && raw.Length > maxBlankIndent {
                    maxBlankIndent = raw.Length
                }
                collected.Add(raw)
                lineIndex += 1
                continue
            }

            // Document boundary at column 0 terminates block scalar.
            if candidate.Indent == 0 && (IsDocumentStartMarker(raw) || IsDocumentEndMarker(raw)) {
                break
            }

            if blockIndent < 0 {
                if candidate.Indent <= parentIndent {
                    break
                }
                if candidate.Indent < maxBlankIndent {
                    throw YamlParseException(
                        "Leading blank line in block scalar has more spaces ($maxBlankIndent) than first content line (${candidate.Indent}).",
                        candidate.Number
                    )
                }
                blockIndent = candidate.Indent
            } else if candidate.Indent < blockIndent {
                break
            }

            collected.Add(raw)
            lineIndex += 1
        }

        if blockIndent < 0 {
            blockIndent = minParentIndent + 1
        }

        // Strip blockIndent leading spaces from each collected line.
        let stripped = List[string]()
        for r in collected {
            if r.Length <= blockIndent {
                stripped.Add("")
            } else {
                stripped.Add(r.Substring(blockIndent))
            }
        }

        // Separate trailing empty lines for chomping.
        var contentEnd = stripped.Count
        while contentEnd > 0 && stripped[contentEnd - 1].Length == 0 {
            contentEnd -= 1
        }
        let trailingBlankCount = stripped.Count - contentEnd

        let sb = StringBuilder()
        if contentEnd > 0 {
            if !isFolded {
                for i in 0 ... contentEnd {
                    if i > 0 {
                        let _ = sb.Append('\n')
                    }
                    let _ = sb.Append(stripped[i])
                }
            } else {
                // YAML 1.2 folded scalar (>): fold single line breaks between normal non-empty lines into spaces;
                // preserve line breaks for blank lines and more-indented lines.
                var prevWasMoreIndented = false
                var blankRun = 0
                for i in 0 ... contentEnd {
                    let cur = stripped[i]
                    if cur.Length == 0 {
                        blankRun += 1
                        continue
                    }
                    let curIsMoreIndented = cur[0] == ' ' || cur[0] == '\t'
                    if sb.Length > 0 {
                        if blankRun > 0 {
                            if prevWasMoreIndented || curIsMoreIndented {
                                let _ = sb.Append('\n')
                            }
                            for _ in 0 ... blankRun {
                                let _ = sb.Append('\n')
                            }
                        } else if prevWasMoreIndented || curIsMoreIndented {
                            let _ = sb.Append('\n')
                        } else {
                            let _ = sb.Append(' ')
                        }
                    } else if blankRun > 0 {
                        for _ in 0 ... blankRun {
                            let _ = sb.Append('\n')
                        }
                    }
                    let _ = sb.Append(cur)
                    prevWasMoreIndented = curIsMoreIndented
                    blankRun = 0
                }
            }

            if chomp == 0 {
                // Clip: single trailing newline.
                let _ = sb.Append('\n')
            } else if chomp > 0 {
                // Keep: newline for last content line + one per trailing blank line.
                let _ = sb.Append('\n')
                for _ in 0 ... trailingBlankCount {
                    let _ = sb.Append('\n')
                }
            }
            // Strip (chomp < 0): no trailing newline.
        } else if chomp > 0 {
            for _ in 0 ... trailingBlankCount {
                let _ = sb.Append('\n')
            }
        }

        let node = YamlNodeDto()
        node.Kind = "scalar"
        node.Line = headerLine.Number
        node.Style = if isFolded { "folded" } else { "literal" }
        node.Value = sb.ToString()
        return node
    }

    private func IsAllSpaces(s string) bool {
        for i in 0 ... s.Length {
            if s[i] != ' ' {
                return false
            }
        }
        return true
    }

    private func ParseMultilinePlainScalar(firstLine YamlSourceLine, startPos int32, parentIndent int32) string {
        let firstPart = StripInlineComment(firstLine.Raw, startPos)
        let sb = StringBuilder(firstPart)
        var pendingBlanks = 0

        while lineIndex < lines.Length {
            let cur = lines[lineIndex]
            if cur.IsBlankOrComment {
                if IsAllSpaces(cur.Raw) {
                    pendingBlanks += 1
                    lineIndex += 1
                    continue
                }
                // Comment terminates a multiline plain scalar.
                break
            }
            if cur.Indent == 0 && (IsDocumentStartMarker(cur.Raw) || IsDocumentEndMarker(cur.Raw)) {
                break
            }
            if cur.Indent <= parentIndent {
                break
            }
            if IsSequenceDashAt(cur.Raw, cur.Indent) {
                break
            }
            if TrySplitMappingEntry(cur.Raw, cur.Indent, cur.Number, false).Found {
                break
            }

            let part = StripInlineComment(cur.Raw, cur.Indent)
            if pendingBlanks > 0 {
                for _ in 0 ... pendingBlanks {
                    let _ = sb.Append('\n')
                }
                pendingBlanks = 0
            } else {
                let _ = sb.Append(' ')
            }
            let _ = sb.Append(part)
            lineIndex += 1
        }

        return sb.ToString()
    }

    private func ParseBlockQuotedScalar(startLine YamlSourceLine, startCol int32) YamlNodeDto {
        let quote = startLine.Raw[startCol]
        let isDouble = quote == '"'

        // Collect lines until the closing quote is found (handling multiline quoted scalars).
        let textSb = StringBuilder()
        let _ = textSb.Append(startLine.Raw.Substring(startCol))
        var curLine = startLine.Number

        while true {
            let combined = textSb.ToString()
            if TryParseQuotedStringFromText(combined, 0, startLine.Number, isDouble, out let value, out let nextIdx, out let complete) {
                if complete {
                    let trailing = SkipSpaces(combined, nextIdx)
                    if trailing < combined.Length && combined[trailing] != '#' {
                        throw YamlParseException("Unexpected trailing content after quoted scalar.", curLine)
                    }
                    let node = YamlNodeDto()
                    node.Kind = "scalar"
                    node.Line = startLine.Number
                    node.Style = if isDouble { "doubleQuoted" } else { "singleQuoted" }
                    node.Value = value
                    return node
                }
            }
            if lineIndex >= lines.Length || IsAtDocumentBoundary() {
                throw YamlParseException("Unterminated quoted scalar starting at line ${startLine.Number}.", startLine.Number)
            }
            let next = lines[lineIndex]
            lineIndex += 1
            curLine = next.Number
            let _ = textSb.Append('\n')
            let _ = textSb.Append(next.Raw)
        }
    }

    private func TryParseQuotedStringFromText(
        text string,
        start int32,
        startLine int32,
        isDouble bool,
        out value string,
        out nextIndex int32,
        out isComplete bool
    ) bool {
        value = ""
        nextIndex = start
        isComplete = false

        let sb = StringBuilder()
        var i = start + 1
        var lineNo = startLine

        if !isDouble {
            // Single-quoted scalar: only escape is '' -> '.
            while i < text.Length {
                let ch = text[i]
                if ch == '\'' {
                    if i + 1 < text.Length && text[i + 1] == '\'' {
                        let _ = sb.Append('\'')
                        i += 2
                        continue
                    }
                    value = sb.ToString()
                    nextIndex = i + 1
                    isComplete = true
                    return true
                }
                if ch == '\n' {
                    // Fold multiline single-quoted newline.
                    lineNo += 1
                    i += 1
                    var emptyLines = 0
                    while i < text.Length && (text[i] == ' ' || text[i] == '\t' || text[i] == '\n') {
                        if text[i] == '\n' {
                            emptyLines += 1
                            lineNo += 1
                        }
                        i += 1
                    }
                    if emptyLines == 0 {
                        let _ = sb.Append(' ')
                    } else {
                        for _ in 0 ... emptyLines {
                            let _ = sb.Append('\n')
                        }
                    }
                    continue
                }
                let _ = sb.Append(ch)
                i += 1
            }
            return false
        }

        // Double-quoted scalar with full YAML 1.2 escape sequences.
        while i < text.Length {
            let ch = text[i]
            if ch == '"' {
                value = sb.ToString()
                nextIndex = i + 1
                isComplete = true
                return true
            }
            if ch == '\\' {
                if i + 1 >= text.Length {
                    return false
                }
                let esc = text[i + 1]
                if esc == '\n' {
                    // Escaped line break: strip newline and leading spaces on next line.
                    i += 2
                    lineNo += 1
                    while i < text.Length && (text[i] == ' ' || text[i] == '\t') {
                        i += 1
                    }
                    continue
                }
                let decoded = DecodeDoubleQuoteEscape(text, i + 1, lineNo, out let consumed)
                let _ = sb.Append(decoded)
                i += 1 + consumed
                continue
            }
            if ch == '\n' {
                lineNo += 1
                i += 1
                var emptyLines = 0
                while i < text.Length && (text[i] == ' ' || text[i] == '\t' || text[i] == '\n') {
                    if text[i] == '\n' {
                        emptyLines += 1
                        lineNo += 1
                    }
                    i += 1
                }
                if emptyLines == 0 {
                    let _ = sb.Append(' ')
                } else {
                    for _ in 0 ... emptyLines {
                        let _ = sb.Append('\n')
                    }
                }
                continue
            }
            let _ = sb.Append(ch)
            i += 1
        }
        return false
    }

    private func DecodeDoubleQuoteEscape(text string, escPos int32, lineNo int32, out consumed int32) string {
        let esc = text[escPos]
        consumed = 1
        if esc == '0' { return "\u0000" }
        if esc == 'a' { return "\u0007" }
        if esc == 'b' { return "\b" }
        if esc == 't' || esc == '\t' { return "\t" }
        if esc == 'n' { return "\n" }
        if esc == 'v' { return "\u000B" }
        if esc == 'f' { return "\f" }
        if esc == 'r' { return "\r" }
        if esc == 'e' { return "\u001B" }
        if esc == ' ' { return " " }
        if esc == '"' { return "\"" }
        if esc == '/' { return "/" }
        if esc == '\\' { return "\\" }
        if esc == 'N' { return "\u0085" }
        if esc == '_' { return "\u00A0" }
        if esc == 'L' { return "\u2028" }
        if esc == 'P' { return "\u2029" }

        if esc == 'x' || esc == 'u' || esc == 'U' {
            let hexLen = if esc == 'x' { 2 } else if esc == 'u' { 4 } else { 8 }
            if escPos + 1 + hexLen > text.Length {
                throw YamlParseException("Incomplete '\\$esc' unicode escape in double-quoted string.", lineNo)
            }
            let hex = text.Substring(escPos + 1, hexLen)
            if !int32.TryParse(hex, NumberStyles.AllowHexSpecifier, CultureInfo.InvariantCulture, out let codePoint) {
                throw YamlParseException("Invalid hex escape '\\$esc$hex' in double-quoted string.", lineNo)
            }
            consumed = 1 + hexLen
            if esc == 'U' && codePoint > 0xFFFF {
                return char.ConvertFromUtf32(codePoint)
            }
            return char(codePoint).ToString()
        }

        throw YamlParseException("Unsupported escape sequence '\\$esc' in double-quoted string.", lineNo)
    }

    private func TrySplitMappingEntry(
        raw string,
        startCol int32,
        lineNumber int32,
        recordProperties bool
    ) KeySplitResult {
        let notFound = KeySplitResult(false, "", "plain", nil, nil, -1, -1)
        var pos = SkipSpaces(raw, startCol)
        if pos >= raw.Length || raw[pos] == '#' {
            return notFound
        }

        // Parse optional key properties (&anchor / !tag) without recording unless confirmed and requested.
        var keyAnchor string? = nil
        var keyTag string? = nil
        while pos < raw.Length && (raw[pos] == '&' || raw[pos] == '!') {
            if raw[pos] == '&' {
                let s = pos + 1
                var e = s
                while e < raw.Length && IsAnchorNameChar(raw[e]) {
                    e += 1
                }
                if e == s {
                    return notFound
                }
                keyAnchor = raw.Substring(s, e - s)
                pos = SkipSpaces(raw, e)
            } else {
                var e = pos + 1
                if e < raw.Length && raw[e] == '<' {
                    e += 1
                    while e < raw.Length && raw[e] != '>' {
                        e += 1
                    }
                    if e >= raw.Length {
                        return notFound
                    }
                    e += 1
                } else {
                    while e < raw.Length && IsTagChar(raw[e]) {
                        e += 1
                    }
                }
                keyTag = raw.Substring(pos, e - pos)
                pos = SkipSpaces(raw, e)
            }
        }

        if pos >= raw.Length || raw[pos] == '#' || raw[pos] == '[' || raw[pos] == '{' {
            return notFound
        }

        // Quoted mapping key: "key": value or 'key': value
        if raw[pos] == '"' || raw[pos] == '\'' {
            let isDouble = raw[pos] == '"'
            if !TryParseQuotedStringFromText(raw, pos, lineNumber, isDouble, out let keyVal, out let afterQuote, out let complete) || !complete {
                return notFound
            }
            let colonPos = SkipSpaces(raw, afterQuote)
            if colonPos >= raw.Length || raw[colonPos] != ':' {
                return notFound
            }
            if colonPos + 1 < raw.Length && raw[colonPos + 1] != ' ' && raw[colonPos + 1] != '\t' {
                return notFound
            }
            if recordProperties {
                if let a = keyAnchor { RecordAnchor(a, lineNumber) }
                if let t = keyTag { RecordTag(t, lineNumber) }
            }
            return KeySplitResult(
                true,
                keyVal,
                if isDouble { "doubleQuoted" } else { "singleQuoted" },
                keyAnchor,
                keyTag,
                colonPos,
                SkipSpaces(raw, colonPos + 1)
            )
        }

        // Plain mapping key: scan until ':' followed by space, tab, or EOL (stopping at inline comment ' #').
        var i = pos
        while i < raw.Length {
            let c = raw[i]
            if c == '#' && i > pos && (raw[i - 1] == ' ' || raw[i - 1] == '\t') {
                return notFound
            }
            if c == ':' && (i + 1 >= raw.Length || raw[i + 1] == ' ' || raw[i + 1] == '\t') {
                let keyText = raw.Substring(pos, i - pos).TrimEnd(' ', '\t')
                if keyText.Length == 0 {
                    return notFound
                }
                if recordProperties {
                    if let a = keyAnchor { RecordAnchor(a, lineNumber) }
                    if let t = keyTag { RecordTag(t, lineNumber) }
                    if keyText.Length > 1 && keyText[0] == '*' {
                        RecordAlias(keyText.Substring(1), lineNumber)
                    }
                }
                return KeySplitResult(
                    true,
                    keyText,
                    "plain",
                    keyAnchor,
                    keyTag,
                    i,
                    SkipSpaces(raw, i + 1)
                )
            }
            i += 1
        }

        return notFound
    }

    // ---- Flow collection recursive-descent parser (supports multi-line [...] and {...}) ----

    private func ParseFlowValueStartingAt(startLine YamlSourceLine, startCol int32, depth int32) YamlNodeDto {
        // Collect enough lines for balanced flow brackets/braces while tracking exact 1-based line numbers.
        let flowBuf = StringBuilder()
        let _ = flowBuf.Append(startLine.Raw.Substring(startCol))
        var bracketDepth = 0
        var inSingle = false
        var inDouble = false
        var scanPos = 0

        while true {
            let text = flowBuf.ToString()
            while scanPos < text.Length {
                let ch = text[scanPos]
                if inSingle {
                    if ch == '\'' {
                        if scanPos + 1 < text.Length && text[scanPos + 1] == '\'' {
                            scanPos += 2
                            continue
                        }
                        inSingle = false
                    }
                    scanPos += 1
                    continue
                }
                if inDouble {
                    if ch == '\\' {
                        scanPos += 2
                        continue
                    }
                    if ch == '"' {
                        inDouble = false
                    }
                    scanPos += 1
                    continue
                }
                if ch == '#' && (scanPos == 0 || text[scanPos - 1] == ' ' || text[scanPos - 1] == '\t' || text[scanPos - 1] == '\n') {
                    // Skip comment until end of line.
                    while scanPos < text.Length && text[scanPos] != '\n' {
                        scanPos += 1
                    }
                    continue
                }
                if ch == '\'' {
                    inSingle = true
                    scanPos += 1
                    continue
                }
                if ch == '"' {
                    inDouble = true
                    scanPos += 1
                    continue
                }
                if ch == '[' || ch == '{' {
                    bracketDepth += 1
                } else if ch == ']' || ch == '}' {
                    bracketDepth -= 1
                    if bracketDepth == 0 {
                        scanPos += 1
                        break
                    }
                }
                scanPos += 1
            }

            if bracketDepth == 0 {
                break
            }
            if lineIndex >= lines.Length || IsAtDocumentBoundary() {
                throw YamlParseException("Unterminated flow collection starting at line ${startLine.Number}.", startLine.Number)
            }
            let nextLine = lines[lineIndex]
            lineIndex += 1
            let _ = flowBuf.Append('\n')
            let _ = flowBuf.Append(nextLine.Raw)
        }

        let fullText = flowBuf.ToString()
        let flow = FlowCursor(fullText, startLine.Number)
        let node = ParseFlowNode(flow, depth)
        flow.SkipWhitespaceAndComments()
        if !flow.AtEnd {
            throw YamlParseException("Unexpected trailing tokens after flow collection.", flow.Line)
        }
        return node
    }

    private func ParseFlowNode(cursor FlowCursor, depth int32) YamlNodeDto {
        cursor.SkipWhitespaceAndComments()
        EnsureDepth(depth, cursor.Line)

        let props = ParseFlowProperties(cursor)
        cursor.SkipWhitespaceAndComments()

        if cursor.AtEnd {
            let empty = YamlNodeDto()
            empty.Kind = "scalar"
            empty.Line = cursor.Line
            empty.Style = "plain"
            empty.Value = ""
            empty.IsNull = true
            return ApplyProperties(empty, props.Anchor, props.Tag)
        }

        let ch = cursor.Peek()
        if ch == '[' {
            let seq = ParseFlowSequence(cursor, depth + 1)
            return ApplyProperties(seq, props.Anchor, props.Tag)
        }
        if ch == '{' {
            let mapping = ParseFlowMapping(cursor, depth + 1)
            return ApplyProperties(mapping, props.Anchor, props.Tag)
        }
        if ch == '*' {
            if props.Anchor != nil || props.Tag != nil {
                throw YamlParseException("Aliases cannot carry anchors or tags.", cursor.Line)
            }
            let aliasLine = cursor.Line
            cursor.Advance()
            let start = cursor.Index
            while !cursor.AtEnd && IsAnchorNameChar(cursor.Peek()) {
                cursor.Advance()
            }
            let name = cursor.Slice(start, cursor.Index - start)
            if name.Length == 0 {
                throw YamlParseException("Alias '*' must be followed by a non-empty anchor name.", aliasLine)
            }
            RecordAlias(name, aliasLine)
            let aliasNode = YamlNodeDto()
            aliasNode.Kind = "alias"
            aliasNode.Line = aliasLine
            aliasNode.AliasName = name
            return aliasNode
        }
        if ch == '"' || ch == '\'' {
            let qLine = cursor.Line
            let isDouble = ch == '"'
            if !TryParseQuotedStringFromText(cursor.Text, cursor.Index, qLine, isDouble, out let val, out let nextIdx, out let complete) || !complete {
                throw YamlParseException("Unterminated quoted string in flow collection.", qLine)
            }
            cursor.AdvanceTo(nextIdx)
            let node = YamlNodeDto()
            node.Kind = "scalar"
            node.Line = qLine
            node.Style = if isDouble { "doubleQuoted" } else { "singleQuoted" }
            node.Value = val
            return ApplyProperties(node, props.Anchor, props.Tag)
        }

        let scalarLine = cursor.Line
        let plainVal = ReadFlowPlainScalar(cursor, false)
        let node = YamlNodeDto()
        node.Kind = "scalar"
        node.Line = scalarLine
        node.Style = "plain"
        node.Value = plainVal
        node.IsNull = props.Tag == nil && IsPlainNull(plainVal)
        return ApplyProperties(node, props.Anchor, props.Tag)
    }

    private func ParseFlowProperties(cursor FlowCursor) NodeProperties {
        var anchor string? = nil
        var anchorLine int32 = 0
        var tag string? = nil
        var tagLine int32 = 0

        while !cursor.AtEnd {
            cursor.SkipWhitespaceAndComments()
            if cursor.AtEnd {
                break
            }
            let ch = cursor.Peek()
            if ch == '&' {
                let lineNo = cursor.Line
                if anchor != nil {
                    throw YamlParseException("Duplicate anchor property on flow node.", lineNo)
                }
                cursor.Advance()
                let s = cursor.Index
                while !cursor.AtEnd && IsAnchorNameChar(cursor.Peek()) {
                    cursor.Advance()
                }
                let name = cursor.Slice(s, cursor.Index - s)
                if name.Length == 0 {
                    throw YamlParseException("Anchor '&' must be followed by a non-empty anchor name.", lineNo)
                }
                anchor = name
                anchorLine = lineNo
                RecordAnchor(name, lineNo)
                continue
            }
            if ch == '!' {
                let lineNo = cursor.Line
                if tag != nil {
                    throw YamlParseException("Duplicate tag property on flow node.", lineNo)
                }
                let s = cursor.Index
                cursor.Advance()
                if !cursor.AtEnd && cursor.Peek() == '<' {
                    cursor.Advance()
                    while !cursor.AtEnd && cursor.Peek() != '>' {
                        cursor.Advance()
                    }
                    if cursor.AtEnd {
                        throw YamlParseException("Unterminated verbatim tag in flow collection.", lineNo)
                    }
                    cursor.Advance()
                } else {
                    while !cursor.AtEnd && IsTagChar(cursor.Peek()) {
                        cursor.Advance()
                    }
                }
                let tagText = cursor.Slice(s, cursor.Index - s)
                tag = tagText
                tagLine = lineNo
                RecordTag(tagText, lineNo)
                continue
            }
            break
        }

        return NodeProperties(anchor, anchorLine, tag, tagLine, cursor.Index)
    }

    private func ParseFlowSequence(cursor FlowCursor, depth int32) YamlNodeDto {
        let startLine = cursor.Line
        cursor.Advance() // '['
        let items = List[YamlNodeDto]()

        while true {
            cursor.SkipWhitespaceAndComments()
            if cursor.AtEnd {
                throw YamlParseException("Unterminated flow sequence '['.", startLine)
            }
            if cursor.Peek() == ']' {
                cursor.Advance()
                break
            }
            items.Add(ParseFlowNode(cursor, depth))
            cursor.SkipWhitespaceAndComments()
            if cursor.AtEnd {
                throw YamlParseException("Unterminated flow sequence '['.", startLine)
            }
            if cursor.Peek() == ',' {
                cursor.Advance()
                continue
            }
            if cursor.Peek() == ']' {
                cursor.Advance()
                break
            }
            throw YamlParseException("Expected ',' or ']' in flow sequence, got '${cursor.Peek()}'.", cursor.Line)
        }

        let seq = YamlNodeDto()
        seq.Kind = "sequence"
        seq.Line = startLine
        seq.Items = items
        return seq
    }

    private func ParseFlowMapping(cursor FlowCursor, depth int32) YamlNodeDto {
        let startLine = cursor.Line
        cursor.Advance() // '{'
        let entries = List[YamlMappingEntryDto]()

        while true {
            cursor.SkipWhitespaceAndComments()
            if cursor.AtEnd {
                throw YamlParseException("Unterminated flow mapping '{'.", startLine)
            }
            if cursor.Peek() == '}' {
                cursor.Advance()
                break
            }

            let keyProps = ParseFlowProperties(cursor)
            cursor.SkipWhitespaceAndComments()
            let keyLine = cursor.Line
            var keyText = ""
            var keyStyle = "plain"

            if !cursor.AtEnd && (cursor.Peek() == '"' || cursor.Peek() == '\'') {
                let isDouble = cursor.Peek() == '"'
                if !TryParseQuotedStringFromText(cursor.Text, cursor.Index, keyLine, isDouble, out let qVal, out let nextIdx, out let complete) || !complete {
                    throw YamlParseException("Unterminated quoted key in flow mapping.", keyLine)
                }
                cursor.AdvanceTo(nextIdx)
                keyText = qVal
                keyStyle = if isDouble { "doubleQuoted" } else { "singleQuoted" }
            } else {
                keyText = ReadFlowPlainScalar(cursor, true)
                keyStyle = "plain"
                if keyText.Length > 1 && keyText[0] == '*' {
                    RecordAlias(keyText.Substring(1), keyLine)
                }
            }

            cursor.SkipWhitespaceAndComments()
            var valNode YamlNodeDto
            if !cursor.AtEnd && cursor.Peek() == ':' {
                cursor.Advance()
                cursor.SkipWhitespaceAndComments()
                if cursor.AtEnd || cursor.Peek() == ',' || cursor.Peek() == '}' {
                    let empty = YamlNodeDto()
                    empty.Kind = "scalar"
                    empty.Line = keyLine
                    empty.Style = "plain"
                    empty.Value = ""
                    empty.IsNull = true
                    valNode = empty
                } else {
                    valNode = ParseFlowNode(cursor, depth)
                }
            } else {
                let empty = YamlNodeDto()
                empty.Kind = "scalar"
                empty.Line = keyLine
                empty.Style = "plain"
                empty.Value = ""
                empty.IsNull = true
                valNode = empty
            }

            let entry = YamlMappingEntryDto()
            entry.Key = keyText
            entry.KeyLine = keyLine
            entry.KeyStyle = keyStyle
            entry.KeyAnchor = keyProps.Anchor
            entry.KeyTag = keyProps.Tag
            entry.Value = valNode
            entries.Add(entry)

            cursor.SkipWhitespaceAndComments()
            if cursor.AtEnd {
                throw YamlParseException("Unterminated flow mapping '{'.", startLine)
            }
            if cursor.Peek() == ',' {
                cursor.Advance()
                continue
            }
            if cursor.Peek() == '}' {
                cursor.Advance()
                break
            }
            throw YamlParseException("Expected ',' or '}' in flow mapping, got '${cursor.Peek()}'.", cursor.Line)
        }

        let mapping = YamlNodeDto()
        mapping.Kind = "mapping"
        mapping.Line = startLine
        mapping.Entries = entries
        return mapping
    }

    private func ReadFlowPlainScalar(cursor FlowCursor, stopAtColon bool) string {
        let sb = StringBuilder()
        var pendingSpace = false
        while !cursor.AtEnd {
            let ch = cursor.Peek()
            if ch == ',' || ch == ']' || ch == '}' || ch == '[' || ch == '{' {
                break
            }
            if stopAtColon && ch == ':' {
                let nextIdx = cursor.Index + 1
                if nextIdx >= cursor.Text.Length {
                    break
                }
                let nextCh = cursor.Text[nextIdx]
                if char.IsWhiteSpace(nextCh) || nextCh == ',' || nextCh == '}' || nextCh == ']' {
                    break
                }
            }
            if ch == '#' && (sb.Length == 0 || pendingSpace) {
                break
            }
            if ch == ' ' || ch == '\t' || ch == '\n' {
                if sb.Length > 0 {
                    pendingSpace = true
                }
                cursor.Advance()
                continue
            }
            if pendingSpace {
                let _ = sb.Append(' ')
                pendingSpace = false
            }
            let _ = sb.Append(ch)
            cursor.Advance()
        }
        return sb.ToString()
    }

    private class FlowCursor {
        public prop Text string
        public var Index int32 = 0
        public var Line int32

        public init(text string, startLine int32) {
            Text = text
            Line = startLine
        }

        public prop AtEnd bool -> Index >= Text.Length

        public func Peek() char -> Text[Index]

        public func Advance() {
            if Index < Text.Length {
                if Text[Index] == '\n' {
                    Line += 1
                }
                Index += 1
            }
        }

        public func AdvanceTo(targetIndex int32) {
            while Index < targetIndex && Index < Text.Length {
                Advance()
            }
        }

        public func Slice(start int32, length int32) string -> Text.Substring(start, length)

        public func SkipWhitespaceAndComments() {
            while !AtEnd {
                let ch = Peek()
                if ch == ' ' || ch == '\t' || ch == '\n' {
                    Advance()
                    continue
                }
                if ch == '#' {
                    while !AtEnd && Peek() != '\n' {
                        Advance()
                    }
                    continue
                }
                break
            }
        }
    }
}
