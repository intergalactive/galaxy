package Galaxy.Tools.SpikeCheck

import System
import System.Collections.Generic
import System.IO
import System.Linq

public shared class RunnerRecordParser {
    public func ParseFile(path string) RunnerRecord {
        if !File.Exists(path) {
            return RunnerRecord(
                Dictionary[string, RunnerEntry](StringComparer.Ordinal),
                []string{"Runner record file does not exist: '$path'."}
            )
        }
        let content = File.ReadAllText(path)
        return ParseMarkdown(content, path)
    }

    public func ParseMarkdown(markdown string, sourceName string) RunnerRecord {
        let errors = List[string]()
        let entries = Dictionary[string, RunnerEntry](StringComparer.Ordinal)

        let normalized = markdown.Replace("\r\n", "\n").Replace('\r', '\n')
        let lines = normalized.Split('\n')
        let fencedMask = SpikeCheckConstants.BuildFencedLineMask(lines)

        var foundTable = false
        var i = 0
        while i + 1 < lines.Length {
            if fencedMask[i] || fencedMask[i + 1] {
                i += 1
                continue
            }
            let headerLine = lines[i].Trim()
            let sepLine = lines[i + 1].Trim()

            if SpikeCheckConstants.ContainsUnescapedPipe(headerLine) &&
               SpikeCheckConstants.ContainsUnescapedPipe(sepLine) {
                let headers = SpikeCheckConstants.SplitMarkdownTableRow(headerLine)
                let sepCells = SpikeCheckConstants.SplitMarkdownTableRow(sepLine)
                if headers.Length == sepCells.Length && SpikeCheckConstants.IsMarkdownTableSeparator(sepCells) {
                    let ridIdx = FindColumnIndex(headers, []string{"rid", "target", "target rid"})
                    let modeIdx = FindColumnIndex(headers, []string{"mode", "runner mode"})
                    if ridIdx >= 0 && modeIdx >= 0 {
                        foundTable = true
                        let runnerIdx = FindColumnIndex(headers, []string{"runner", "hosted runner", "runner label"})
                        let subIdx = FindColumnIndex(headers, []string{"substitute host", "substitute", "host"})
                        let notesIdx = FindColumnIndex(headers, []string{"notes", "reason", "details"})

                        var rowIdx = i + 2
                        while rowIdx < lines.Length {
                            if fencedMask[rowIdx] {
                                break
                            }
                            let rowLine = lines[rowIdx].Trim()
                            if rowLine.Length == 0 || !SpikeCheckConstants.ContainsUnescapedPipe(rowLine) {
                                break
                            }
                            let cells = SpikeCheckConstants.SplitMarkdownTableRow(rowLine)
                            if cells.Length <= ridIdx || cells.Length <= modeIdx {
                                errors.Add("$sourceName:${rowIdx + 1}: malformed target matrix row.")
                                rowIdx += 1
                                continue
                            }

                            let rid = SpikeCheckConstants.CleanCell(cells[ridIdx])
                            let mode = SpikeCheckConstants.CleanCell(cells[modeIdx]).ToLowerInvariant()
                            let runner = if runnerIdx >= 0 && runnerIdx < cells.Length { SpikeCheckConstants.CleanCell(cells[runnerIdx]) } else { "" }
                            let substitute = if subIdx >= 0 && subIdx < cells.Length { SpikeCheckConstants.CleanCell(cells[subIdx]) } else { "" }
                            let notes = if notesIdx >= 0 && notesIdx < cells.Length { cells[notesIdx].Trim() } else { "" }

                            if !SpikeCheckConstants.IsKnownRid(rid) {
                                errors.Add("$sourceName:${rowIdx + 1}: unknown target RID '$rid'.")
                            } else if entries.ContainsKey(rid) {
                                errors.Add("$sourceName:${rowIdx + 1}: duplicate target RID '$rid'.")
                            }

                            if mode != "native" && mode != "cross-build-only" {
                                errors.Add("$sourceName:${rowIdx + 1}: target '$rid' has invalid runner mode '$mode' (expected 'native' or 'cross-build-only').")
                            }

                            if mode == "native" && SpikeCheckConstants.IsPlaceholder(runner) {
                                errors.Add("$sourceName:${rowIdx + 1}: native target '$rid' must declare a runner label.")
                            }

                            if mode == "cross-build-only" {
                                if SpikeCheckConstants.IsPlaceholder(substitute) {
                                    errors.Add("$sourceName:${rowIdx + 1}: cross-build-only target '$rid' must name a substitute host.")
                                }
                                if SpikeCheckConstants.IsPlaceholder(notes) {
                                    errors.Add("$sourceName:${rowIdx + 1}: cross-build-only target '$rid' must record a reason in Notes.")
                                }
                            }

                            if SpikeCheckConstants.IsKnownRid(rid) && !entries.ContainsKey(rid) {
                                entries[rid] = RunnerEntry(rid, mode, runner, substitute, notes)
                            }

                            rowIdx += 1
                        }
                        break
                    }
                }
            }
            i += 1
        }

        if !foundTable {
            errors.Add("$sourceName: missing target matrix Markdown table with 'RID' and 'Mode' columns.")
        }

        for requiredRid in SpikeCheckConstants.RequiredRids {
            if !entries.ContainsKey(requiredRid) {
                errors.Add("$sourceName: missing required target RID '$requiredRid'.")
            }
        }

        return RunnerRecord(entries, errors.ToArray())
    }

    private func FindColumnIndex(headers []string, aliases []string) int32 {
        for idx in 0 ... headers.Length {
            let normalized = SpikeCheckConstants.CleanCell(headers[idx]).ToLowerInvariant()
            for alias in aliases {
                if normalized == alias {
                    return idx
                }
            }
        }
        return -1
    }
}
