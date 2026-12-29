package Galaxy.Runtime

import System
import System.Collections.Generic

internal data class EditPatchGroup(Context string?, Before []string, After []string, AtEnd bool = false)
internal enum EditPatchMatchKind { Matched, ContextNotFound, GroupNotFound, Ambiguous }
internal data class EditPatchMatch(Kind EditPatchMatchKind, Changes IReadOnlyList[FileTextChange],
    HighestLevel int32?, FailedGroup int32? = nil)
internal data struct IndexedEditPatchGroup(Group EditPatchGroup, Index int32, Position int32 = 0)

internal shared class EditPatchMatcher {
    internal func Match(text string, groups IReadOnlyList[EditPatchGroup], maxFuzzyLevel int32 = 10) EditPatchMatch {
        let source = EditMatcher.FileLines(text)
        let search = EditBlockSearch(source, maxFuzzyLevel)
        let indexed = List[IndexedEditPatchGroup](groups.Count)
        for i in 0 ... groups.Count { indexed.Add(IndexedEditPatchGroup(groups[i], i)) }
        let first = InOrder(text, source, search, indexed)
        if first.Kind == EditPatchMatchKind.Matched || groups.Count < 2 { return first }
        let sorted = List[IndexedEditPatchGroup](groups.Count)
        for entry in indexed {
            let group = entry.Group
            let start = ContextStart(source, group.Context, 0)
            if start < 0 { return first }
            let (matches, _) = Find(source.Count, search, group, start, source.Count, true)
            if matches.Count == 0 { return first }
            sorted.Add(IndexedEditPatchGroup(group, entry.Index, matches[0].Start))
        }
        sorted.Sort((a, b) -> if a.Position == b.Position { a.Index.CompareTo(b.Index) }
            else { a.Position.CompareTo(b.Position) })
        return InOrder(text, source, search, sorted)
    }

    private func InOrder(text string, source List[EditSourceLine], search EditBlockSearch,
                         groups List[IndexedEditPatchGroup]) EditPatchMatch {
        var cursor = 0
        var highest int32? = nil
        let changes = List[FileTextChange]()
        let terminators = HashSet[int32]()
        for i in 0 ... groups.Count {
            let entry = groups[i]
            let group = entry.Group
            let start = ContextStart(source, group.Context, cursor)
            if start < 0 { return Failure(EditPatchMatchKind.ContextNotFound, entry.Index) }
            var end = source.Count
            if i + 1 < groups.Count {
                let following = groups[i + 1].Group
                if let context = following.Context {
                    // Bound candidates by the last possible anchor; resolve the actual anchor from the chosen block's end.
                    let last = LastContextAnchor(source, context, start)
                    if last >= 0 { end = last }
                } else if following.AtEnd {
                    let (anchored, _) = Find(source.Count, search, following, start, end, true)
                    if anchored.Count == 1 { end = anchored[0].Start }
                }
            }
            let (matches, level) = Find(source.Count, search, group, start, end, false)
            if matches.Count != 1 {
                return Failure(if matches.Count == 0 { EditPatchMatchKind.GroupNotFound }
                    else { EditPatchMatchKind.Ambiguous }, entry.Index)
            }
            let block = matches[0]
            EditMatcher.AddChanges(text, source, block, changes, terminators)
            cursor = block.End
            if let found = level {
                if found > 0 { highest = Math.Max(highest ?? found, found) }
            }
        }
        PreserveUnterminatedEnd(text, changes, terminators)
        return EditPatchMatch(EditPatchMatchKind.Matched, changes, highest)
    }

    private func Find(count int32, search EditBlockSearch, group EditPatchGroup, start int32, end int32,
                      firstOnly bool) (List[EditBlock], int32?) {
        if group.Before.Length == 0 {
            let point = group.AtEnd ? count : start
            let matches = List[EditBlock]()
            if point <= end {
                matches.Add(EditBlock(point, point, Array.Empty[int32](), group.Before, group.After, false))
            }
            return (matches, nil)
        }
        let result = search.Find(group.Before, group.After, false, false, start, end, group.AtEnd, firstOnly)
        if result.Item1.Count > 0 || group.Before[group.Before.Length - 1].Length != 0 { return result }
        let before = group.Before.AsSpan(0, group.Before.Length - 1).ToArray()
        let after = if group.After.Length > 0 && group.After[group.After.Length - 1].Length == 0 {
            group.After.AsSpan(0, group.After.Length - 1).ToArray()
        } else { group.After }
        return search.Find(before, after, false, false, start, end, group.AtEnd, firstOnly)
    }

    private func ContextStart(source List[EditSourceLine], context string?, start int32) int32 {
        if context == nil { return start }
        for i in start ... source.Count {
            if source[i].Text == context { return i + 1 }
        }
        for i in start ... source.Count {
            if source[i].Text.Trim() == context.Trim() { return i + 1 }
        }
        return -1
    }

    private func LastContextAnchor(source List[EditSourceLine], context string, start int32) int32 {
        let trimmed = context.Trim()
        for var i = source.Count - 1; i >= start; i-- {
            if source[i].Text.Trim() == trimmed { return i }
        }
        return -1
    }

    private func PreserveUnterminatedEnd(text string, changes List[FileTextChange], terminators HashSet[int32]) {
        if text.Length == 0 || (text[text.Length - 1] is '\r' or '\n') || changes.Count == 0 { return }
        var end = text.Length
        for var i = changes.Count - 1; i >= 0; i-- {
            let change = changes[i]
            if change.Start + change.Length != end { break }
            if change.Replacement.Length != 0 {
                if terminators.Contains(i) {
                    changes[i] = FileTextChange(change.Start, change.Length,
                        change.Replacement.Substring(0, change.Replacement.Length - 1))
                }
                return
            }
            end = change.Start
        }
        if end > 0 && (text[end - 1] is '\r' or '\n') {
            let start = if text[end - 1] == '\n' && end > 1 && text[end - 2] == '\r' { end - 2 } else { end - 1 }
            let i = changes.FindIndex(change -> change.Start == end)
            changes.Insert(i, FileTextChange(start, end - start, ""))
        }
    }

    private func Failure(kind EditPatchMatchKind, group int32) EditPatchMatch ->
        EditPatchMatch(kind, Array.Empty[FileTextChange](), nil, group)
}
