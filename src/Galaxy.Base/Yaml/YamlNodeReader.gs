package Galaxy.Base.Yaml

import System
import System.Collections.Generic
import System.Globalization
import System.Text

internal data class YamlSourceLine(
    Number int32,
    Raw string,
    Indent int32,
    IsBlankOrComment bool,
    EndsWithNewline bool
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
    AfterColonIndex int32,
    KeyColumn int32
)

internal data class YamlReadLimits(
    MaxNestingDepth int32 = 64,
    MaxSourceLines int32 = 65_536,
    MaxNodeRecords int32 = 32_768,
    MaxScalarBytes int32 = 1024 * 1024,
    MaxTotalScalarBytes int32 = 4 * 1024 * 1024
)

// Clean, zero-dependency, trim/AOT-safe YAML node reader for front matter and replay recordings.
// Supports block/flow mappings, block/flow sequences, plain/single/double-quoted scalars,
// literal (|) and folded (>) block scalars with chomping & explicit indentation, comments,
// document markers (--- / ...), and single-pass detection of anchors (&), aliases (*), and
// tags (!) with exact 1-based line numbers without expanding aliases.
public sealed class YamlNodeReader {
    // Each serialized node, entry, or feature has at least this much fixed JSON overhead.
    private const MinRecordJsonBytes int32 = 20

    private let lines []YamlSourceLine
    private let profile YamlConstructs
    private let limits YamlReadLimits
    private let legacy bool
    private let maxReplyBytes int32?
    private var minimumReplyBytes int32 = 0
    private var lineIndex int32 = 0
    private var nodeRecords int32 = 0
    private var totalScalarBytes int32 = 0
    private let anchors List[YamlFeatureOccurrence] = List[YamlFeatureOccurrence]()
    private let aliases List[YamlFeatureOccurrence] = List[YamlFeatureOccurrence]()
    private let tags List[YamlFeatureOccurrence] = List[YamlFeatureOccurrence]()

    private init(lines []YamlSourceLine, profile YamlConstructs, limits YamlReadLimits, legacy bool, maxReplyBytes int32?) {
        this.lines = lines
        this.profile = profile
        this.limits = limits
        this.legacy = legacy
        this.maxReplyBytes = maxReplyBytes
    }

