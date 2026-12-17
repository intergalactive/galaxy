package Galaxy.Testing.Common

import System
import System.IO
import System.Text
import Xunit.Sdk

public shared class GoldenAssert {
    public const ReblessEnvironmentVariable string = "GALAXY_REBLESS_GOLDENS"

    public func NormalizeLineEndings(text string) string {
        ArgumentNullException.ThrowIfNull(text)
        return text.Replace("\r\n", "\n", StringComparison.Ordinal).Replace("\r", "\n", StringComparison.Ordinal)
    }

    public func IsReblessEnabled() bool {
        let value = Environment.GetEnvironmentVariable(ReblessEnvironmentVariable)
        if value == nil {
            return false
        }
        let trimmed = value.Trim()
        return string.Equals(trimmed, "1", StringComparison.Ordinal) ||
               string.Equals(trimmed, "true", StringComparison.OrdinalIgnoreCase)
    }

    public func MatchesFile(goldenPath string, actual string) {
        MatchesFile(goldenPath, actual, IsReblessEnabled())
    }

    public func MatchesFile(goldenPath string, actual string, rebless bool) {
        ArgumentException.ThrowIfNullOrWhiteSpace(goldenPath, "goldenPath")
        ArgumentNullException.ThrowIfNull(actual)

        let normalizedActual = NormalizeLineEndings(actual)
        if rebless {
            WriteGoldenFile(goldenPath, normalizedActual)
            return
        }

        if !File.Exists(goldenPath) {
            throw XunitException(
                "Golden file not found: '$goldenPath'. Set $ReblessEnvironmentVariable=1 to write it.\nActual:\n$normalizedActual"
            )
        }

        let rawExpected = File.ReadAllText(goldenPath, UTF8Encoding(false))
        let normalizedExpected = NormalizeLineEndings(rawExpected)
        if !string.Equals(normalizedExpected, normalizedActual, StringComparison.Ordinal) {
            let diff = FormatDiff(goldenPath, normalizedExpected, normalizedActual)
            throw XunitException(diff)
        }
    }

    public func WriteGoldenFile(goldenPath string, content string) {
        ArgumentException.ThrowIfNullOrWhiteSpace(goldenPath, "goldenPath")
        ArgumentNullException.ThrowIfNull(content)

        let parent = Path.GetDirectoryName(goldenPath)
        if parent != nil && parent.Length > 0 {
            let _ = Directory.CreateDirectory(parent)
        }
        let normalized = NormalizeLineEndings(content)
        let bytes = UTF8Encoding(false).GetBytes(normalized)
        File.WriteAllBytes(goldenPath, bytes)
    }

    public func FormatDiff(goldenPath string, expected string, actual string) string {
        let normExpected = NormalizeLineEndings(expected)
        let normActual = NormalizeLineEndings(actual)
        let expectedLines = SplitLines(normExpected)
        let actualLines = SplitLines(normActual)

        let sb = StringBuilder()
        let _ = sb.AppendLine("Golden mismatch for '$goldenPath':")
        let _ = sb.AppendLine("--- expected ($goldenPath)")
        let _ = sb.AppendLine("+++ actual")

        let maxLines = Math.Max(expectedLines.Length, actualLines.Length)
        for i in 0 ... maxLines {
            let hasExp = i < expectedLines.Length
            let hasAct = i < actualLines.Length
            let lineNo = i + 1
            if hasExp && hasAct && string.Equals(expectedLines[i], actualLines[i], StringComparison.Ordinal) {
                let _ = sb.AppendLine("  [$lineNo] ${expectedLines[i]}")
            } else {
                if hasExp {
                    let _ = sb.AppendLine("- [$lineNo] ${expectedLines[i]}")
                }
                if hasAct {
                    let _ = sb.AppendLine("+ [$lineNo] ${actualLines[i]}")
                }
            }
        }
        return sb.ToString()
    }

    private func SplitLines(text string) []string {
        if text.Length == 0 {
            return Array.Empty[string]()
        }
        return text.Split('\n')
    }
}
