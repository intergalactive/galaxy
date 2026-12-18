package Galaxy.Tools.SpikeCheck

import System
import System.Collections.Generic
import System.IO
import System.Linq
import System.Text
import System.Text.RegularExpressions

public data class VerdictTargetRow(
    SourceName string,
    LineNumber int32,
    SpikeId string,
    Rid string,
    Verdict string,
    RunUrls []string
)

public data class ParsedVerdict(
    Rows []VerdictTargetRow,
    Errors []string
)

internal data class MarkdownTable(
    Heading string,
    StartLine int32,
    Headers []string,
    Rows [](int32, []string)
)

public shared class VerdictValidator {
    private let fencePrefix Regex = Regex("^\\s*(?:(?:>|[-+*]\\s+|[0-9]+[.)]\\s+)\\s*)*")
    private let blockedId Regex = Regex("(?<![A-Za-z0-9])P[0-9]{2}(?:\\.[0-9]+)?(?![A-Za-z0-9]|\\.[0-9])", RegexOptions.IgnoreCase)
    private let blockedNames []string = []string{"blocked phases", "blocked phase", "blocked slices"}

    internal func ParseP00ExitFile(path string, runners RunnerRecord, blockedIds HashSet[string]) ParsedVerdict {
        let dir = Path.GetFileName(Path.GetDirectoryName(path) ?? "")
        return ParseAndValidateMarkdown(File.ReadAllText(path), path, dir, runners, blockedIds)
    }

    public func ValidateFile(verdictPath string, runners RunnerRecord) []string {
        return ParseAndValidateFile(verdictPath, runners).Errors
    }

    public func ParseAndValidateFile(verdictPath string, runners RunnerRecord) ParsedVerdict {
        if !File.Exists(verdictPath) {
            return ParsedVerdict(
                Array.Empty[VerdictTargetRow](),
                []string{"Verdict file does not exist: '$verdictPath'."}
            )
        }
        let content = File.ReadAllText(verdictPath)
        let dirName = Path.GetFileName(Path.GetDirectoryName(verdictPath) ?? "")
        return ParseAndValidateMarkdown(content, verdictPath, dirName, runners)
    }

    public func ValidateMarkdown(
        markdown string,
        sourceName string,
        parentDirName string,
        runners RunnerRecord
    ) []string {
        return ParseAndValidateMarkdown(markdown, sourceName, parentDirName, runners).Errors
    }

    public func ParseAndValidateMarkdown(
        markdown string,
        sourceName string,
        parentDirName string,
        runners RunnerRecord
    ) ParsedVerdict {
        return ParseAndValidateMarkdown(markdown, sourceName, parentDirName, runners, nil)
    }

    private func ParseAndValidateMarkdown(
        markdown string,
        sourceName string,
        parentDirName string,
        runners RunnerRecord,
        exitBlockedIds HashSet[string]?
    ) ParsedVerdict {
        let errors = List[string]()
        let parsedRows = List[VerdictTargetRow]()
        let normalized = markdown.Replace("\r\n", "\n").Replace('\r', '\n')
        let lines = normalized.Split('\n')
        if exitBlockedIds != nil {
            StripHiddenExitLines(lines)
        }
        let fencedMask = SpikeCheckConstants.BuildFencedLineMask(lines)
        if exitBlockedIds != nil {
            ReadExitBlockedIds(lines, fencedMask, exitBlockedIds)
        }

        let (spikeId, dirSpikeId) = DetectAndValidateSpikeId(lines, fencedMask, parentDirName, sourceName, errors)
        if spikeId == nil {
            errors.Add("$sourceName: could not determine spike ID (expected e.g. 'Spike: S3' or '# S3: ...').")
        }

        let documentCiRun = ExtractFieldValue(lines, fencedMask, []string{"ci run", "ci run url", "ci"})
        let tables = ExtractTables(lines, fencedMask)

        // 1. Validate Target Verdicts table.
        var verdictTable MarkdownTable? = nil
        var ridCol int32 = -1
        var verdictCol int32 = -1
        var ciCol int32 = -1

        for table in tables {
            let rIdx = FindColumnIndex(table.Headers, []string{"rid", "target", "target rid"})
            let vIdx = FindColumnIndex(table.Headers, []string{"verdict", "status", "result"})
            if rIdx >= 0 && vIdx >= 0 {
                if verdictTable != nil {
                    errors.Add("$sourceName:${table.StartLine}: multiple visible target verdict tables; expected exactly one.")
                    break
                }
                verdictTable = table
                ridCol = rIdx
                verdictCol = vIdx
                ciCol = FindColumnIndex(table.Headers, []string{"ci run", "ci", "ci link", "run url", "ci run url"})
                if exitBlockedIds == nil {
                    break
                }
            }
        }

        let seenRids = HashSet[string](StringComparer.Ordinal)
        var anyFail = false
        var anyNonNotRun = false

        let overallField = ExtractFieldOrSectionValue(lines, fencedMask, []string{"overall verdict", "verdict"})
        if overallField != nil && IsFailVerdictValue(overallField) {
            anyFail = true
        }

        if verdictTable == nil {
            errors.Add("$sourceName: missing target verdicts table with 'RID' and 'Verdict' columns.")
        } else {
            let table = verdictTable
            for (lineNumber, cells) in table.Rows {
                if cells.Length <= ridCol || cells.Length <= verdictCol {
                    errors.Add("$sourceName:$lineNumber: malformed target verdict row.")
                    continue
                }

                let rid = SpikeCheckConstants.CleanCell(cells[ridCol])
                let verdict = SpikeCheckConstants.CleanCell(cells[verdictCol]).ToLowerInvariant()
                let ciCell = if ciCol >= 0 && ciCol < cells.Length { cells[ciCol].Trim() } else { "" }

                if !SpikeCheckConstants.IsKnownRid(rid) {
                    errors.Add("$sourceName:$lineNumber: unknown target RID '$rid'.")
                    continue
                }
                if !seenRids.Add(rid) {
                    errors.Add("$sourceName:$lineNumber: duplicate verdict row for target RID '$rid'.")
                }

                if !SpikeCheckConstants.IsValidVerdict(verdict) {
                    errors.Add(
                        "$sourceName:$lineNumber: target '$rid' has invalid verdict '$verdict' " +
                        "(expected one of: pass, pass-with-workaround, fail, not-run)."
                    )
                    continue
                }

                if verdict == "fail" {
                    anyFail = true
                }

                if verdict != "not-run" {
                    anyNonNotRun = true
                    if ciCol >= 0 {
                        if !SpikeCheckConstants.ContainsValidCiRunUrl(ciCell) {
                            errors.Add(
                                "$sourceName:$lineNumber: non-not-run target '$rid' ('$verdict') must include a valid GitHub Actions CI run URL in the CI Run column."
                            )
                        }
                    } else if documentCiRun == nil || !SpikeCheckConstants.ContainsValidCiRunUrl(documentCiRun) {
                        errors.Add(
                            "$sourceName:$lineNumber: non-not-run target '$rid' ('$verdict') requires a valid GitHub Actions CI run URL."
                        )
                    }
                }

                let requiresNative =
                    (spikeId != nil && SpikeCheckConstants.RequiresNativeExecution(spikeId)) ||
                    (dirSpikeId != nil && SpikeCheckConstants.RequiresNativeExecution(dirSpikeId))
                if requiresNative &&
                   runners.Entries.TryGetValue(rid, out let runnerEntry) &&
                   runnerEntry.Mode == "cross-build-only" &&
                   verdict != "not-run" {
                    let effectiveSpike = if dirSpikeId != nil && SpikeCheckConstants.RequiresNativeExecution(dirSpikeId) {
                        dirSpikeId
                    } else {
                        spikeId ?? ""
                    }
                    errors.Add(
                        "$sourceName:$lineNumber: spike $effectiveSpike must record 'not-run' on cross-build-only target '$rid' (found '$verdict')."
                    )
                }
                if let sid = spikeId {
                    let rowRunUrls = if ciCol >= 0 {
                        SpikeCheckConstants.ExtractValidCiRunUrls(ciCell)
                    } else if let docCi = documentCiRun {
                        SpikeCheckConstants.ExtractValidCiRunUrls(docCi)
                    } else {
                        Array.Empty[string]()
                    }
                    parsedRows.Add(VerdictTargetRow(sourceName, lineNumber, sid, rid, verdict, rowRunUrls))
                }
            }

            for requiredRid in SpikeCheckConstants.RequiredRids {
                if !seenRids.Contains(requiredRid) {
                    errors.Add("$sourceName: missing target verdict row for RID '$requiredRid'.")
                }
            }
        }

        if anyNonNotRun && ciCol < 0 && (documentCiRun == nil || !SpikeCheckConstants.ContainsValidCiRunUrl(documentCiRun)) {
            errors.Add("$sourceName: verdict document with non-not-run targets must include a valid GitHub Actions CI run URL.")
        }

        // 2. Validate G# Gaps tables (and any bullet entries under a G# Gaps section).
        ValidateGsharpGaps(lines, fencedMask, tables, sourceName, errors)

        if spikeId == "S7" || dirSpikeId == "S7" {
            let anyAotFail = ValidateBuildForm(lines, fencedMask, sourceName, errors)
            anyFail = anyFail || anyAotFail
        }

        // 3. Validate fail-verdict governance (Owner Decision + Blocked Phases).
        if anyFail {
            let ownerDecision = ExtractFieldOrSectionValue(lines, fencedMask, []string{"owner decision"})
            if ownerDecision == nil || SpikeCheckConstants.IsPlaceholder(ownerDecision) {
                errors.Add("$sourceName: fail verdict must record a non-empty Owner Decision.")
            }

            let blockedPhases = ExtractFieldOrSectionValue(lines, fencedMask, blockedNames)
            let hasBlocks = if exitBlockedIds != nil {
                exitBlockedIds.Count > 0
            } else {
                blockedPhases != nil && !SpikeCheckConstants.IsPlaceholder(blockedPhases) &&
                    SpikeCheckConstants.ContainsPhaseOrSliceId(blockedPhases)
            }
            if !hasBlocks {
                errors.Add("$sourceName: fail verdict must name Blocked Phases (for example 'P01' or 'P02.01').")
            }
        }

        return ParsedVerdict(parsedRows.ToArray(), errors.ToArray())
    }

    private func StripHiddenExitLines(lines []string) {
        var fenceChar char = '`'
        var fenceLen = 0
        var inComment = false
        for i in 0 ... lines.Length {
            let raw = lines[i]
            let fenceLine = fencePrefix.Replace(raw, "")
            if fenceLen != 0 {
                if SpikeCheckConstants.IsClosingFence(fenceLine, fenceChar, fenceLen) {
                    fenceLen = 0
                }
                lines[i] = ""
                continue
            }
            if !inComment && SpikeCheckConstants.TryParseOpeningFence(fenceLine, out let ch, out let len) {
                fenceChar = ch
                fenceLen = len
                lines[i] = ""
                continue
            }

            if !inComment && !raw.Contains("<!--", StringComparison.Ordinal) {
                continue
            }
            let visible = StringBuilder()
            var start = 0
            while start < raw.Length {
                if inComment {
                    let end = raw.IndexOf("-->", start, StringComparison.Ordinal)
                    if end < 0 {
                        break
                    }
                    inComment = false
                    start = end + 3
                } else {
                    let end = raw.IndexOf("<!--", start, StringComparison.Ordinal)
                    if end < 0 {
                        let _ = visible.Append(raw.Substring(start))
                        break
                    }
                    let _ = visible.Append(raw, start, end - start)
                    inComment = true
                    start = end + 4
                }
            }
            let stripped = visible.ToString()
            if !inComment && SpikeCheckConstants.TryParseOpeningFence(fencePrefix.Replace(stripped, ""), out let visibleChar, out let visibleLen) {
                fenceChar = visibleChar
                fenceLen = visibleLen
                lines[i] = ""
            } else {
                lines[i] = stripped
            }
        }
    }

    private func ReadExitBlockedIds(lines []string, fencedMask []bool, ids HashSet[string]) {
        var inSection = false
        var inField = false
        var indent = 0
        var afterBlank = false
        for i in 0 ... lines.Length {
            if fencedMask[i] {
                continue
            }
            let raw = lines[i]
            let line = raw.Trim()
            if line.StartsWith("#", StringComparison.Ordinal) {
                inSection = blockedNames.Contains(line.Trim('#', '*', '_', ':', ' '), StringComparer.OrdinalIgnoreCase)
                inField = false
                continue
            }
            if line.Length == 0 {
                afterBlank = true
                continue
            }
            let (key, value) = ParseFieldLine(if line.StartsWith("+ ", StringComparison.Ordinal) { line.Substring(2) } else { line })
            var text = line
            if blockedNames.Contains(key.Trim('_'), StringComparer.Ordinal) {
                inField = true
                indent = raw.Length - raw.TrimStart().Length
                text = value
            } else if inField && !inSection && raw.Length - raw.TrimStart().Length <= indent &&
                (afterBlank || line.StartsWith("- ", StringComparison.Ordinal) ||
                 line.StartsWith("* ", StringComparison.Ordinal) || line.StartsWith("+ ", StringComparison.Ordinal)) {
                inField = false
            }
            afterBlank = false
            if inSection || inField {
                for match in blockedId.Matches(text) {
                    let _ = ids.Add(match.Value.ToUpperInvariant())
                }
            }
        }
    }

    private func ValidateBuildForm(lines []string, fencedMask []bool, source string, errors List[string]) bool {
        let commonAssets = ExtractFieldValue(lines, fencedMask, []string{"included assets"}) ?? ""
        let memoryPattern = "\\b[0-9]+(?:\\.[0-9]+)?\\s*(?:[kmgt]i?b|b|bytes)\\b"
        let latencyPattern = "\\b[0-9]+(?:\\.[0-9]+)?\\s*(?:ns|us|µs|ms|s|milliseconds?|seconds?)\\b"
        for form in []string{"aot", "r2r"} {
            let size = ExtractFieldValue(lines, fencedMask, []string{"$form binary size", "$form size"}) ?? ""
            if !Regex.IsMatch(size, memoryPattern, RegexOptions.IgnoreCase) {
                errors.Add("$source: S7 requires $form binary size with units.")
            }
            let assets = (commonAssets + " " + size).ToUpperInvariant()
            if !Regex.IsMatch(assets, "\\bS8\\s*[-–—]\\s*S10\\b") {
                for asset in []string{"S8", "S9", "S10"} {
                    if !Regex.IsMatch(assets, "\\b$asset\\b") {
                        errors.Add("$source: S7 $form binary size must include $asset assets.")
                    }
                }
            }
        }

        for names in [][]string{
            []string{"start", "cold start", "cold-start latency"},
            []string{"rss", "resident memory"},
            []string{"warnings", "trim/aot warnings"},
            []string{"icu", "icu requirements"},
            []string{"asset layout"}
        } {
            let value = SpikeCheckConstants.CleanCell(ExtractFieldValue(lines, fencedMask, names) ?? "")
            let field = names[0]
            let allowNone = (field == "warnings" || field == "icu") && value.ToLowerInvariant() == "none"
            if field == "start" && !Regex.IsMatch(value, latencyPattern, RegexOptions.IgnoreCase) {
                errors.Add("$source: S7 requires cold start latency with units.")
            } else if field == "rss" && !Regex.IsMatch(value, memoryPattern, RegexOptions.IgnoreCase) {
                errors.Add("$source: S7 requires RSS with units.")
            } else if SpikeCheckConstants.IsPlaceholder(value) && !allowNone {
                errors.Add("$source: S7 requires a recorded '$field' value.")
            }
        }

        var anyAotFail = false
        for id in []string{"S1", "S2", "S11", "S8", "S9", "S10"} {
            let key = id.ToLowerInvariant()
            let names = []string{"$key aot verdict", "$key aot", "aot verdict $key"}
            let verdict = SpikeCheckConstants.CleanCell(ExtractFieldValue(lines, fencedMask, names) ?? "").ToLowerInvariant()
            if !SpikeCheckConstants.IsValidVerdict(verdict) {
                errors.Add("$source: S7 requires an explicit $id AOT verdict (pass, pass-with-workaround, fail or not-run).")
            } else if verdict == "fail" {
                anyAotFail = true
            }
        }
        let recommendation = ExtractFieldValue(lines, fencedMask, []string{"recommended form"}) ?? ""
        let form = SpikeCheckConstants.CleanCell(recommendation).ToLowerInvariant()
        if form != "aot" && form != "r2r" {
            errors.Add("$source: S7 requires Recommended Form: aot or r2r.")
        }
        return anyAotFail
    }

    private func IsFailVerdictValue(raw string) bool {
        var cleaned = raw.Trim().TrimStart('*', '_').Trim()
        if cleaned.StartsWith("`", StringComparison.Ordinal) {
            let closeTick = cleaned.IndexOf('`', 1)
            if closeTick > 1 {
                cleaned = cleaned.Substring(1, closeTick - 1).Trim()
            } else {
                cleaned = cleaned.TrimStart('`').Trim()
            }
        }
        cleaned = cleaned.Trim('*', '_', '`').Trim()
        if cleaned.Length == 0 {
            return false
        }
        var endIdx int32 = 0
        while endIdx < cleaned.Length && (char.IsLetterOrDigit(cleaned[endIdx]) || cleaned[endIdx] == '-') {
            endIdx += 1
        }
        if endIdx == 0 {
            return false
        }
        let firstToken = cleaned.Substring(0, endIdx)
        return string.Equals(firstToken, "fail", StringComparison.OrdinalIgnoreCase)
    }

    private func ValidateGsharpGaps(
        lines []string,
        fencedMask []bool,
        tables []MarkdownTable,
        sourceName string,
        errors List[string]
    ) {
        let gapTableHeadings = HashSet[int32]()

        for table in tables {
            let issueCol = FindColumnContaining(table.Headers, []string{"upstream", "issue", "gsharp"})
            let sliceCol = FindColumnContaining(table.Headers, []string{"waiting slice", "first waiting", "slice"})
            let isGapSection = IsGsharpGapHeading(table.Heading)
            let isGapTable = isGapSection || (issueCol >= 0 && sliceCol >= 0)

            if !isGapTable {
                continue
            }
            let _ = gapTableHeadings.Add(table.StartLine)

            if isGapSection && (issueCol < 0 || sliceCol < 0) {
                errors.Add(
                    "$sourceName:${table.StartLine}: G# Gaps table must declare both an upstream issue column and a first waiting slice column."
                )
            }

            for (lineNumber, cells) in table.Rows {
                let issueSource = if issueCol >= 0 && issueCol < cells.Length { cells[issueCol] } else { "" }
                let sliceSource = if sliceCol >= 0 && sliceCol < cells.Length { cells[sliceCol] } else { "" }

                if issueCol >= 0 && !SpikeCheckConstants.ContainsUpstreamGsharpIssue(issueSource) {
                    errors.Add(
                        "$sourceName:$lineNumber: G# gap row must reference an upstream DavidObando/gsharp issue (URL or 'DavidObando/gsharp#<number>')."
                    )
                }
                if sliceCol >= 0 && !SpikeCheckConstants.ContainsWaitingSliceId(sliceSource) {
                    errors.Add(
                        "$sourceName:$lineNumber: G# gap row must name a first waiting slice ID (format 'Pnn.mm')."
                    )
                }
            }
        }

        // Also validate non-table bullet items under a '## G# Gaps' section if present.
        let tableLineNumbers = HashSet[int32]()
        for table in tables {
            let _ = tableLineNumbers.Add(table.StartLine)
            let _ = tableLineNumbers.Add(table.StartLine + 1)
            for (rowLineNum, _) in table.Rows {
                let _ = tableLineNumbers.Add(rowLineNum)
            }
        }

        var inGapSection = false
        for idx in 0 ... lines.Length {
            if fencedMask[idx] {
                continue
            }
            let lineNum = idx + 1
            let trimmed = lines[idx].Trim()
            if trimmed.StartsWith("#", StringComparison.Ordinal) {
                inGapSection = IsGsharpGapHeading(trimmed)
                continue
            }
            if !inGapSection || tableLineNumbers.Contains(lineNum) {
                continue
            }
            if trimmed.StartsWith("- ", StringComparison.Ordinal) || trimmed.StartsWith("* ", StringComparison.Ordinal) {
                let itemText = trimmed.Substring(2).Trim()
                if SpikeCheckConstants.IsPlaceholder(itemText) ||
                   string.Equals(itemText.TrimEnd('.'), "none", StringComparison.OrdinalIgnoreCase) {
                    continue
                }
                if !SpikeCheckConstants.ContainsUpstreamGsharpIssue(itemText) {
                    errors.Add(
                        "$sourceName:$lineNum: G# gap item must reference an upstream DavidObando/gsharp issue."
                    )
                }
                if !SpikeCheckConstants.ContainsWaitingSliceId(itemText) {
                    errors.Add(
                        "$sourceName:$lineNum: G# gap item must name a first waiting slice ID (format 'Pnn.mm')."
                    )
                }
            }
        }
    }

    private func IsGsharpGapHeading(heading string) bool {
        let lower = heading.TrimStart('#').Trim().ToLowerInvariant()
        return lower.Contains("g# gap", StringComparison.Ordinal) ||
               lower.Contains("gsharp gap", StringComparison.Ordinal)
    }

    private func DetectAndValidateSpikeId(
        lines []string,
        fencedMask []bool,
        parentDirName string,
        sourceName string,
        errors List[string]
    ) (string?, string?) {
        var fieldId string? = nil
        if let fieldValue = ExtractFieldValue(lines, fencedMask, []string{"spike", "spike id"}) {
            fieldId = SpikeCheckConstants.TryExtractSpikeId(fieldValue)
        }

        var headingId string? = nil
        for idx in 0 ... lines.Length {
            if fencedMask[idx] {
                continue
            }
            let trimmed = lines[idx].Trim()
            if trimmed.StartsWith("# ", StringComparison.Ordinal) {
                headingId = SpikeCheckConstants.TryExtractSpikeId(trimmed)
                break
            }
        }

        let dirId = SpikeCheckConstants.TryExtractSpikeId(parentDirName)

        if dirId != nil && fieldId != nil && !string.Equals(dirId, fieldId, StringComparison.OrdinalIgnoreCase) {
            errors.Add(
                "$sourceName: declared Spike ID '$fieldId' does not match directory '$parentDirName' (expected '$dirId')."
            )
        }
        if dirId != nil && headingId != nil && !string.Equals(dirId, headingId, StringComparison.OrdinalIgnoreCase) {
            errors.Add(
                "$sourceName: heading Spike ID '$headingId' does not match directory '$parentDirName' (expected '$dirId')."
            )
        }
        if fieldId != nil && headingId != nil && !string.Equals(fieldId, headingId, StringComparison.OrdinalIgnoreCase) {
            errors.Add(
                "$sourceName: declared Spike ID '$fieldId' does not match heading Spike ID '$headingId'."
            )
        }

        let resolved = fieldId ?? headingId ?? dirId
        return (resolved, dirId)
    }

    private func ExtractTables(lines []string, fencedMask []bool) []MarkdownTable {
        let tables = List[MarkdownTable]()
        var currentHeading = ""
        var i = 0
        while i < lines.Length {
            if fencedMask[i] {
                i += 1
                continue
            }
            let trimmed = lines[i].Trim()
            if trimmed.StartsWith("#", StringComparison.Ordinal) {
                currentHeading = trimmed
                i += 1
                continue
            }

            if i + 1 < lines.Length &&
               !fencedMask[i + 1] &&
               SpikeCheckConstants.ContainsUnescapedPipe(trimmed) &&
               SpikeCheckConstants.ContainsUnescapedPipe(lines[i + 1].Trim()) {
                let headers = SpikeCheckConstants.SplitMarkdownTableRow(trimmed)
                let sep = SpikeCheckConstants.SplitMarkdownTableRow(lines[i + 1].Trim())
                if headers.Length == sep.Length && SpikeCheckConstants.IsMarkdownTableSeparator(sep) {
                    let startLine = i + 1
                    let rows = List[(int32, []string)]()
                    var rowIdx = i + 2
                    while rowIdx < lines.Length {
                        if fencedMask[rowIdx] {
                            break
                        }
                        let rowLine = lines[rowIdx].Trim()
                        if rowLine.Length == 0 ||
                           !SpikeCheckConstants.ContainsUnescapedPipe(rowLine) ||
                           rowLine.StartsWith("- ", StringComparison.Ordinal) ||
                           rowLine.StartsWith("* ", StringComparison.Ordinal) ||
                           rowLine.StartsWith("#", StringComparison.Ordinal) {
                            break
                        }
                        rows.Add((rowIdx + 1, SpikeCheckConstants.SplitMarkdownTableRow(rowLine)))
                        rowIdx += 1
                    }
                    tables.Add(MarkdownTable(currentHeading, startLine, headers, rows.ToArray()))
                    i = rowIdx
                    continue
                }
            }
            i += 1
        }
        return tables.ToArray()
    }

    private func ExtractFieldValue(lines []string, fencedMask []bool, fieldNames []string) string? {
        for idx in 0 ... lines.Length {
            if fencedMask[idx] {
                continue
            }
            let (key, value) = ParseFieldLine(lines[idx])
            for name in fieldNames {
                if key == name {
                    return value
                }
            }
        }
        return nil
    }

    private func ParseFieldLine(raw string) (string, string) {
        var line = raw.Trim()
        if line.StartsWith("- ", StringComparison.Ordinal) || line.StartsWith("* ", StringComparison.Ordinal) {
            line = line.Substring(2).Trim()
        }
        let colonIdx = line.IndexOf(':')
        if colonIdx <= 0 {
            return ("", "")
        }
        let key = line.Substring(0, colonIdx).Replace("*", "").Trim().ToLowerInvariant()
        var value = line.Substring(colonIdx + 1).Trim()
        if value.StartsWith("**", StringComparison.Ordinal) {
            value = value.Substring(2).Trim()
        }
        return (key, value)
    }

    private func ExtractFieldOrSectionValue(lines []string, fencedMask []bool, names []string) string? {
        if let field = ExtractFieldValue(lines, fencedMask, names) {
            if !string.IsNullOrWhiteSpace(field) {
                return field
            }
        }

        for i in 0 ... lines.Length {
            if fencedMask[i] {
                continue
            }
            let trimmed = lines[i].Trim()
            if !trimmed.StartsWith("#", StringComparison.Ordinal) {
                continue
            }
            let heading = trimmed.TrimStart('#').Trim().ToLowerInvariant()
            var matched = false
            for name in names {
                if heading == name {
                    matched = true
                    break
                }
            }
            if !matched {
                continue
            }

            let bodyLines = List[string]()
            var j = i + 1
            while j < lines.Length {
                if fencedMask[j] {
                    j += 1
                    continue
                }
                let body = lines[j].Trim()
                if body.StartsWith("#", StringComparison.Ordinal) {
                    break
                }
                if body.Length > 0 {
                    bodyLines.Add(body)
                }
                j += 1
            }
            if bodyLines.Count > 0 {
                return string.Join(" ", bodyLines)
            }
        }
        return nil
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

    private func FindColumnContaining(headers []string, needles []string) int32 {
        for idx in 0 ... headers.Length {
            let normalized = SpikeCheckConstants.CleanCell(headers[idx]).ToLowerInvariant()
            for needle in needles {
                if normalized.Contains(needle, StringComparison.Ordinal) {
                    return idx
                }
            }
        }
        return -1
    }
}