    shared {
        private let defaultLimits YamlReadLimits = YamlReadLimits()

        public func Parse(utf8 ReadOnlySpan[byte], maxBytes int32, profile YamlConstructs) YamlNode ->
            Parse(utf8, maxBytes, profile, defaultLimits)

        internal func Parse(utf8 ReadOnlySpan[byte], maxBytes int32, profile YamlConstructs, limits YamlReadLimits) YamlNode {
            ArgumentOutOfRangeException.ThrowIfNegative(maxBytes)
            CheckInputLength(utf8.Length, maxBytes)
            var text string
            try {
                text = UTF8Encoding(false, true).GetString(utf8)
            } catch (DecoderFallbackException) {
                throw YamlParseException("Input is not valid UTF-8.", 1, 1, YamlErrorKind.Encoding)
            }
            return ParseCore(text, profile, limits, false, nil).Root
        }

        public func Parse(text string, maxBytes int32, profile YamlConstructs) YamlNode {
            ArgumentNullException.ThrowIfNull(text)
            ArgumentOutOfRangeException.ThrowIfNegative(maxBytes)
            var length int32
            try {
                length = UTF8Encoding(false, true).GetByteCount(text)
            } catch (EncoderFallbackException) {
                throw YamlParseException("Input is not valid UTF-16.", 1, 1, YamlErrorKind.Encoding)
            }
            CheckInputLength(length, maxBytes)
            return ParseCore(text, profile, defaultLimits, false, nil).Root
        }

        internal func ParseSpike(text string, maxBytes int32, maxReplyBytes int32?) YamlParseResult {
            CheckInputLength(Encoding.UTF8.GetByteCount(text), maxBytes)
            return ParseCore(text, YamlConstructs.Recordings | YamlConstructs.FoldedStrings |
                YamlConstructs.Anchors | YamlConstructs.Aliases | YamlConstructs.Tags, defaultLimits, true, maxReplyBytes)
        }

        private func CheckInputLength(length int32, maxBytes int32) {
            if length > maxBytes {
                throw YamlParseException("YAML input exceeds maximum byte size ($maxBytes).", 1, 1, YamlErrorKind.ByteLimit)
            }
        }

        private func ParseCore(yamlText string, profile YamlConstructs, limits YamlReadLimits, legacy bool, maxReplyBytes int32?) YamlParseResult {
            let normalized = NormalizeInput(yamlText)
            let sourceLines = SplitSourceLines(normalized, limits.MaxSourceLines)
            let reader = YamlNodeReader(sourceLines, profile, limits, legacy, maxReplyBytes)
            let result = reader.ParseDocument()
            if !legacy {
                reader.ValidateProfile(result.Root)
            }
            return result
        }

        private func NormalizeInput(text string) string {
            var s = text
            if s.Length > 0 && s[0] == '\uFEFF' {
                s = s.Substring(1)
            }
            return s.Replace("\r\n", "\n", StringComparison.Ordinal).Replace('\r', '\n')
        }

        private func SplitSourceLines(normalized string, maxSourceLines int32) []YamlSourceLine {
            if normalized.Length == 0 {
                return Array.Empty[YamlSourceLine]()
            }
            let endedWithNewline = normalized.EndsWith('\n')
            ValidateSource(normalized, maxSourceLines)
            let rawLines = normalized.Split('\n')
            var count = rawLines.Length
            // Ignore trailing empty element after final newline while preserving physical EOF newline presence.
            if endedWithNewline && count > 0 && rawLines[count - 1].Length == 0 {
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
                let lineEndedWithNewline = (i < count - 1) || endedWithNewline
                result[i] = YamlSourceLine(i + 1, raw, indent, isBlank, lineEndedWithNewline)
            }
            return result
        }

        private func ValidateSource(text string, maxSourceLines int32) {
            var line = 1
            var lineStart = 0
            for var index = 0; index < text.Length; index++ {
                let ch = text[index]
                if ch == '\n' {
                    if index + 1 < text.Length {
                        line += 1
                        if line > maxSourceLines {
                            throw YamlParseException("YAML source line limit ($maxSourceLines) exceeded.", line, 1, YamlErrorKind.ResourceLimit)
                        }
                    }
                    lineStart = index + 1
                } else if ch == '\t' || (ch >= ' ' && ch <= '~') || ch == '\u0085' ||
                    (ch >= '\u00A0' && ch <= '\uD7FF') || (ch >= '\uE000' && ch <= '\uFFFD') {
                    continue
                } else if char.IsSurrogatePair(text, index) {
                    index += 1
                } else {
                    let codePoint = int32(ch).ToString("X4", CultureInfo.InvariantCulture)
                    throw YamlParseException("Character U+$codePoint is not permitted in YAML source; use an escape.", line, index - lineStart + 1)
                }
            }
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
            let next = raw[3]
            if next != ' ' && next != '\t' {
                return false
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

        private func IsExplicitKeyIndicatorAt(raw string, col int32) bool {
            if col >= raw.Length || raw[col] != '?' {
                return false
            }
            if col + 1 >= raw.Length {
                return true
            }
            let ch = raw[col + 1]
            return ch == ' ' || ch == '\t'
        }

        private func IsFlowExplicitKeyIndicatorAt(text string, idx int32) bool {
            if idx >= text.Length || text[idx] != '?' {
                return false
            }
            if idx + 1 >= text.Length {
                return true
            }
            let ch = text[idx + 1]
            return ch == ' ' || ch == '\t' || ch == '\n' ||
                   ch == ',' || ch == '[' || ch == ']' || ch == '{' || ch == '}'
        }

        // YAML separation is only space, tab and line breaks; other Unicode spaces are scalar content.
        private func IsYamlSpace(ch char) bool -> ch == ' ' || ch == '\t' || ch == '\n' || ch == '\r'

        private func IsFlowColonFollowChar(ch char) bool {
            return IsYamlSpace(ch) || ch == ',' || ch == '[' || ch == ']' || ch == '{' || ch == '}'
        }

        private func IsAnchorNameChar(ch char) bool {
            return !IsYamlSpace(ch) && ch != ',' && ch != '[' && ch != ']' && ch != '{' && ch != '}'
        }

        private func IsTagChar(ch char) bool {
            return !IsYamlSpace(ch) && ch != ',' && ch != '[' && ch != ']' && ch != '{' && ch != '}'
        }

        private func IsPlainNull(value string) bool {
            return value.Length == 0 ||
                   string.Equals(value, "null", StringComparison.Ordinal) ||
                   string.Equals(value, "Null", StringComparison.Ordinal) ||
                   string.Equals(value, "NULL", StringComparison.Ordinal) ||
                   string.Equals(value, "~", StringComparison.Ordinal)
        }

        private func PlainScalarEnd(raw string, start int32) int32 {
            var i = start
            while i < raw.Length {
                if raw[i] == '#' && (i == start || raw[i - 1] == ' ' || raw[i - 1] == '\t') {
                    break
                }
                i += 1
            }
            while i > start && (raw[i - 1] == ' ' || raw[i - 1] == '\t') {
                i -= 1
            }
            return i
        }
    }

    private func ParseDocument() YamlParseResult {
        SkipBlankAndComments()

        // Skip optional YAML directives (%YAML / %TAG) before document start.
        while lineIndex < lines.Length && lines[lineIndex].Indent == 0 && lines[lineIndex].Raw.StartsWith("%", StringComparison.Ordinal) {
            if !legacy {
                throw YamlParseException("YAML directives are not supported.", lines[lineIndex].Number, 1, YamlErrorKind.UnsupportedConstruct)
            }
            lineIndex += 1
            SkipBlankAndComments()
        }

        var rootNode YamlNode? = nil
        if lineIndex < lines.Length && lines[lineIndex].Indent == 0 && IsDocumentStartMarker(lines[lineIndex].Raw) {
            let markerLine = lines[lineIndex]
            let afterMarker = SkipSpaces(markerLine.Raw, 3)
            if afterMarker < markerLine.Raw.Length && markerLine.Raw[afterMarker] != '#' {
                // Inline root node on the '---' line (e.g. `--- "scalar"` or `--- !tag value`).
                lineIndex += 1
                rootNode = ParseInlineOrNestedValue(markerLine, afterMarker, -1, 0, false, true)
            } else {
                lineIndex += 1
                SkipBlankAndComments()
            }
        }

        if rootNode == nil {
            if lineIndex >= lines.Length || IsAtDocumentBoundary() {
                let empty = CreateNode(if lineIndex < lines.Length { lines[lineIndex].Number } else { 1 })
                empty.Kind = "scalar"
                empty.Style = "plain"
                empty.Value = ""
                empty.IsNull = true
                rootNode = empty
            } else {
                ValidateNoTabIndentation(lines[lineIndex])
                rootNode = ParseBlockNode(lines[lineIndex].Indent, -1, 0, nil, nil)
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
                // Closing front-matter '---' fence must have nothing else on the line besides whitespace/comments.
                if !legacy || !IsOnlyWhitespaceOrComment(closingLine.Raw, 3) {
                    throw YamlParseException("Multiple YAML documents are not supported in single-document mode.", closingLine.Number)
                }
                lineIndex += 1
                SkipBlankAndComments()
                if lineIndex < lines.Length {
                    throw YamlParseException("Multiple YAML documents are not supported in single-document mode.", closingLine.Number)
                }
            }
        }

        SkipBlankAndComments()
        if lineIndex < lines.Length {
            throw YamlParseException("Unexpected trailing content at top level.", lines[lineIndex].Number)
        }

        return YamlParseResult(rootNode, anchors, aliases, tags)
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
            throw YamlParseException("Tab characters cannot be used for YAML block indentation.", line.Number, line.Indent + 1)
        }
    }

    private func EnsureDepth(depth int32, lineNumber int32) {
        if depth > limits.MaxNestingDepth {
            throw YamlParseException("YAML nesting depth exceeds maximum allowed (${limits.MaxNestingDepth}).", lineNumber, 1, YamlErrorKind.ResourceLimit)
        }
    }

    private func CountNodeRecord(lineNumber int32) {
        if nodeRecords >= limits.MaxNodeRecords {
            throw YamlParseException("YAML node record limit (${limits.MaxNodeRecords}) exceeded.", lineNumber, 1, YamlErrorKind.ResourceLimit)
        }
        CountMinimumReplyBytes(MinRecordJsonBytes)
        nodeRecords += 1
    }

    private func CountScalarBytes(value string, lineNumber int32) {
        CountScalarBytes(Encoding.UTF8.GetByteCount(value), lineNumber)
    }

    private func CountScalarBytes(bytes int32, lineNumber int32) {
        CheckScalarBytes(bytes, lineNumber)
        CountMinimumReplyBytes(bytes)
        totalScalarBytes += bytes
    }

    private func CheckScalarBytes(bytes int32, lineNumber int32) {
        if bytes > limits.MaxScalarBytes {
            throw YamlParseException("YAML scalar exceeds maximum byte size (${limits.MaxScalarBytes}).", lineNumber, 1, YamlErrorKind.ResourceLimit)
        }
        if bytes > limits.MaxTotalScalarBytes - totalScalarBytes {
            throw YamlParseException("YAML total scalar byte limit (${limits.MaxTotalScalarBytes}) exceeded.", lineNumber, 1, YamlErrorKind.ResourceLimit)
        }
    }

    private func CheckMinimumReplyBytes(bytes int32) {
        if let limit = maxReplyBytes {
            if bytes > limit - minimumReplyBytes {
                throw YamlReplyLimitException()
            }
        }
    }

    private func CountMinimumReplyBytes(bytes int32) {
        CheckMinimumReplyBytes(bytes)
        minimumReplyBytes += bytes
    }

    private func CreateNode(lineNumber int32, column int32 = 1) YamlNode {
        CountNodeRecord(lineNumber)
        return YamlNode(lineNumber, column)
    }

    private func CreateMappingEntry(key string, keyLine int32, keyColumn int32, value YamlNode) YamlMappingEntry {
        CountNodeRecord(keyLine)
        CountScalarBytes(key, keyLine)
        return YamlMappingEntry(key, keyLine, keyColumn, value)
    }

    private func RecordAnchor(name string, lineNumber int32, column int32) {
        Require(YamlConstructs.Anchors, lineNumber, column, YamlErrorKind.AnchorNotAllowed)
        CountNodeRecord(lineNumber)
        CountScalarBytes(name, lineNumber)
        anchors.Add(YamlFeatureOccurrence("anchor", name, lineNumber))
    }

    private func RecordAlias(name string, lineNumber int32, column int32) {
        Require(YamlConstructs.Aliases, lineNumber, column, YamlErrorKind.AliasNotAllowed)
        CountNodeRecord(lineNumber)
        CountScalarBytes(name, lineNumber)
        aliases.Add(YamlFeatureOccurrence("alias", name, lineNumber))
    }

    private func RecordTag(name string, lineNumber int32, column int32) {
        Require(YamlConstructs.Tags, lineNumber, column, YamlErrorKind.TagNotAllowed)
        CountNodeRecord(lineNumber)
        CountScalarBytes(name, lineNumber)
        tags.Add(YamlFeatureOccurrence("tag", name, lineNumber))
    }

    private func Require(construct YamlConstructs, line int32, column int32, kind YamlErrorKind = YamlErrorKind.UnsupportedConstruct) {
        if (profile & construct) != construct {
            throw YamlParseException("$construct not allowed by the selected profile.", line, column, kind)
        }
    }

    private func ValidateScalar(kind YamlScalarKind, style YamlScalarStyle, text string, line int32, column int32) {
        if style == YamlScalarStyle.Literal {
            Require(YamlConstructs.LiteralStrings, line, column)
        } else if style == YamlScalarStyle.Folded {
            Require(YamlConstructs.FoldedStrings, line, column)
        }
        let construct = switch kind {
            case YamlScalarKind.Integer: YamlConstructs.Integers
            case YamlScalarKind.Boolean: YamlConstructs.Booleans
            case YamlScalarKind.Null: YamlConstructs.Nulls
            case YamlScalarKind.Float: YamlConstructs.FloatingPoint
            default: YamlConstructs.Strings
        }
        Require(construct, line, column)
        if kind == YamlScalarKind.Float && (!YamlNumbers.TryParseDecimal(text, out let number) || !double.IsFinite(number)) {
            Require(YamlConstructs.NonFiniteFloatingPoint, line, column)
        }
    }

    private func ValidateProfile(node YamlNode) {
        if let entries = node.Entries {
            Require(YamlConstructs.Mappings, node.Line, node.Column)
            for entry in entries {
                ValidateScalar(entry.KeyScalarKind, entry.KeyScalarStyle, entry.Key, entry.KeyLine, entry.KeyColumn)
                ValidateProfile(entry.Value)
            }
        } else if let items = node.Items {
            Require(YamlConstructs.Sequences, node.Line, node.Column)
            for item in items {
                ValidateProfile(item)
            }
        } else if let kind = node.ScalarKind {
            ValidateScalar(kind, node.ScalarStyle ?? YamlScalarStyle.Plain, node.Value ?? "", node.Line, node.Column)
        }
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
                RecordAnchor(name, lineNumber, pos + 1)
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
                RecordTag(tagText, lineNumber, pos + 1)
                pos = SkipSpaces(raw, tagEnd)
                continue
            }
            break
        }

