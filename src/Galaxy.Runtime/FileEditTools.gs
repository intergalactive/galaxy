package Galaxy.Runtime

import Galaxy.Base.Protocol
import Galaxy.Base.Strings
import Galaxy.Base.Tools
import Galaxy.Runtime.Core
import System
import System.Collections.Generic
import System.Globalization
import System.Linq
import System.Text
import System.Text.Json
import System.Threading
import System.Threading.Tasks

// MatchKind is "exact" or "fuzzy" and MatchLevel the highest fuzzy level used, for galaxy.edit.match_*.
internal data class FileEditOutcome[TResult class](Result TResult, MatchKind string? = nil, MatchLevel int32? = nil)

internal data class FileEditEntry(OldText string?, NewText string?, ReplaceAll bool)

internal data class FileEditArguments(Path string, OldText string?, NewText string?, ReplaceAll bool,
    Entries IReadOnlyList[FileEditEntry]?, Mixed bool, MalformedEntries bool)

internal data struct FileEditSpan(Start int32, End int32)

// One located replacement: its changes, the matched spans and the match pass that found it.
internal data class FileEditLocation(Changes IReadOnlyList[FileTextChange], Spans IReadOnlyList[FileEditSpan],
    Count int32, Fuzzy bool, Level int32?, ChangeSpanStarts IReadOnlyList[int32]? = nil)

