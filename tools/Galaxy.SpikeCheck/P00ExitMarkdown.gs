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
    private let pipeline MarkdownPipeline = MarkdownPipelineBuilder().UsePipeTables().Build()
    private let blockedId Regex = Regex("(?<![A-Za-z0-9])P[0-9]{2}(?:\\.[0-9]+)?(?![A-Za-z0-9]|\\.[0-9])", RegexOptions.IgnoreCase)
    private let htmlTagOrComment Regex = Regex("<!--|</?[A-Za-z](?:[^<>\"']|\"[^\"]*\"|'[^']*')*>")

    internal func Parse(markdown string, lineCount int32, blockedNames []string, ids HashSet[string]) ([]string, []MarkdownTable) {
        let lines = [lineCount]string
        Array.Fill(lines, "")
        let tables = List[MarkdownTable]()
        let _ = VisitBlocks(Markdown.Parse(markdown, pipeline), markdown, -1, false, "", lines, tables, blockedNames, ids)
        return (lines, tables.ToArray())
    }

    private func VisitBlocks(
        blocks ContainerBlock, markdown string, inheritedCommentEnd int32,
        inheritedSection bool, inheritedHeading string, lines []string,
        tables List[MarkdownTable], blockedNames []string, ids HashSet[string]
    ) int32 {
        var sectionLevel = 0
        var headingText = inheritedHeading
        var commentEnd = inheritedCommentEnd
        for block in blocks {
            if block.Span.Start <= commentEnd && (!(block is ContainerBlock) || block is Table) {
                continue
            }
            switch block {
                case html is HtmlBlock: commentEnd = ExtendHtmlComment(html, markdown, commentEnd)
                case heading is HeadingBlock: {
                    let text = InlineText(heading.Inline, false)
                    if sectionLevel != 0 && heading.Level <= sectionLevel {
                        sectionLevel = 0
                    }
                    if inheritedSection || sectionLevel != 0 {
                        AddBlockedIds(text, ids)
                    }
                    if sectionLevel == 0 && IsBlockedName(text, blockedNames) {
                        sectionLevel = heading.Level
                    }
                    headingText = String('#', heading.Level) + " " + text
                    lines[heading.Line] = headingText
                }
                case paragraph is ParagraphBlock: {
                    let text = InlineText(paragraph.Inline, false)
                    if inheritedSection || sectionLevel != 0 {
                        AddBlockedIds(text, ids)
                    } else {
                        let parts = text.Split('\n')
                        for idx in 0 ... parts.Length {
                            let colon = parts[idx].IndexOf(':')
                            if colon >= 0 && IsBlockedName(parts[idx].Substring(0, colon), blockedNames) {
                                AddBlockedIds(parts[idx].Substring(colon + 1), ids)
                                for next in idx + 1 ... parts.Length {
                                    AddBlockedIds(parts[next], ids)
                                }
                                break
                            }
                        }
                    }
                    // The shared metadata and gap validators still consume line-oriented input.
                    let legacyLines = InlineText(paragraph.Inline, true).Split('\n')
                    if paragraph.Parent is ListItemBlock {
                        legacyLines[0] = "- " + legacyLines[0]
                    }
                    for idx in 0 ... Math.Min(legacyLines.Length, lines.Length - paragraph.Line) {
                        lines[paragraph.Line + idx] = legacyLines[idx]
                    }
                }
                case table is Table:
                    tables.Add(ReadTable(table, headingText, inheritedSection || sectionLevel != 0, ids))
                case container is ContainerBlock:
                    commentEnd = VisitBlocks(container, markdown, commentEnd, inheritedSection || sectionLevel != 0, headingText, lines, tables, blockedNames, ids)
            }
        }
        return commentEnd
    }

    private func ExtendHtmlComment(html HtmlBlock, markdown string, previousEnd int32) int32 {
        // A raw HTML block such as <div><!-- can end at a blank Markdown line while
        // its HTML comment is still open. Only inspect openers inside raw HTML nodes.
        if html.Type != HtmlBlockType.InterruptingBlock && html.Type != HtmlBlockType.NonInterruptingBlock {
            return previousEnd
        }
        var start = html.Span.Start
        while start <= html.Span.End {
            let token = htmlTagOrComment.Match(markdown, start, html.Span.End - start + 1)
            if !token.Success {
                break
            }
            start = token.Index + token.Length
            if token.Value == "<!--" {
                let end = markdown.IndexOf("-->", start, StringComparison.Ordinal)
                if end < 0 {
                    return markdown.Length
                }
                start = end + 3
                if start > html.Span.End + 1 {
                    return start - 1
                }
            }
        }
        return previousEnd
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
        return names.Contains(text.Trim().TrimEnd(':').TrimEnd(), StringComparer.OrdinalIgnoreCase)
    }

    private func AddBlockedIds(text string, ids HashSet[string]) {
        for match in blockedId.Matches(text) {
            let _ = ids.Add(match.Value.ToUpperInvariant())
        }
    }

    private func InlineText(inline ContainerInline?, includeUrls bool) string {
        let text = StringBuilder()
        if inline != nil {
            AppendChildren(inline, includeUrls, text)
        }
        return text.ToString()
    }

    private func AppendChildren(container ContainerInline, includeUrls bool, text StringBuilder) {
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
                    let _ = text.Append('\n')
                }
                case link is LinkInline: {
                    if !link.IsImage {
                        AppendChildren(link, includeUrls, text)
                        if includeUrls && !string.IsNullOrEmpty(link.Url) {
                            let _ = text.Append(' ').Append(link.Url).Append(' ')
                        }
                    }
                }
                case auto is AutolinkInline: {
                    if includeUrls {
                        let _ = text.Append(auto.Url)
                    }
                }
                case nested is ContainerInline:
                    AppendChildren(nested, includeUrls, text)
            }
            child = child.NextSibling
        }
    }
}
