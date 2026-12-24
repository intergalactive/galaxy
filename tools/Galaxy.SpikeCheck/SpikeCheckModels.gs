package Galaxy.Tools.SpikeCheck

import System
import System.Collections.Generic
import System.Linq
import System.Text
import System.Text.RegularExpressions

public data class ActionsRunRef(
    RunKey string,
    Attempt string?
)

public data class RunnerEntry(
    Rid string,
    Mode string,
    Runner string,
    SubstituteHost string,
    Notes string
)

public data class RunnerRecord(
    Entries Dictionary[string, RunnerEntry],
    Errors []string
) {
    public prop IsValid bool -> Errors.Length == 0
}

public data class SpikeCheckReport(
    RunnersFile string,
    VerdictFilesChecked int32,
    ResultFilesChecked int32,
    Errors []string
) {
    public prop IsSuccess bool -> Errors.Length == 0
}

public shared class SpikeCheckConstants {
    public let RequiredRids []string = []string{
        "linux-x64",
        "linux-arm64",
        "linux-musl-x64",
        "linux-musl-arm64",
        "osx-arm64",
        "win-x64",
        "win-arm64"
    }

    internal let RetiredIntelMacRid string = "osx-x64"

    public let ValidVerdicts []string = []string{
        "pass",
        "pass-with-workaround",
        "fail",
        "not-run"
    }

    public let NativeRequiredSpikes []string = []string{
        "S3",
        "S4",
        "S5"
    }

    private let exactActionsRunUrlRegex Regex = Regex(
        "^https://github\\.com/[A-Za-z0-9_.-]+/[A-Za-z0-9_.-]+/actions/runs/[0-9]+(?:/attempts/[0-9]+|/job/[0-9]+)?$",
        RegexOptions.CultureInvariant
    )

    private let urlTokenRegex Regex = Regex(
        "https?://[^\\s\\)>\\]`\"']+",
        RegexOptions.CultureInvariant | RegexOptions.IgnoreCase
    )

    private let gsharpIssueUrlRegex Regex = Regex(
        "https://github\\.com/DavidObando/gsharp/issues/[0-9]+",
        RegexOptions.CultureInvariant | RegexOptions.IgnoreCase
    )

    private let gsharpIssueRefRegex Regex = Regex(
        "\\bDavidObando/gsharp#[0-9]+\\b",
        RegexOptions.CultureInvariant | RegexOptions.IgnoreCase
    )

    private let waitingSliceRegex Regex = Regex(
        "\\bP[0-9]{2}\\.[0-9]{2}\\b",
        RegexOptions.CultureInvariant
    )

    private let phaseOrSliceRegex Regex = Regex(
        "\\bP[0-9]{2}(?:\\.[0-9]{2})?\\b",
        RegexOptions.CultureInvariant
    )

    private let spikeIdRegex Regex = Regex(
        "\\bS[0-9]+\\b",
        RegexOptions.CultureInvariant | RegexOptions.IgnoreCase
    )

    public func IsKnownRid(rid string) bool {
        return RequiredRids.Contains(rid, StringComparer.Ordinal)
    }

    public func IsValidOsScope(osScope string) bool {
        return osScope == "all" || osScope == "unix" || osScope == "windows"
    }

    public func IsInOsScope(rid string, osScope string) bool {
        let windows = rid.StartsWith("win-", StringComparison.Ordinal)
        return osScope == "all" || (osScope == "unix" && !windows) || (osScope == "windows" && windows)
    }

    public func IsValidVerdict(verdict string) bool {
        return ValidVerdicts.Contains(verdict, StringComparer.Ordinal)
    }

    public func RequiresNativeExecution(spikeId string) bool {
        return NativeRequiredSpikes.Contains(spikeId, StringComparer.OrdinalIgnoreCase)
    }

    private let canonicalActionsRunRegex Regex = Regex(
        "^(https://github\\.com/[A-Za-z0-9_.-]+/[A-Za-z0-9_.-]+/actions/runs/[0-9]+)(?:/attempts/([0-9]+)|/job/[0-9]+)?$",
        RegexOptions.CultureInvariant
    )

    public func IsExactValidCiRunUrl(url string) bool {
        if string.IsNullOrWhiteSpace(url) {
            return false
        }
        return exactActionsRunUrlRegex.IsMatch(url.Trim())
    }

    public func ContainsValidCiRunUrl(text string) bool {
        return ExtractValidCiRunUrls(text).Length > 0
    }

    public func ExtractValidCiRunUrls(text string) []string {
        if string.IsNullOrWhiteSpace(text) {
            return Array.Empty[string]()
        }
        let matches = urlTokenRegex.Matches(text)
        if matches.Count == 0 {
            return Array.Empty[string]()
        }
        let urls = List[string]()
        for m in matches {
            if exactActionsRunUrlRegex.IsMatch(m.Value) {
                urls.Add(m.Value)
            }
        }
        return urls.ToArray()
    }

    public func TryParseActionsRunRef(url string?) ActionsRunRef? {
        if url == nil || string.IsNullOrWhiteSpace(url) {
            return nil
        }
        let m = canonicalActionsRunRegex.Match(url.Trim())
        if !m.Success {
            return nil
        }
        let runKey = m.Groups[1].Value.ToLowerInvariant()
        let attempt = if m.Groups[2].Success { m.Groups[2].Value } else { nil }
        return ActionsRunRef(runKey, attempt)
    }

    public func ActionsRunRefsMatch(left ActionsRunRef, right ActionsRunRef) bool {
        if left.RunKey != right.RunKey {
            return false
        }
        if let la = left.Attempt, let ra = right.Attempt {
            return la == ra
        }
        return true
    }

    public func TryNormalizeActionsRunKey(url string?) string? {
        return TryParseActionsRunRef(url)?.RunKey
    }

    public func ContainsUpstreamGsharpIssue(text string) bool {
        if string.IsNullOrWhiteSpace(text) {
            return false
        }
        return gsharpIssueUrlRegex.IsMatch(text) || gsharpIssueRefRegex.IsMatch(text)
    }

    public func ContainsWaitingSliceId(text string) bool {
        if string.IsNullOrWhiteSpace(text) {
            return false
        }
        return waitingSliceRegex.IsMatch(text)
    }

    public func ContainsPhaseOrSliceId(text string) bool {
        if string.IsNullOrWhiteSpace(text) {
            return false
        }
        return phaseOrSliceRegex.IsMatch(text)
    }

    public func TryExtractSpikeId(text string) string? {
        if string.IsNullOrWhiteSpace(text) {
            return nil
        }
        let m = spikeIdRegex.Match(text)
        if !m.Success {
            return nil
        }
        return m.Value.ToUpperInvariant()
    }

    public func IsExactSpikeId(text string) bool {
        if string.IsNullOrWhiteSpace(text) {
            return false
        }
        let trimmed = text.Trim()
        let m = spikeIdRegex.Match(trimmed)
        return m.Success && m.Index == 0 && m.Length == trimmed.Length
    }

    public func CleanCell(raw string) string {
        var value = raw.Trim()
        if value.Length >= 2 && value.StartsWith("`", StringComparison.Ordinal) && value.EndsWith("`", StringComparison.Ordinal) {
            value = value.Substring(1, value.Length - 2).Trim()
        }
        return value
    }

    public func IsPlaceholder(text string) bool {
        let cleaned = CleanCell(text).Trim()
        if cleaned.Length == 0 {
            return true
        }
        let lower = cleaned.ToLowerInvariant()
        return lower == "-" ||
               lower == "--" ||
               lower == "—" ||
               lower == "–" ||
               lower == "none" ||
               lower == "n/a" ||
               lower == "na" ||
               lower == "tbd" ||
               lower == "todo"
    }

    public func ContainsUnescapedPipe(line string) bool {
        var i = 0
        while i < line.Length {
            let ch = line[i]
            if ch == '\\' && i + 1 < line.Length {
                i += 2
                continue
            }
            if ch == '|' {
                return true
            }
            i += 1
        }
        return false
    }

    public func SplitMarkdownTableRow(line string) []string {
        var trimmed = line.Trim()
        if trimmed.StartsWith("|", StringComparison.Ordinal) {
            trimmed = trimmed.Substring(1)
        }
        if EndsWithUnescapedPipe(trimmed) {
            trimmed = trimmed.Substring(0, trimmed.Length - 1)
        }

        let cells = List[string]()
        let current = StringBuilder()
        var i = 0
        while i < trimmed.Length {
            let ch = trimmed[i]
            if ch == '\\' && i + 1 < trimmed.Length {
                let next = trimmed[i + 1]
                if next == '|' {
                    let _ = current.Append('|')
                    i += 2
                    continue
                }
                if next == '\\' {
                    let _ = current.Append("\\\\")
                    i += 2
                    continue
                }
            }
            if ch == '|' {
                cells.Add(current.ToString().Trim())
                let _ = current.Clear()
                i += 1
                continue
            }
            let _ = current.Append(ch)
            i += 1
        }
        cells.Add(current.ToString().Trim())
        return cells.ToArray()
    }

    private func EndsWithUnescapedPipe(text string) bool {
        if text.Length == 0 || text[text.Length - 1] != '|' {
            return false
        }
        var backslashes = 0
        var idx = text.Length - 2
        while idx >= 0 && text[idx] == '\\' {
            backslashes += 1
            idx -= 1
        }
        return (backslashes % 2) == 0
    }

    public func BuildFencedLineMask(lines []string) []bool {
        let mask = [lines.Length]bool
        var inFence = false
        var fenceChar char = '`'
        var fenceLen int32 = 0

        for idx in 0 ... lines.Length {
            let trimmed = lines[idx].TrimStart(' ', '\t')
            if !inFence {
                if TryParseOpeningFence(trimmed, out let ch, out let len) {
                    inFence = true
                    fenceChar = ch
                    fenceLen = len
                    mask[idx] = true
                }
            } else {
                mask[idx] = true
                if IsClosingFence(trimmed, fenceChar, fenceLen) {
                    inFence = false
                }
            }
        }
        return mask
    }

    private func TryParseOpeningFence(trimmedLine string, out fenceChar char, out fenceLen int32) bool {
        fenceChar = '`'
        fenceLen = 0
        if trimmedLine.Length < 3 {
            return false
        }
        let first = trimmedLine[0]
        if first != '`' && first != '~' {
            return false
        }
        var count int32 = 0
        while count < trimmedLine.Length && trimmedLine[count] == first {
            count += 1
        }
        if count < 3 {
            return false
        }
        if first == '`' {
            let info = trimmedLine.Substring(count)
            if info.Contains('`') {
                return false
            }
        }
        fenceChar = first
        fenceLen = count
        return true
    }

    private func IsClosingFence(trimmedLine string, fenceChar char, minFenceLen int32) bool {
        if trimmedLine.Length < minFenceLen || trimmedLine[0] != fenceChar {
            return false
        }
        var count int32 = 0
        while count < trimmedLine.Length && trimmedLine[count] == fenceChar {
            count += 1
        }
        if count < minFenceLen {
            return false
        }
        let trailing = trimmedLine.Substring(count)
        return string.IsNullOrWhiteSpace(trailing)
    }

    public func IsMarkdownTableSeparator(cells []string) bool {
        if cells.Length == 0 {
            return false
        }
        for cell in cells {
            let trimmed = cell.Trim()
            if trimmed.Length == 0 {
                return false
            }
            var dashCount = 0
            for ch in trimmed {
                if ch == '-' {
                    dashCount += 1
                } else if ch != ':' {
                    return false
                }
            }
            if dashCount < 3 {
                return false
            }
        }
        return true
    }
}