// The split-style create and edit tools over the file-effect driver.
internal sealed class FileEditTools[TCall, TEdit class, TResult class](driver FileEffectDriver[TCall, TEdit, TResult],
    invocation IFileEffectInvocation[TCall, TEdit, TResult]) {
    shared {
        internal const MaxEdits int32 = 50
        internal const NoMatchError string = "No match found"
        internal const MultipleMatchesError string = "Multiple matches found"
        internal const OverlapError string = "Overlapping edits"

        private let options JsonDocumentOptions = JsonDocumentOptions{MaxDepth: Limits.MaxJsonNestingDepth}

        internal func ParseCreate(arguments string, out fileText string?) string {
            fileText = nil
            using let document = Parse(arguments)
            if document == nil { return "" }
            let root = document.RootElement
            fileText = Text(root, "file_text")
            return Text(root, "path") ?? ""
        }

        internal func ParseEdit(arguments string) FileEditArguments {
            using let document = Parse(arguments)
            if document == nil { return FileEditArguments("", nil, nil, false, nil, false, false) }
            let root = document.RootElement
            let path = Text(root, "path") ?? ""
            let oldText = Text(root, "old_str")
            let newText = Text(root, "new_str")
            let replaceAll = Flag(root, "replace_all")
            if !root.TryGetProperty("edits", out let edits) {
                return FileEditArguments(path, oldText, newText, replaceAll ?? false, nil, false, false)
            }
            let mixed = HasField(root, "old_str") || HasField(root, "new_str") || HasField(root, "replace_all")
            if edits.ValueKind != JsonValueKind.Array || edits.GetArrayLength() == 0 ||
                edits.GetArrayLength() > MaxEdits {
                return FileEditArguments(path, nil, nil, false, nil, mixed, true)
            }
            let entries = List[FileEditEntry]()
            for item in edits.EnumerateArray() {
                entries.Add(if item.ValueKind == JsonValueKind.Object {
                    FileEditEntry(Text(item, "old_str"), Text(item, "new_str"), Flag(item, "replace_all") ?? false)
                } else { FileEditEntry(nil, nil, false) })
            }
            return FileEditArguments(path, nil, nil, false, entries, mixed, false)
        }

        private func Parse(arguments string) JsonDocument? {
            try {
                let document = JsonDocument.Parse(if arguments.Length == 0 { "{}" } else { arguments }, options)
                if document.RootElement.ValueKind == JsonValueKind.Object { return document }
                document.Dispose()
            } catch (JsonException) {}
            return nil
        }

        // A field of the wrong type, or one that cannot be transcoded, counts as missing.
        private func Text(value JsonElement, name string) string? {
            if !value.TryGetProperty(name, out let field) || field.ValueKind != JsonValueKind.String { return nil }
            try { return field.GetString() } catch (InvalidOperationException) { return nil }
        }

        private func Flag(value JsonElement, name string) bool? ->
            if value.TryGetProperty(name, out let field) && field.ValueKind is (JsonValueKind.True or JsonValueKind.False) {
                field.GetBoolean()
            } else { nil }

        private func HasField(value JsonElement, name string) bool -> value.TryGetProperty(name, out let _)

        private func Number(value int32) string -> value.ToString(CultureInfo.InvariantCulture)

        private func Fail(id string, error string? = nil) FileToolFailure -> FileToolFailure(InterfaceStrings.Format(id), error)

        private func Fail(id string, slots []StringSlot, error string? = nil) FileToolFailure ->
            FileToolFailure(InterfaceStrings.Format(id, slots), error)

        private func Empty(text string) bool -> text.Length == 0 || (text.Length == 1 && text[0] == '\ufeff')

        // Locates one replacement in the pre-call text, or throws the single-edit failure.
        internal func Locate(text string, path string, oldText string?, newText string?, replaceAll bool,
                             maxFuzzyLevel int32, missFeedback bool) FileEditLocation {
            if (oldText ?? "").Length == 0 && (replaceAll || !Empty(text)) { throw Fail(StringKeys.S08_048) }
            let old = oldText ?? ""
            let replacement = newText ?? throw Fail(StringKeys.S08_049)
            let match = if replaceAll { EditMatcher.MatchAll(text, old, replacement, missFeedback) }
                else { EditMatcher.Match(text, old, replacement, maxFuzzyLevel, missFeedback) }
            if match.Kind == EditMatchKind.NoMatch { throw NoMatch(path, match.Closest) }
            if match.Kind == EditMatchKind.Ambiguous { throw MultipleMatches(old, match.Ranges) }
            if match.Kind == EditMatchKind.Exact {
                return FileEditLocation(match.Changes, ExactSpans(text, old), match.Ranges.Count, false, nil, match.ChangeSpanStarts)
            }
            return FileEditLocation(match.Changes, LineSpans(text, match.Ranges), 1, true, match.Level)
        }

        private func NoMatch(path string, closest EditClosestRegion?) FileToolFailure {
            let message = StringBuilder(InterfaceStrings.Format(StringKeys.S08_046, []StringSlot{StringSlot("path", path)}))
            if closest != nil {
                message.Append("\n\nClosest region (lines ").Append(Range(closest.Range.First, closest.Range.Last)).Append("):")
                for i in 0 ... closest.Lines.Count {
                    message.Append('\n').Append(Number(closest.Range.First + i)).Append(". ").Append(closest.Lines[i])
                }
            }
            return FileToolFailure(message.ToString(), NoMatchError)
        }

        private func MultipleMatches(oldText string, ranges IReadOnlyList[EditLineRange]) FileToolFailure {
            let breakAt = oldText.IndexOfAny([]char{'\r', '\n'})
            let first = if breakAt < 0 { oldText } else { oldText.Substring(0, breakAt) }
            let message = StringBuilder("Multiple matches found for old_str starting with \"").Append(first)
                .Append("\" at lines ")
            for i in 0 ... ranges.Count {
                if i > 0 { message.Append(", ") }
                message.Append(Range(ranges[i].First, ranges[i].Last))
            }
            message.Append(". ").Append(InterfaceStrings.Format(StringKeys.S08_047))
            return FileToolFailure(message.ToString(), MultipleMatchesError)
        }

        private func Range(first int32, last int32) string ->
            if first == last { Number(first) } else { "${Number(first)}-${Number(last)}" }

        private func ExactSpans(text string, oldText string) IReadOnlyList[FileEditSpan] {
            let spans = List[FileEditSpan]()
            let bom = if text.StartsWith('\ufeff') { 1 } else { 0 }
            if oldText.Length == 0 {
                spans.Add(FileEditSpan(bom, bom))
                return spans
            }
            var start = text.IndexOf(oldText, bom, StringComparison.Ordinal)
            while start >= 0 {
                spans.Add(FileEditSpan(start, start + oldText.Length))
                start = text.IndexOf(oldText, start + oldText.Length, StringComparison.Ordinal)
            }
            return spans
        }

        private func LineSpans(text string, ranges IReadOnlyList[EditLineRange]) IReadOnlyList[FileEditSpan] {
            let source = EditMatcher.FileLines(text)
            let spans = List[FileEditSpan]()
            for lines in ranges {
                let last = source[lines.Last - 1]
                spans.Add(FileEditSpan(source[lines.First - 1].Start, last.Start + last.Text.Length))
            }
            return spans
        }

        private func Overlaps(a FileEditSpan, b FileEditSpan) bool ->
            Math.Max(a.Start, b.Start) < Math.Min(a.End, b.End)

        private func Overlap(text string, first int32, second int32, a FileEditSpan, b FileEditSpan) FileToolFailure {
            let source = EditMatcher.FileLines(text)
            let start = Math.Max(a.Start, b.Start)
            let end = Math.Max(start, Math.Min(a.End, b.End) - 1)
            return Fail(StringKeys.S08_129, []StringSlot{
                StringSlot("a", Number(EditMatcher.LineNumber(source, start))),
                StringSlot("b", Number(EditMatcher.LineNumber(source, end))),
                StringSlot("i", Number(first + 1)),
                StringSlot("j", Number(second + 1))
            }, OverlapError)
        }

        private func OverlapChanges(text string, first int32, second int32, a FileTextChange, b FileTextChange) FileToolFailure ->
            Overlap(text, first, second, FileEditSpan(a.Start, a.Start + a.Length), FileEditSpan(b.Start, b.Start + b.Length))

        // Every entry is located in the pre-call text; the merged changes apply together or not at all.
        internal func PlanEntries(text string, path string, entries IReadOnlyList[FileEditEntry], maxFuzzyLevel int32,
                                  missFeedback bool, out applied int32, out fuzzy bool, out level int32?) IReadOnlyList[FileTextChange] {
            applied = 0
            fuzzy = false
            level = nil
            let located = List[(int32, FileEditLocation)]()
            for i in 0 ... entries.Count {
                let entry = entries[i]
                try {
                    if entry.OldText == nil || (entry.OldText == "" && entry.ReplaceAll) { throw Fail(StringKeys.S08_048) }
                    if entry.NewText == nil { throw Fail(StringKeys.S08_049) }
                    if entry.OldText == entry.NewText { continue }
                    let location = Locate(text, path, entry.OldText, entry.NewText, entry.ReplaceAll, maxFuzzyLevel,
                        missFeedback)
                    located.Add((i, location))
                } catch (failure FileToolFailure) {
                    throw FileToolFailure("Edit ${Number(i + 1)}: ${failure.Message}\n${InterfaceStrings.Format(StringKeys.S08_128)}",
                        failure.Error)
                }
            }
            for x in 0 ... located.Count {
                for y in x + 1 ... located.Count {
                    let left = located[x].Item2.Spans
                    let right = located[y].Item2.Spans
                    var i = 0
                    var j = 0
                    // Both lists are sorted, so repeated replacements need no Cartesian scan.
                    while i < left.Count && j < right.Count {
                        let a = left[i]
                        let b = right[j]
                        if Overlaps(a, b) { throw Overlap(text, located[x].Item1, located[y].Item1, a, b) }
                        if a.End <= b.Start { i++ } else { j++ }
                    }
                }
            }
            let changes = List[(FileTextChange, int32, int32)]()
            var highest = -1
            for entry in located {
                let location = entry.Item2
                let spanStarts = location.ChangeSpanStarts
                for i in 0 ... location.Changes.Count {
                    let spanStart = if spanStarts == nil { location.Spans[0].Start } else { spanStarts[i] }
                    changes.Add((location.Changes[i], spanStart, entry.Item1))
                }
                if location.Fuzzy {
                    fuzzy = true
                    if let used = location.Level { highest = Math.Max(highest, used) }
                }
            }
            if highest >= 0 { level = highest }
            // At a shared offset, apply insertions before consuming text and keep span order between insertions.
            let sorted = changes.OrderBy(change -> change.Item1.Start).ThenBy(change -> change.Item1.Length != 0)
                .ThenBy(change -> change.Item2).ThenBy(change -> change.Item3).ToArray()
            let ordered = List[FileTextChange]()
            for i in 0 ... sorted.Length {
                if i > 0 {
                    let previous = sorted[i - 1]
                    let current = sorted[i]
                    // A whole-line deletion can consume a line break outside its located span.
                    if current.Item3 != previous.Item3 && previous.Item1.Length > 0 &&
                        current.Item1.Start < previous.Item1.Start + previous.Item1.Length {
                        let first = Math.Min(previous.Item3, current.Item3)
                        let second = Math.Max(previous.Item3, current.Item3)
                        throw OverlapChanges(text, first, second, previous.Item1, current.Item1)
                    }
                }
                ordered.Add(sorted[i].Item1)
            }
            applied = located.Count
            return ordered
        }
    }

    internal async func CreateAsync(call TCall, arguments string, token CancellationToken,
                                    recordEdit Action[TEdit]? = nil, rewind IFileChangeCapture[IWorkspaceFiles]? = nil,
                                    canOfferSessionApproval bool = false) Task[TResult] {
        let path = ParseCreate(arguments, out let fileText)
        if fileText == nil { return invocation.Failure(call, 0L, InterfaceStrings.Format(StringKeys.S08_174), false, nil) }
        let content = fileText
        return await driver.WriteAsync(call, path, "Create file", original -> {
            // The stat ran first; a file appearing before the read is still refused.
            if original != nil { throw Existing(path, WorkspaceEntryKind.File) }
            let changes = if content.Length == 0 { Array.Empty[FileTextChange]() }
                else { []FileTextChange{FileTextChange(0, 0, content)} }
            return FileEffectPlan(changes, "", (text string, _ string) -> InterfaceStrings.Format(StringKeys.S08_043, []StringSlot{
                StringSlot("n", Number(text.Length)), StringSlot("path", path)}))
        }, token, recordEdit, rewind, canOfferSessionApproval, kind -> Existing(path, kind)).ConfigureAwait(false)
    }

    private func Existing(path string, kind WorkspaceEntryKind) Exception ->
        Fail(StringKeys.S08_042, []StringSlot{
            StringSlot("pathKind", if kind == WorkspaceEntryKind.Directory { "directory" } else { "file" }),
            StringSlot("path", path)
        })

    // The caller resolves the fuzzy ceiling and both feedback switches once per call.
    internal async func EditAsync(call TCall, arguments string, maxFuzzyLevel int32, missFeedback bool,
                                  token CancellationToken, recordEdit Action[TEdit]? = nil,
                                  rewind IFileChangeCapture[IWorkspaceFiles]? = nil,
                                  canOfferSessionApproval bool = false,
                                  resultFeedback bool = false) Task[FileEditOutcome[TResult]] {
        let input = ParseEdit(arguments)
        if input.Mixed { return FileEditOutcome[TResult](Invalid(call, StringKeys.S08_125)) }
        if input.MalformedEntries { return FileEditOutcome[TResult](Invalid(call, StringKeys.S08_048)) }
        var kind string? = nil
        var level int32? = nil
        let result = await driver.WriteAsync(call, input.Path, "Edit file", original -> {
            let text = original?.Text ?? throw Fail(StringKeys.S08_174)
            let path = input.Path
            if let entries = input.Entries {
                let changes = PlanEntries(text, path, entries, maxFuzzyLevel, missFeedback, out let applied,
                    out let fuzzy, out let used)
                if applied == 0 { return FileEffectPlan(changes, InterfaceStrings.Format(StringKeys.S08_045)) }
                kind = if fuzzy { "fuzzy" } else { "exact" }
                level = used
                return FileEffectPlan(changes, InterfaceStrings.Format(StringKeys.S08_127, []StringSlot{
                    StringSlot("n", Number(applied)), StringSlot("path", path)}))
            }
            if (input.OldText ?? "").Length == 0 && (input.ReplaceAll || !Empty(text)) { throw Fail(StringKeys.S08_048) }
            if input.NewText == nil { throw Fail(StringKeys.S08_049) }
            if input.OldText == input.NewText || (input.OldText == nil && input.NewText == "") {
                return FileEffectPlan(Array.Empty[FileTextChange](), InterfaceStrings.Format(StringKeys.S08_045))
            }
            let location = Locate(text, path, input.OldText, input.NewText, input.ReplaceAll, maxFuzzyLevel, missFeedback)
            kind = if location.Fuzzy { "fuzzy" } else { "exact" }
            level = location.Level
            let success = if input.ReplaceAll {
                InterfaceStrings.Format(StringKeys.S08_126, []StringSlot{
                    StringSlot("n", Number(location.Count)), StringSlot("path", path)})
            } else { InterfaceStrings.Format(StringKeys.S08_044, []StringSlot{StringSlot("path", path)}) }
            return FileEffectPlan(location.Changes, success,
                if resultFeedback && !input.ReplaceAll { (_ string, patch string) -> "$success\n\nEdited region:\n$patch" }
                else { nil })
        }, token, recordEdit, rewind, canOfferSessionApproval).ConfigureAwait(false)
        return FileEditOutcome[TResult](result, kind, level)
    }

    private func Invalid(call TCall, id string) TResult -> invocation.Failure(call, 0L, InterfaceStrings.Format(id), false, nil)
}
