package Galaxy.Runtime.Core.PromptPreparation

import Galaxy.Base.Strings
import Galaxy.Runtime.Core.Prompts
import Galaxy.Runtime.Core.Providers
import System
import System.Collections.Generic
import System.Text

internal shared class SystemPromptLayout {
    private let Boundary string = ModelVisibleTags.Close(ModelVisibleTags.EnvironmentLimitations)
    private let identityTags []string = []string{
        ModelVisibleTags.VersionInformation, ModelVisibleTags.ModelInformation, ModelVisibleTags.EnvironmentContext
    }

    internal func TwoBlocks(text string) SegmentedSystemContent? {
        let boundary = text.IndexOf(Boundary, StringComparison.Ordinal)
        if boundary < 0 { return nil }
        let end = boundary + Boundary.Length
        let prefix = text.Substring(0, end)
        let ranges = List[(int32, int32)]()
        let tail = List[string]()
        for tag in identityTags {
            let openTag = ModelVisibleTags.Open(tag)
            let closeTag = ModelVisibleTags.Close(tag)
            let start = prefix.IndexOf(openTag, StringComparison.Ordinal)
            if start < 0 { continue }
            let stop = FindSectionEnd(prefix, openTag, closeTag, start)
            if stop < 0 { return nil }
            ranges.Add((start, stop))
            tail.Add(prefix.Substring(start, stop - start))
        }
        ranges.Sort((a, b) -> a.Item1.CompareTo(b.Item1))
        let cleaned = StringBuilder()
        var offset = 0
        for (start, stop) in ranges {
            if start < offset { return nil }
            let _ = cleaned.Append(prefix, offset, start - offset)
            offset = stop
        }
        let _ = cleaned.Append(prefix, offset, end - offset)
        let stable = PromptWhitespace.Trim(CollapseBlankLines(cleaned.ToString()))
        if !stable.EndsWith(Boundary, StringComparison.Ordinal) { return nil }
        let remainder = PromptWhitespace.Trim(text.Substring(end))
        if remainder.Length != 0 { tail.Add(remainder) }
        if tail.Count == 0 { return nil }
        return SegmentedSystemContent([]SystemBlock{
            SystemBlock.Create(stable, true), SystemBlock.Create(string.Join("\n\n", tail), false)
        })
    }

    private func FindSectionEnd(text string, openTag string, closeTag string, start int32) int32 {
        let offset = start + openTag.Length
        var nextOpen = text.IndexOf(openTag, offset, StringComparison.Ordinal)
        var nextClose = text.IndexOf(closeTag, offset, StringComparison.Ordinal)
        var depth = 1
        while nextClose >= 0 {
            if nextOpen >= 0 && nextOpen < nextClose {
                depth++
                nextOpen = text.IndexOf(openTag, nextOpen + openTag.Length, StringComparison.Ordinal)
            } else {
                depth--
                let end = nextClose + closeTag.Length
                if depth == 0 { return end }
                nextClose = text.IndexOf(closeTag, end, StringComparison.Ordinal)
            }
        }
        return -1
    }

    private func CollapseBlankLines(text string) string {
        let result = StringBuilder(text.Length)
        var newlines = 0
        for ch in text {
            newlines = if ch == '\n' { newlines + 1 } else { 0 }
            if newlines <= 2 { let _ = result.Append(ch) }
        }
        return result.ToString()
    }
}