        return NodeProperties(anchor, anchorLine, tag, tagLine, pos)
    }

    private func ApplyProperties(node YamlNode, anchor string?, tag string?) YamlNode {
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
        enclosingIndent int32,
        depth int32,
        pendingAnchor string?,
        pendingTag string?
    ) YamlNode {
        SkipBlankAndComments()
        if lineIndex >= lines.Length || IsAtDocumentBoundary() {
            let empty = CreateNode(if lineIndex < lines.Length { lines[lineIndex].Number } else { 1 })
            empty.Kind = "scalar"
            empty.Style = "plain"
            empty.Value = ""
            empty.IsNull = true
            return ApplyProperties(empty, pendingAnchor, pendingTag)
        }

        let line = lines[lineIndex]
        ValidateNoTabIndentation(line)
        EnsureDepth(depth, line.Number)

        if IsExplicitKeyIndicatorAt(line.Raw, line.Indent) {
            throw YamlParseException("Explicit mapping key indicator ('?') is not supported.", line.Number, line.Indent + 1)
        }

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
                return ParseBlockNode(lines[lineIndex].Indent, enclosingIndent, depth, mergedAnchor, mergedTag)
            }
            let empty = CreateNode(line.Number, line.Indent + 1)
            empty.Kind = "scalar"
            empty.Style = "plain"
            empty.Value = ""
            empty.IsNull = true
            return ApplyProperties(empty, mergedAnchor, mergedTag)
        }

        lineIndex += 1
        let val = ParseInlineValueAfterProperties(line, props.NextIndex, enclosingIndent, depth, mergedAnchor, mergedTag)
        return val
    }

    private func MergeProperty(first string?, second string?, lineNumber int32, label string) string? {
        if first != nil && second != nil {
            throw YamlParseException("Duplicate $label on node.", lineNumber)
        }
        return first ?? second
    }

    private func ParseBlockMapping(baseIndent int32, depth int32) YamlNode {
        EnsureDepth(depth, lines[lineIndex].Number)
        let startLine = lines[lineIndex].Number
        let entries = List[YamlMappingEntry]()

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
                    line.Number, line.Indent + 1
                )
            }
            if IsSequenceDashAt(line.Raw, line.Indent) {
                break
            }
            if IsExplicitKeyIndicatorAt(line.Raw, line.Indent) {
                throw YamlParseException("Explicit mapping key indicator ('?') is not supported.", line.Number, line.Indent + 1)
            }

            let split = TrySplitMappingEntry(line.Raw, line.Indent, line.Number, true)
            if !split.Found {
                throw YamlParseException(
                    "Expected mapping entry 'key: value' at indent $baseIndent, got '${line.Raw.Trim()}'.",
                    line.Number, line.Indent + 1
                )
            }

            lineIndex += 1
            let valNode = ParseInlineOrNestedValue(line, split.AfterColonIndex, baseIndent, depth + 1, true)

            let entry = CreateMappingEntry(split.KeyText, line.Number, split.KeyColumn, valNode)
            entry.KeyStyle = split.KeyStyle
            entry.KeyAnchor = split.KeyAnchor
            entry.KeyTag = split.KeyTag
            entries.Add(entry)
        }

        let node = CreateNode(startLine, baseIndent + 1)
        node.Kind = "mapping"
        node.Entries = entries
        return node
    }

    private func ParseBlockSequence(baseIndent int32, depth int32) YamlNode {
        EnsureDepth(depth, lines[lineIndex].Number)
        let startLine = lines[lineIndex].Number
        let items = List[YamlNode]()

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
                    line.Number, line.Indent + 1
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
                        items.Add(ParseBlockNode(lines[lineIndex].Indent, baseIndent, depth + 1, nil, nil))
                        continue
                    }
                }
                let empty = CreateNode(line.Number, afterDash + 1)
                empty.Kind = "scalar"
                empty.Style = "plain"
                empty.Value = ""
                empty.IsNull = true
                items.Add(empty)
                continue
            }

            let itemNode = ParseSequenceInlineItem(line, afterDash, baseIndent, depth + 1)
            items.Add(itemNode)
        }

        let node = CreateNode(startLine, baseIndent + 1)
        node.Kind = "sequence"
        node.Items = items
        return node
    }

    private func ParseSequenceInlineItem(
        line YamlSourceLine,
        col int32,
        dashIndent int32,
        depth int32
    ) YamlNode {
        EnsureDepth(depth, line.Number)

        if IsExplicitKeyIndicatorAt(line.Raw, col) {
            throw YamlParseException("Explicit mapping key indicator ('?') is not supported.", line.Number, col + 1)
        }

        // Nested compact sequence: `- - item`
        if IsSequenceDashAt(line.Raw, col) {
            let nestedItems = List[YamlNode]()
            let afterInner = SkipSpaces(line.Raw, col + 1)
            if afterInner >= line.Raw.Length || line.Raw[afterInner] == '#' {
                SkipBlankAndComments()
                if lineIndex < lines.Length && !IsAtDocumentBoundary() && lines[lineIndex].Indent > col {
                    nestedItems.Add(ParseBlockNode(lines[lineIndex].Indent, col, depth + 1, nil, nil))
                } else {
                    let empty = CreateNode(line.Number, afterInner + 1)
                    empty.Kind = "scalar"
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

            let seq = CreateNode(line.Number, col + 1)
            seq.Kind = "sequence"
            seq.Items = nestedItems
            return seq
        }

        // Check if this inline item is a compact block mapping (`- key: value`).
        let split = TrySplitMappingEntry(line.Raw, col, line.Number, false)
        if split.Found {
            // Re-run with recordProperties=true to record any anchor/tag on the first key.
            let recordedSplit = TrySplitMappingEntry(line.Raw, col, line.Number, true)
            let entries = List[YamlMappingEntry]()
            let firstVal = ParseInlineOrNestedValue(line, recordedSplit.AfterColonIndex, col, depth + 1, true)

            let firstEntry = CreateMappingEntry(recordedSplit.KeyText, line.Number, recordedSplit.KeyColumn, firstVal)
            firstEntry.KeyStyle = recordedSplit.KeyStyle
            firstEntry.KeyAnchor = recordedSplit.KeyAnchor
            firstEntry.KeyTag = recordedSplit.KeyTag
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

            let mapping = CreateNode(line.Number, col + 1)
            mapping.Kind = "mapping"
            mapping.Entries = entries
            return mapping
        }

        // Otherwise parse as an ordinary inline/nested value (property-only sequence items do NOT allow indentless child sequences).
        return ParseInlineOrNestedValue(line, col, dashIndent, depth, false)
    }

    private func ParseInlineOrNestedValue(
        line YamlSourceLine,
        startCol int32,
        parentIndent int32,
        depth int32,
        allowIndentlessSequence bool,
        onDocumentStartLine bool = false
    ) YamlNode {
        EnsureDepth(depth, line.Number)
        let props = ParseNodeProperties(line.Raw, startCol, line.Number)
        let pos = props.NextIndex

        if pos >= line.Raw.Length || line.Raw[pos] == '#' {
            // Value is on nested indented lines (or a block sequence at same indent ONLY for mapping values).
            SkipBlankAndComments()
            if lineIndex < lines.Length && !IsAtDocumentBoundary() {
                let nextLine = lines[lineIndex]
                ValidateNoTabIndentation(nextLine)
                if nextLine.Indent > parentIndent ||
                   (allowIndentlessSequence && nextLine.Indent == parentIndent && IsSequenceDashAt(nextLine.Raw, nextLine.Indent)) {
                    return ParseBlockNode(nextLine.Indent, parentIndent, depth, props.Anchor, props.Tag)
                }
            }

            let empty = CreateNode(line.Number, pos + 1)
            empty.Kind = "scalar"
            empty.Style = "plain"
            empty.Value = ""
            empty.IsNull = true
            return ApplyProperties(empty, props.Anchor, props.Tag)
        }

        if onDocumentStartLine &&
           (IsSequenceDashAt(line.Raw, pos) || TrySplitMappingEntry(line.Raw, pos, line.Number, false).Found) {
            throw YamlParseException("Block mappings and sequences on the document start line are not supported.", line.Number)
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
    ) YamlNode {
        let ch = line.Raw[pos]

        if IsExplicitKeyIndicatorAt(line.Raw, pos) {
            throw YamlParseException("Explicit mapping key indicator ('?') is not supported.", line.Number, pos + 1)
        }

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
        let node = CreateNode(line.Number, pos + 1)
        node.Kind = "scalar"
        node.Style = "plain"
        node.Value = plainText
        node.IsNull = tag == nil && IsPlainNull(plainText)
        return ApplyProperties(node, anchor, tag)
    }

    private func ParseBlockAlias(raw string, start int32, lineNumber int32) YamlNode {
        let nameStart = start + 1
        var nameEnd = nameStart
        while nameEnd < raw.Length && IsAnchorNameChar(raw[nameEnd]) {
            nameEnd += 1
        }
        if nameEnd == nameStart {
            throw YamlParseException("Alias '*' must be followed by a non-empty anchor name.", lineNumber, start + 1)
        }
        let trailing = SkipSpaces(raw, nameEnd)
        if trailing < raw.Length && raw[trailing] != '#' {
            throw YamlParseException("Unexpected trailing tokens after alias.", lineNumber, trailing + 1)
        }

        let name = raw.Substring(nameStart, nameEnd - nameStart)
        RecordAlias(name, lineNumber, start + 1)

        let node = CreateNode(lineNumber, start + 1)
        node.Kind = "alias"
        node.AliasName = name
        return node
    }

    private func ParseBlockScalar(headerLine YamlSourceLine, headerPos int32, parentIndent int32) YamlNode {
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

        // Collect all raw content lines belonging to this block scalar, preserving EOF newline presence.
        let collectedLines = List[YamlSourceLine]()
        var maxBlankIndent = 0
        while lineIndex < lines.Length {
            let candidate = lines[lineIndex]
            let raw = candidate.Raw

            // Blank line (spaces only).
            if IsAllSpaces(raw) {
                if blockIndent < 0 && raw.Length > maxBlankIndent {
                    maxBlankIndent = raw.Length
                }
                collectedLines.Add(candidate)
                lineIndex += 1
                continue
            }

            // Document boundary at column 0 terminates block scalar.
            if candidate.Indent == 0 && (IsDocumentStartMarker(raw) || IsDocumentEndMarker(raw)) {
                break
            }

            if blockIndent < 0 {
                if candidate.Indent <= minParentIndent {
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

            collectedLines.Add(candidate)
            lineIndex += 1
        }

        if blockIndent < 0 {
            blockIndent = minParentIndent + 1
        }

        // Strip blockIndent leading spaces from each collected line.
        let stripped = List[string]()
        for cl in collectedLines {
            let r = cl.Raw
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

            let lastContentHadNewline = collectedLines[contentEnd - 1].EndsWithNewline
            if chomp == 0 {
                // Clip: single trailing newline only when the final content line actually ended with a newline.
                if lastContentHadNewline {
                    let _ = sb.Append('\n')
                }
            } else if chomp > 0 {
                // Keep: preserve exact physical trailing newlines present in the source.
                if lastContentHadNewline {
                    let _ = sb.Append('\n')
                }
                for j in contentEnd ... collectedLines.Count {
                    if collectedLines[j].EndsWithNewline {
                        let _ = sb.Append('\n')
                    }
                }
            }
            // Strip (chomp < 0): no trailing newline.
        } else if chomp > 0 {
            for j in 0 ... collectedLines.Count {
                if collectedLines[j].EndsWithNewline {
                    let _ = sb.Append('\n')
                }
            }
        }

        let value = sb.ToString()
        CountScalarBytes(value, headerLine.Number)
        let node = CreateNode(headerLine.Number, headerPos + 1)
        node.Kind = "scalar"
        node.Style = if isFolded { "folded" } else { "literal" }
        node.Value = value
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
        let firstPart = ReadBlockPlainPart(firstLine, startPos)
        var scalarBytes = Encoding.UTF8.GetByteCount(firstPart)
        CheckScalarBytes(scalarBytes, firstLine.Number)
        CheckMinimumReplyBytes(scalarBytes)
        let sb = StringBuilder()
        let _ = sb.Append(firstPart)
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
            // Inside a plain scalar, leading '-' and '?' are content, but a mapping separator isn't.
            let part = ReadBlockPlainPart(cur, cur.Indent)

            scalarBytes += Math.Max(1, pendingBlanks) + Encoding.UTF8.GetByteCount(part)
            CheckScalarBytes(scalarBytes, firstLine.Number)
            CheckMinimumReplyBytes(scalarBytes)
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

        CountScalarBytes(scalarBytes, firstLine.Number)
        return sb.ToString()
    }

    private func ReadBlockPlainPart(line YamlSourceLine, start int32) ReadOnlySpan[char] {
        let part = line.Raw.AsSpan(start, PlainScalarEnd(line.Raw, start) - start)
        for i in 0 ... part.Length {
            if part[i] == ':' && (i + 1 == part.Length || part[i + 1] == ' ' || part[i + 1] == '\t') {
                throw YamlParseException("Mapping separator in a plain scalar.", line.Number, start + i + 1)
            }
        }
        return part
    }

    private func ParseBlockQuotedScalar(startLine YamlSourceLine, startCol int32) YamlNode {
        let quote = startLine.Raw[startCol]
        let isDouble = quote == '"'

        // Linear O(N) incremental scan across lines until the unescaped closing quote is found,
        // then decode the collected scalar text exactly once.
        let textSb = StringBuilder()
        var chunk = startLine.Raw.Substring(startCol)
        let _ = textSb.Append(chunk)
        var curLine = startLine.Number
        var scanIdx = 1 // skip opening quote on first line
        var closed = false

        while true {
            if isDouble {
                while scanIdx < chunk.Length {
                    let ch = chunk[scanIdx]
                    if ch == '\\' {
                        // Either escapes the next character on this line or escapes the trailing newline.
                        scanIdx += 2
                        continue
                    }
                    if ch == '"' {
                        closed = true
                        break
                    }
                    scanIdx += 1
                }
            } else {
                while scanIdx < chunk.Length {
                    if chunk[scanIdx] == '\'' {
                        if scanIdx + 1 < chunk.Length && chunk[scanIdx + 1] == '\'' {
                            scanIdx += 2
                            continue
                        }
                        closed = true
                        break
                    }
                    scanIdx += 1
                }
            }

            if closed {
                break
            }
            if lineIndex >= lines.Length || IsAtDocumentBoundary() {
                throw YamlParseException("Unterminated quoted scalar starting at line ${startLine.Number}.", startLine.Number, startCol + 1)
            }
            let next = lines[lineIndex]
            lineIndex += 1
            curLine = next.Number
            chunk = next.Raw
            scanIdx = 0
            let _ = textSb.Append('\n')
            let _ = textSb.Append(chunk)
        }

        let combined = textSb.ToString()
        if !TryParseQuotedStringFromText(combined, 0, startLine.Number, startCol + 1, isDouble, out let value, out let nextIdx, out let complete) || !complete {
            throw YamlParseException("Unterminated quoted scalar starting at line ${startLine.Number}.", startLine.Number, startCol + 1)
        }
        let trailing = SkipSpaces(combined, nextIdx)
        if trailing < combined.Length && combined[trailing] != '#' {
            throw YamlParseException("Unexpected trailing content after quoted scalar.", curLine)
        }
        CountScalarBytes(value, startLine.Number)
        let node = CreateNode(startLine.Number, startCol + 1)
        node.Kind = "scalar"
        node.Style = if isDouble { "doubleQuoted" } else { "singleQuoted" }
        node.Value = value
        return node
    }

    private func TryParseQuotedStringFromText(
        text string,
        start int32,
        startLine int32,
        startColumn int32,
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

        if !isDouble {
            // Single-quoted scalar: only escape is '' -> '.
            var unescapedTrailingWsCount = 0
            while i < text.Length {
                let ch = text[i]
                if ch == '\'' {
                    if i + 1 < text.Length && text[i + 1] == '\'' {
                        let _ = sb.Append('\'')
                        unescapedTrailingWsCount = 0
                        i += 2
                        continue
                    }
                    value = sb.ToString()
                    nextIndex = i + 1
                    isComplete = true
                    return true
                }
                if ch == '\n' {
                    // Discard literal line-end spaces/tabs before folding multiline single-quoted break.
                    if unescapedTrailingWsCount > 0 {
                        sb.Length -= unescapedTrailingWsCount
                        unescapedTrailingWsCount = 0
                    }
                    i += 1
                    var emptyLines = 0
                    while i < text.Length && (text[i] == ' ' || text[i] == '\t' || text[i] == '\n') {
                        if text[i] == '\n' {
                            emptyLines += 1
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
                if ch == ' ' || ch == '\t' {
                    unescapedTrailingWsCount += 1
                } else {
                    unescapedTrailingWsCount = 0
                }
                i += 1
            }
            return false
        }

        // Double-quoted scalar with full YAML 1.2 escape sequences.
        var unescapedTrailingWsCount = 0
        var lineNo = startLine
        var lineStartIndex = start - startColumn + 1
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
                    // Skip the escaped break itself, not the empty lines that follow it.
                    unescapedTrailingWsCount = 0
                    i += 2
                    lineNo += 1
                    lineStartIndex = i
                    while i < text.Length && (text[i] == ' ' || text[i] == '\t' || text[i] == '\n') {
                        if text[i] == '\n' {
                            let _ = sb.Append('\n')
                            lineNo += 1
                            lineStartIndex = i + 1
                        }
                        i += 1
                    }
                    continue
                }
                let decoded = DecodeDoubleQuoteEscape(text, i + 1, lineNo, i - lineStartIndex + 1, out let consumed)
                let _ = sb.Append(decoded)
                // Whitespace produced by explicit escapes (e.g. '\ ', '\t', '\u0020') must be preserved across folds.
                unescapedTrailingWsCount = 0
                i += 1 + consumed
                continue
            }
            if ch == '\n' {
                // Discard unescaped literal line-end spaces/tabs before folding multiline break.
                if unescapedTrailingWsCount > 0 {
                    sb.Length -= unescapedTrailingWsCount
                    unescapedTrailingWsCount = 0
                }
                lineNo += 1
                i += 1
                lineStartIndex = i
                var emptyLines = 0
                while i < text.Length && (text[i] == ' ' || text[i] == '\t' || text[i] == '\n') {
                    if text[i] == '\n' {
                        emptyLines += 1
                        lineNo += 1
                        lineStartIndex = i + 1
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
            if ch == ' ' || ch == '\t' {
                unescapedTrailingWsCount += 1
            } else {
                unescapedTrailingWsCount = 0
            }
            i += 1
        }
        return false
    }

    private func DecodeDoubleQuoteEscape(text string, escPos int32, lineNo int32, column int32, out consumed int32) string {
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
                throw YamlParseException("Incomplete '\\$esc' unicode escape in double-quoted string.", lineNo, column)
            }
            let hex = text.Substring(escPos + 1, hexLen)
            if !uint32.TryParse(hex, NumberStyles.AllowHexSpecifier, CultureInfo.InvariantCulture, out let codePoint) {
                throw YamlParseException("Invalid hex escape '\\$esc$hex' in double-quoted string.", lineNo, column)
            }
            if esc != 'x' && (codePoint > 0x10FFFFu || (codePoint >= 0xD800u && codePoint <= 0xDFFFu)) {
                throw YamlParseException("Invalid Unicode scalar value '\\$esc$hex' in double-quoted string.", lineNo, column)
            }
            consumed = 1 + hexLen
            if codePoint > 0xFFFFu {
                return char.ConvertFromUtf32(int32(codePoint))
            }
            return char(int32(codePoint)).ToString()
        }

        throw YamlParseException("Unsupported escape sequence '\\$esc' in double-quoted string.", lineNo, column)
    }

    private func TrySplitMappingEntry(
        raw string,
        startCol int32,
        lineNumber int32,
        recordProperties bool
    ) KeySplitResult {
        let notFound = KeySplitResult(false, "", "plain", nil, nil, -1, -1, -1)
        var pos = SkipSpaces(raw, startCol)
        if pos >= raw.Length || raw[pos] == '#' {
            return notFound
        }

        // Parse optional key properties (&anchor / !tag) without recording unless confirmed and requested.
        var keyAnchor string? = nil
        var keyTag string? = nil
        var anchorColumn = 0
        var tagColumn = 0
        while pos < raw.Length && (raw[pos] == '&' || raw[pos] == '!') {
            if raw[pos] == '&' {
                anchorColumn = pos + 1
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
                tagColumn = pos + 1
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

        if pos >= raw.Length || raw[pos] == '#' || raw[pos] == '[' || raw[pos] == '{' || IsExplicitKeyIndicatorAt(raw, pos) {
            return notFound
        }

        // Quoted mapping key: "key": value or 'key': value
        // Verify a syntactic quoted key separator before decoding escapes so multiline plain scalar
        // continuations containing quotes/backslashes (e.g. `"C:\path"`) do not fail speculative decoding.
        if raw[pos] == '"' || raw[pos] == '\'' {
            let isDouble = raw[pos] == '"'
            if !TryScanQuotedSpanEnd(raw, pos, isDouble, out let scannedAfterQuote) {
                return notFound
            }
            let colonPos = SkipSpaces(raw, scannedAfterQuote)
            if colonPos >= raw.Length || raw[colonPos] != ':' {
                return notFound
            }
            if colonPos + 1 < raw.Length && raw[colonPos + 1] != ' ' && raw[colonPos + 1] != '\t' {
                return notFound
            }
            if !TryParseQuotedStringFromText(raw, pos, lineNumber, pos + 1, isDouble, out let keyVal, out let afterQuote, out let complete) || !complete {
                return notFound
            }
            if afterQuote != scannedAfterQuote {
                return notFound
            }
            if recordProperties {
                if let a = keyAnchor { RecordAnchor(a, lineNumber, anchorColumn) }
                if let t = keyTag { RecordTag(t, lineNumber, tagColumn) }
            }
            return KeySplitResult(
                true,
                keyVal,
                if isDouble { "doubleQuoted" } else { "singleQuoted" },
                keyAnchor,
                keyTag,
                colonPos,
                SkipSpaces(raw, colonPos + 1),
                pos + 1
            )
        }

        // Plain mapping key (including valid empty keys such as `: !custom value`):
        // scan until ':' followed by space, tab, or EOL (stopping at inline comment ' #').
        var i = pos
        while i < raw.Length {
            let c = raw[i]
            if c == '#' && i > pos && (raw[i - 1] == ' ' || raw[i - 1] == '\t') {
                return notFound
            }
            if c == ':' && (i + 1 >= raw.Length || raw[i + 1] == ' ' || raw[i + 1] == '\t') {
                let keyText = raw.Substring(pos, i - pos).TrimEnd(' ', '\t')
                if recordProperties {
                    if let a = keyAnchor { RecordAnchor(a, lineNumber, anchorColumn) }
                    if let t = keyTag { RecordTag(t, lineNumber, tagColumn) }
                    if keyText.Length > 1 && keyText[0] == '*' {
                        RecordAlias(keyText.Substring(1), lineNumber, pos + 1)
                    }
                }
                return KeySplitResult(
                    true,
                    keyText,
                    "plain",
                    keyAnchor,
                    keyTag,
                    i,
                    SkipSpaces(raw, i + 1),
                    pos + 1
                )
            }
            i += 1
        }

        return notFound
    }

    private func TryScanQuotedSpanEnd(raw string, start int32, isDouble bool, out afterQuote int32) bool {
        afterQuote = start
        var i = start + 1
        if !isDouble {
            while i < raw.Length {
                if raw[i] == '\'' {
                    if i + 1 < raw.Length && raw[i + 1] == '\'' {
                        i += 2
                        continue
                    }
                    afterQuote = i + 1
                    return true
                }
                i += 1
            }
            return false
        }

        while i < raw.Length {
            let ch = raw[i]
            if ch == '\\' {
                if i + 1 >= raw.Length {
                    return false
                }
                i += 2
                continue
            }
            if ch == '"' {
                afterQuote = i + 1
                return true
            }
            i += 1
        }
        return false
    }

    // ---- Flow collection recursive-descent parser (supports multi-line [...] and {...}) ----

    private func ParseFlowValueStartingAt(startLine YamlSourceLine, startCol int32, depth int32) YamlNode {
        // Linear O(N) incremental scan across lines until flow brackets/braces balance.
        // Recognizes quote delimiters ONLY at scalar-token start so apostrophes/quotes inside plain scalars
        // (such as `[don't, stop]`) never trigger false quoted-string state.
        let flowBuf = StringBuilder()
        var chunk = startLine.Raw.Substring(startCol)
        let _ = flowBuf.Append(chunk)
        var bracketDepth = 0
        var inSingle = false
        var inDouble = false
        var atTokenStart = true
        var prevWasWs = true
        var justClosedQuote = false

        while true {
            var i = 0
            while i < chunk.Length {
                let ch = chunk[i]
                if inSingle {
                    if ch == '\'' {
                        if i + 1 < chunk.Length && chunk[i + 1] == '\'' {
                            i += 2
                            continue
                        }
                        inSingle = false
                        atTokenStart = false
                        prevWasWs = false
                        justClosedQuote = true
                    }
                    i += 1
                    continue
                }
                if inDouble {
                    if ch == '\\' {
                        i += 2
                        continue
                    }
                    if ch == '"' {
                        inDouble = false
                        atTokenStart = false
                        prevWasWs = false
                        justClosedQuote = true
                    }
                    i += 1
                    continue
                }
                if ch == '#' && prevWasWs {
                    // Comment runs to end of this physical line.
                    break
                }
                if ch == ' ' || ch == '\t' {
                    // Preserve atTokenStart and justClosedQuote across whitespace so internal spaces
                    // within plain scalars (e.g. `[rock 'n roll, stop]`) never start quoted strings.
                    prevWasWs = true
                    i += 1
                    continue
                }
                if ch == '\'' && atTokenStart {
                    inSingle = true
                    atTokenStart = false
                    prevWasWs = false
                    justClosedQuote = false
                    i += 1
                    continue
                }
                if ch == '"' && atTokenStart {
                    inDouble = true
                    atTokenStart = false
                    prevWasWs = false
                    justClosedQuote = false
                    i += 1
                    continue
                }
                if ch == '&' && atTokenStart {
                    // Node anchor property at a node boundary keeps the following node at token start.
                    i += 1
                    while i < chunk.Length && IsAnchorNameChar(chunk[i]) {
                        i += 1
                    }
                    prevWasWs = false
                    justClosedQuote = false
                    continue
                }
                if ch == '!' && atTokenStart {
                    // Node tag property at a node boundary keeps the following node at token start.
                    i += 1
                    if i < chunk.Length && chunk[i] == '<' {
                        i += 1
                        while i < chunk.Length && chunk[i] != '>' {
                            i += 1
                        }
                        if i < chunk.Length {
                            i += 1
                        }
                    } else {
                        while i < chunk.Length && IsTagChar(chunk[i]) {
                            i += 1
                        }
                    }
                    prevWasWs = false
                    justClosedQuote = false
                    continue
                }
                if ch == '?' && atTokenStart && IsFlowExplicitKeyIndicatorAt(chunk, i) {
                    // Explicit key indicator at a node boundary keeps the following key at token start
                    // so balanced scanning finishes before ParseFlowSequence/ParseFlowMapping rejects it.
                    prevWasWs = false
                    justClosedQuote = false
                    i += 1
                    continue
                }
                if ch == '[' || ch == '{' {
                    bracketDepth += 1
                    atTokenStart = true
                    prevWasWs = false
                    justClosedQuote = false
                    i += 1
                    continue
                }
                if ch == ']' || ch == '}' {
                    bracketDepth -= 1
                    atTokenStart = false
                    prevWasWs = false
                    justClosedQuote = false
                    i += 1
                    if bracketDepth == 0 {
                        break
                    }
                    continue
                }
                if ch == ',' {
                    atTokenStart = true
                    prevWasWs = false
                    justClosedQuote = false
                    i += 1
                    continue
                }
                if ch == ':' {
                    let nextIsSeparator = i + 1 >= chunk.Length || IsFlowColonFollowChar(chunk[i + 1])
                    atTokenStart = justClosedQuote || nextIsSeparator
                    prevWasWs = false
                    justClosedQuote = false
                    i += 1
                    continue
                }
                atTokenStart = false
                prevWasWs = false
                justClosedQuote = false
                i += 1
            }

            if bracketDepth == 0 {
                break
            }
            if lineIndex >= lines.Length || IsAtDocumentBoundary() {
                throw YamlParseException("Unterminated flow collection starting at line ${startLine.Number}.", startLine.Number, startCol + 1)
            }
            let nextLine = lines[lineIndex]
            lineIndex += 1
            chunk = nextLine.Raw
            let _ = flowBuf.Append('\n')
            let _ = flowBuf.Append(chunk)
            if !inSingle && !inDouble {
                prevWasWs = true
            }
        }

        let fullText = flowBuf.ToString()
        let flow = FlowCursor(fullText, startLine.Number, startCol + 1)
        let node = ParseFlowNode(flow, depth)
        flow.SkipWhitespaceAndComments()
        if !flow.AtEnd {
            throw YamlParseException("Unexpected trailing tokens after flow collection.", flow.Line, flow.Column)
        }
        return node
    }

    private func ParseFlowNode(cursor FlowCursor, depth int32) YamlNode {
        cursor.SkipWhitespaceAndComments()
        EnsureDepth(depth, cursor.Line)

        let props = ParseFlowProperties(cursor)
        cursor.SkipWhitespaceAndComments()

        if cursor.AtEnd {
            let empty = CreateNode(cursor.Line, cursor.Column)
            empty.Kind = "scalar"
            empty.Style = "plain"
            empty.Value = ""
            empty.IsNull = true
            return ApplyProperties(empty, props.Anchor, props.Tag)
        }

        let ch = cursor.Peek()
        if IsFlowExplicitKeyIndicatorAt(cursor.Text, cursor.Index) {
            throw YamlParseException("Explicit mapping key indicator ('?') is not supported.", cursor.Line, cursor.Column)
        }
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
                throw YamlParseException("Aliases cannot carry anchors or tags.", cursor.Line, cursor.Column)
            }
            let aliasLine = cursor.Line
            let aliasColumn = cursor.Column
            cursor.Advance()
            let start = cursor.Index
            while !cursor.AtEnd && IsAnchorNameChar(cursor.Peek()) {
                cursor.Advance()
            }
            let name = cursor.Slice(start, cursor.Index - start)
            if name.Length == 0 {
                throw YamlParseException("Alias '*' must be followed by a non-empty anchor name.", aliasLine, aliasColumn)
            }
            RecordAlias(name, aliasLine, aliasColumn)
            let aliasNode = CreateNode(aliasLine, aliasColumn)
            aliasNode.Kind = "alias"
            aliasNode.AliasName = name
            return aliasNode
        }
        if ch == '"' || ch == '\'' {
            let qLine = cursor.Line
            let qColumn = cursor.Column
            let isDouble = ch == '"'
            if !TryParseQuotedStringFromText(cursor.Text, cursor.Index, qLine, qColumn, isDouble, out let val, out let nextIdx, out let complete) || !complete {
                throw YamlParseException("Unterminated quoted string in flow collection.", qLine, qColumn)
            }
            cursor.AdvanceTo(nextIdx)
            CountScalarBytes(val, qLine)
            let node = CreateNode(qLine, qColumn)
            node.Kind = "scalar"
            node.Style = if isDouble { "doubleQuoted" } else { "singleQuoted" }
            node.Value = val
            return ApplyProperties(node, props.Anchor, props.Tag)
        }

        let scalarLine = cursor.Line
        let scalarColumn = cursor.Column
        let plainVal = ReadFlowPlainScalar(cursor, false)
        CountScalarBytes(plainVal, scalarLine)
        let node = CreateNode(scalarLine, scalarColumn)
        node.Kind = "scalar"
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
                let column = cursor.Column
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
                RecordAnchor(name, lineNo, column)
                continue
            }
            if ch == '!' {
                let lineNo = cursor.Line
                let column = cursor.Column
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
                RecordTag(tagText, lineNo, column)
                continue
            }
            break
        }

        return NodeProperties(anchor, anchorLine, tag, tagLine, cursor.Index)
    }

    private func ParseFlowSequence(cursor FlowCursor, depth int32) YamlNode {
        let startLine = cursor.Line
        let startColumn = cursor.Column
        cursor.Advance() // '['
        let items = List[YamlNode]()

        while true {
            cursor.SkipWhitespaceAndComments()
            if cursor.AtEnd {
                throw YamlParseException("Unterminated flow sequence '['.", startLine, startColumn)
            }
            if cursor.Peek() == ']' {
                cursor.Advance()
                break
            }
            if cursor.Peek() == ',' {
                throw YamlParseException("Missing flow sequence item.", cursor.Line, cursor.Column)
            }
            if IsFlowExplicitKeyIndicatorAt(cursor.Text, cursor.Index) {
                throw YamlParseException("Explicit mapping key indicator ('?') is not supported.", cursor.Line, cursor.Column)
            }
            if IsSinglePairFlowMapping(cursor) {
                items.Add(ParseSinglePairFlowMappingItem(cursor, depth + 1))
            } else {
                items.Add(ParseFlowNode(cursor, depth))
            }
            cursor.SkipWhitespaceAndComments()
            if cursor.AtEnd {
                throw YamlParseException("Unterminated flow sequence '['.", startLine, startColumn)
            }
            if cursor.Peek() == ',' {
                cursor.Advance()
                continue
            }
            if cursor.Peek() == ']' {
                cursor.Advance()
                break
            }
            throw YamlParseException("Expected ',' or ']' in flow sequence, got '${cursor.Peek()}'.", cursor.Line, cursor.Column)
        }

        let seq = CreateNode(startLine, startColumn)
        seq.Kind = "sequence"
        seq.Items = items
        return seq
    }

    private func IsSinglePairFlowMapping(cursor FlowCursor) bool {
        let text = cursor.Text
        var idx = SkipFlowWsAndCommentsInText(text, cursor.Index)
        if idx >= text.Length {
            return false
        }

        // Skip optional leading node properties (&anchor / !tag) on the candidate key.
        while idx < text.Length && (text[idx] == '&' || text[idx] == '!') {
            if text[idx] == '&' {
                idx += 1
                while idx < text.Length && IsAnchorNameChar(text[idx]) {
                    idx += 1
                }
            } else {
                idx += 1
                if idx < text.Length && text[idx] == '<' {
                    idx += 1
                    while idx < text.Length && text[idx] != '>' {
                        idx += 1
                    }
                    if idx >= text.Length {
                        return false
                    }
                    idx += 1
                } else {
                    while idx < text.Length && IsTagChar(text[idx]) {
                        idx += 1
                    }
                }
            }
            idx = SkipFlowWsAndCommentsInText(text, idx)
        }

        if idx >= text.Length {
            return false
        }
        let first = text[idx]
        if first == '[' || first == '{' || first == ']' || first == '}' || first == ',' {
            return false
        }

        // Quoted key followed by ':'
        if first == '"' || first == '\'' {
            let isDouble = first == '"'
            idx += 1
            while idx < text.Length {
                let c = text[idx]
                if isDouble {
                    if c == '\\' {
                        idx += 2
                        continue
                    }
                    if c == '"' {
                        idx += 1
                        break
                    }
                } else {
                    if c == '\'' {
                        if idx + 1 < text.Length && text[idx + 1] == '\'' {
                            idx += 2
                            continue
                        }
                        idx += 1
                        break
                    }
                }
                idx += 1
            }
            idx = SkipFlowWsAndCommentsInText(text, idx)
            return idx < text.Length && text[idx] == ':'
        }

        // Plain key (or *alias key) followed by ':' + (whitespace | ',' | '[' | ']' | '{' | '}' | EOF)
        let keyStart = idx
        while idx < text.Length {
            let c = text[idx]
            if c == ',' || c == ']' || c == '}' || c == '[' || c == '{' {
                return false
            }
            if c == '#' && (idx == keyStart || text[idx - 1] == ' ' || text[idx - 1] == '\t' || text[idx - 1] == '\n') {
                while idx < text.Length && text[idx] != '\n' {
                    idx += 1
                }
                continue
            }
            if c == ':' {
                if idx + 1 >= text.Length {
                    return true
                }
                if IsFlowColonFollowChar(text[idx + 1]) {
                    return true
                }
            }
            idx += 1
        }
        return false
    }

    private func SkipFlowWsAndCommentsInText(text string, start int32) int32 {
        var i = start
        while i < text.Length {
            let c = text[i]
            if c == ' ' || c == '\t' || c == '\n' {
                i += 1
                continue
            }
            if c == '#' {
                while i < text.Length && text[i] != '\n' {
                    i += 1
                }
                continue
            }
            break
        }
        return i
    }

    private func ParseSinglePairFlowMappingItem(cursor FlowCursor, depth int32) YamlNode {
        EnsureDepth(depth, cursor.Line)
        let keyProps = ParseFlowProperties(cursor)
        cursor.SkipWhitespaceAndComments()
        let keyLine = cursor.Line
        let keyColumn = cursor.Column
        var keyText = ""
        var keyStyle = "plain"

        if !cursor.AtEnd && (cursor.Peek() == '"' || cursor.Peek() == '\'') {
            let isDouble = cursor.Peek() == '"'
            if !TryParseQuotedStringFromText(cursor.Text, cursor.Index, keyLine, keyColumn, isDouble, out let qVal, out let nextIdx, out let complete) || !complete {
                throw YamlParseException("Unterminated quoted key in flow sequence mapping pair.", keyLine)
            }
            cursor.AdvanceTo(nextIdx)
            keyText = qVal
            keyStyle = if isDouble { "doubleQuoted" } else { "singleQuoted" }
        } else {
            keyText = ReadFlowPlainScalar(cursor, true)
            keyStyle = "plain"
            if keyText.Length > 1 && keyText[0] == '*' {
                RecordAlias(keyText.Substring(1), keyLine, keyColumn)
            }
        }

        cursor.SkipWhitespaceAndComments()
        if cursor.AtEnd || cursor.Peek() != ':' {
            throw YamlParseException("Expected ':' in flow sequence mapping pair.", cursor.Line)
        }
        cursor.Advance()
        cursor.SkipWhitespaceAndComments()

        var valNode YamlNode
        if cursor.AtEnd || cursor.Peek() == ',' || cursor.Peek() == ']' {
            let empty = CreateNode(cursor.Line, cursor.Column)
            empty.Kind = "scalar"
            empty.Style = "plain"
            empty.Value = ""
            empty.IsNull = true
            valNode = empty
        } else {
            valNode = ParseFlowNode(cursor, depth)
        }

        let entry = CreateMappingEntry(keyText, keyLine, keyColumn, valNode)
        entry.KeyStyle = keyStyle
        entry.KeyAnchor = keyProps.Anchor
        entry.KeyTag = keyProps.Tag

        let entries = List[YamlMappingEntry]()
        entries.Add(entry)
        let mapping = CreateNode(keyLine, keyColumn)
        mapping.Kind = "mapping"
        mapping.Entries = entries
        return mapping
    }

    private func ParseFlowMapping(cursor FlowCursor, depth int32) YamlNode {
        let startLine = cursor.Line
        let startColumn = cursor.Column
        cursor.Advance() // '{'
        let entries = List[YamlMappingEntry]()

        while true {
            cursor.SkipWhitespaceAndComments()
            if cursor.AtEnd {
                throw YamlParseException("Unterminated flow mapping '{'.", startLine, startColumn)
            }
            if cursor.Peek() == '}' {
                cursor.Advance()
                break
            }
            if cursor.Peek() == ',' {
                throw YamlParseException("Missing flow mapping entry.", cursor.Line, cursor.Column)
            }
            if IsFlowExplicitKeyIndicatorAt(cursor.Text, cursor.Index) {
                throw YamlParseException("Explicit mapping key indicator ('?') is not supported.", cursor.Line, cursor.Column)
            }

            let keyProps = ParseFlowProperties(cursor)
            cursor.SkipWhitespaceAndComments()
            if !cursor.AtEnd && IsFlowExplicitKeyIndicatorAt(cursor.Text, cursor.Index) {
                throw YamlParseException("Explicit mapping key indicator ('?') is not supported.", cursor.Line, cursor.Column)
            }
            let keyLine = cursor.Line
            let keyColumn = cursor.Column
            var keyText = ""
            var keyStyle = "plain"

            if !cursor.AtEnd && (cursor.Peek() == '"' || cursor.Peek() == '\'') {
                let isDouble = cursor.Peek() == '"'
                if !TryParseQuotedStringFromText(cursor.Text, cursor.Index, keyLine, keyColumn, isDouble, out let qVal, out let nextIdx, out let complete) || !complete {
                    throw YamlParseException("Unterminated quoted key in flow mapping.", keyLine)
                }
                cursor.AdvanceTo(nextIdx)
                keyText = qVal
                keyStyle = if isDouble { "doubleQuoted" } else { "singleQuoted" }
            } else {
                keyText = ReadFlowPlainScalar(cursor, true)
                keyStyle = "plain"
                if keyText.Length > 1 && keyText[0] == '*' {
                    RecordAlias(keyText.Substring(1), keyLine, keyColumn)
                }
            }

            cursor.SkipWhitespaceAndComments()
            var valNode YamlNode
            if !cursor.AtEnd && cursor.Peek() == ':' {
                cursor.Advance()
                cursor.SkipWhitespaceAndComments()
                if cursor.AtEnd || cursor.Peek() == ',' || cursor.Peek() == '}' {
                    let empty = CreateNode(cursor.Line, cursor.Column)
                    empty.Kind = "scalar"
                    empty.Style = "plain"
                    empty.Value = ""
                    empty.IsNull = true
                    valNode = empty
                } else {
                    valNode = ParseFlowNode(cursor, depth)
                }
            } else {
                let empty = CreateNode(cursor.Line, cursor.Column)
                empty.Kind = "scalar"
                empty.Style = "plain"
                empty.Value = ""
                empty.IsNull = true
                valNode = empty
            }

            let entry = CreateMappingEntry(keyText, keyLine, keyColumn, valNode)
            entry.KeyStyle = keyStyle
            entry.KeyAnchor = keyProps.Anchor
            entry.KeyTag = keyProps.Tag
            entries.Add(entry)

            cursor.SkipWhitespaceAndComments()
            if cursor.AtEnd {
                throw YamlParseException("Unterminated flow mapping '{'.", startLine, startColumn)
            }
            if cursor.Peek() == ',' {
                cursor.Advance()
                continue
            }
            if cursor.Peek() == '}' {
                cursor.Advance()
                break
            }
            throw YamlParseException("Expected ',' or '}' in flow mapping, got '${cursor.Peek()}'.", cursor.Line, cursor.Column)
        }

        let mapping = CreateNode(startLine, startColumn)
        mapping.Kind = "mapping"
        mapping.Entries = entries
        return mapping
    }

    private func ReadFlowPlainScalar(cursor FlowCursor, stopAtColon bool) string {
        // Preserve intra-line whitespace verbatim (e.g. `{my  key: a, my key: b}`)
        // while trimming leading/trailing line whitespace and folding multiline breaks per YAML 1.2.
        let sb = StringBuilder()
        let pendingInlineWs = StringBuilder()
        var sawNewline = false
        var blankLines = 0

        while !cursor.AtEnd {
            let ch = cursor.Peek()
            if ch == ',' || ch == ']' || ch == '}' || ch == '[' || ch == '{' {
                break
            }
            if ch == ':' {
                let nextIdx = cursor.Index + 1
                if nextIdx >= cursor.Text.Length || IsFlowColonFollowChar(cursor.Text[nextIdx]) {
                    if stopAtColon {
                        break
                    }
                    throw YamlParseException("Mapping separator in a plain scalar.", cursor.Line, cursor.Column)
                }
            }
            if ch == '#' && (sb.Length == 0 || pendingInlineWs.Length > 0 || sawNewline) {
                break
            }
            if ch == ' ' || ch == '\t' {
                if sb.Length > 0 && !sawNewline {
                    let _ = pendingInlineWs.Append(ch)
                }
                cursor.Advance()
                continue
            }
            if ch == '\n' {
                if sb.Length > 0 {
                    let _ = pendingInlineWs.Clear()
                    if sawNewline {
                        blankLines += 1
                    } else {
                        sawNewline = true
                    }
                }
                cursor.Advance()
                continue
            }

            if sawNewline {
                if blankLines == 0 {
                    let _ = sb.Append(' ')
                } else {
                    for _ in 0 ... blankLines {
                        let _ = sb.Append('\n')
                    }
                }
                sawNewline = false
                blankLines = 0
                let _ = pendingInlineWs.Clear()
            } else if pendingInlineWs.Length > 0 {
                let _ = sb.Append(pendingInlineWs.ToString())
                let _ = pendingInlineWs.Clear()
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
        public var Column int32

        public init(text string, startLine int32, startColumn int32) {
            Text = text
            Line = startLine
            Column = startColumn
        }

        public prop AtEnd bool -> Index >= Text.Length

        public func Peek() char -> Text[Index]

        public func Advance() {
            if Index < Text.Length {
                if Text[Index] == '\n' {
                    Line += 1
                    Column = 1
                } else {
                    Column += 1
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
