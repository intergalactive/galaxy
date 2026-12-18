package Galaxy.Tools.SpikeCheck

import Markdig
import Markdig.Extensions.Tables
import Markdig.Syntax
import Markdig.Syntax.Inlines
import System
import System.Collections.Generic
import System.Linq
import System.Text
import System.Text.RegularExpressions

internal shared class P00ExitMarkdown {
    private let pipeline MarkdownPipeline = MarkdownPipelineBuilder().UsePipeTables().UsePreciseSourceLocation().Build()
    private let blockedId Regex = Regex("(?<![A-Za-z0-9])P[0-9]{2}(?:\\.[0-9]+)?(?![A-Za-z0-9]|\\.[0-9])", RegexOptions.IgnoreCase)
    private let whitespace Regex = Regex("\\s+")

    internal func Parse(
        markdown string, sourceName string, lineCount int32, blockedNames []string, ids HashSet[string],
        errors List[string]
    ) ([]string, []MarkdownTable, [](int32, string)) {
        let document = Markdown.Parse(markdown, pipeline)
        for node in document.Descendants() {
            if node is HtmlBlock || node is HtmlInline {
                errors.Add("$sourceName:${node.Line + 1}: raw HTML (including HTML comments) is not allowed in P00 exit verdicts.")
                return (Array.Empty[string](), Array.Empty[MarkdownTable](), Array.Empty[(int32, string)]())
            }
        }
        let lines = [lineCount]string
        Array.Fill(lines, "")
        let tables = List[MarkdownTable]()
        let gapItems = List[(int32, string)]()
        // Preserve line starts, but treat whitespace within the finite set of labels as a single space.
        let labels = string.Join("|", blockedNames.Select(name -> Regex.Escape(name).Replace("\\ ", "\\s+")))
        let field = Regex("^[^\\S\\n]*(?:$labels)\\s*:",
            RegexOptions.IgnoreCase | RegexOptions.CultureInvariant | RegexOptions.Multiline | RegexOptions.NonBacktracking)
        VisitBlocks(document, false, "", lines, tables, gapItems, blockedNames, field, ids)
        return (lines, tables.ToArray(), gapItems.ToArray())
    }

    private func VisitBlocks(
        blocks ContainerBlock, inheritedScope bool, inheritedHeading string, lines []string,
        tables List[MarkdownTable], gapItems List[(int32, string)], blockedNames []string, blockedField Regex, ids HashSet[string]
    ) {
        var sectionLevel = 0
        var headingText = inheritedHeading
        let inBlockerItem = inheritedScope ||
            (blocks is ListItemBlock && blocks.OfType[ParagraphBlock]().Any(p -> blockedField.IsMatch(InlineText(p.Inline, false, true))))
        if blocks is ListItemBlock && VerdictValidator.IsGsharpGapHeading(inheritedHeading) {
            let parts = List[string]()
            CollectGapParagraphs(blocks, parts)
            gapItems.Add((blocks.Line + 1, string.Join(" ", parts)))
        }
        for block in blocks {
            switch block {
                case heading is HeadingBlock: {
                    let text = InlineText(heading.Inline, false)
                    if sectionLevel != 0 && heading.Level <= sectionLevel {
                        sectionLevel = 0
                    }
                    if inBlockerItem || sectionLevel != 0 {
                        AddBlockedIds(text, ids)
                    }
                    if sectionLevel == 0 && IsBlockedName(text, blockedNames) {
                        sectionLevel = heading.Level
                    }
                    headingText = String('#', heading.Level) + " " + text
                    lines[heading.Line] = headingText
                }
                case paragraph is ParagraphBlock: {
                    if inBlockerItem || sectionLevel != 0 {
                        AddBlockedIds(InlineText(paragraph.Inline, false), ids)
                    } else {
                        let text = InlineText(paragraph.Inline, false, true)
                        let field = blockedField.Match(text)
                        if field.Success {
                            AddBlockedIds(NormalizeWhitespace(text.Substring(field.Index + field.Length)), ids)
                        }
                    }
                    // The shared metadata validators still consume line-oriented input.
                    let legacyLines = InlineText(paragraph.Inline, true, true).Split('\n')
                    for idx in 0 ... Math.Min(legacyLines.Length, lines.Length - paragraph.Line) {
                        lines[paragraph.Line + idx] = legacyLines[idx]
                    }
                }
                case table is Table:
                    tables.Add(ReadTable(table, headingText, inBlockerItem || sectionLevel != 0, ids))
                case container is ContainerBlock:
                    VisitBlocks(container, inBlockerItem || sectionLevel != 0, headingText, lines, tables, gapItems, blockedNames, blockedField, ids)
            }
        }
    }

    private func CollectGapParagraphs(blocks ContainerBlock, parts List[string]) {
        for block in blocks {
            if let paragraph = block as ParagraphBlock {
                let text = InlineText(paragraph.Inline, true)
                if text.Length > 0 {
                    parts.Add(text)
                }
            } else if let quote = block as QuoteBlock {
                CollectGapParagraphs(quote, parts)
            }
        }
    }

    private func ReadTable(table Table, heading string, inSection bool, ids HashSet[string]) MarkdownTable {
        var headers = Array.Empty[string]()
        let rows = List[(int32, []string)]()
        for rowBlock in table {
            if let row = rowBlock as TableRow {
                let cells = List[string]()
                for cellBlock in row {
                    if let cell = cellBlock as TableCell {
                        var cellText = ""
                        if cell.Count > 0 {
                            if let paragraph = cell[0] as ParagraphBlock {
                                cellText = InlineText(paragraph.Inline, false)
                                if inSection {
                                    AddBlockedIds(cellText, ids)
                                }
                                let label = if cells.Count < headers.Length { headers[cells.Count].Trim() } else { "" }
                                if !row.IsHeader && ![]string{"rid", "target", "target rid", "verdict", "status", "result"}.Contains(label, StringComparer.OrdinalIgnoreCase) {
                                    cellText = InlineText(paragraph.Inline, true)
                                }
                            }
                        }
                        cells.Add(cellText)
                    }
                }
                if row.IsHeader {
                    headers = cells.ToArray()
                } else {
                    rows.Add((row.Line + 1, cells.ToArray()))
                }
            }
        }
        return MarkdownTable(heading, table.Line + 1, headers, rows.ToArray())
    }

    private func IsBlockedName(text string, names []string) bool {
        return names.Contains(NormalizeWhitespace(text).TrimEnd(':').TrimEnd(), StringComparer.OrdinalIgnoreCase)
    }

    private func NormalizeWhitespace(text string) string {
        return whitespace.Replace(text, " ").Trim()
    }

    private func AddBlockedIds(text string, ids HashSet[string]) {
        for match in blockedId.Matches(text) {
            let _ = ids.Add(match.Value.ToUpperInvariant())
        }
    }

    private func InlineText(inline ContainerInline?, includeUrls bool, preserveBreaks bool = false) string {
        let text = StringBuilder()
        if inline != nil {
            AppendChildren(inline, includeUrls, preserveBreaks, text)
        }
        return if preserveBreaks { text.ToString() } else { NormalizeWhitespace(text.ToString()) }
    }

    private func AppendChildren(container ContainerInline, includeUrls bool, preserveBreaks bool, text StringBuilder) {
        var child = container.FirstChild
        while child != nil {
            switch child {
                case literal is LiteralInline: {
                    let _ = text.Append(literal.Content.ToString())
                }
                case code is CodeInline: {
                    let _ = text.Append(code.Content)
                }
                case entity is HtmlEntityInline: {
                    let _ = text.Append(entity.Transcoded.ToString())
                }
                case _ is LineBreakInline: {
                    let _ = text.Append(if preserveBreaks { '\n' } else { ' ' })
                }
                case link is LinkInline: {
                    if !link.IsImage {
                        AppendChildren(link, includeUrls, preserveBreaks, text)
                        if includeUrls && !string.IsNullOrEmpty(link.Url) {
                            let _ = text.Append(' ').Append(link.Url).Append(' ')
                        }
                    }
                }
                case auto is AutolinkInline: {
                    let _ = text.Append(auto.Url)
                }
                case nested is ContainerInline:
                    AppendChildren(nested, includeUrls, preserveBreaks, text)
            }
            child = child.NextSibling
        }
    }
}
