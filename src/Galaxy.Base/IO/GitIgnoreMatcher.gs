package Galaxy.Base.IO

import System
import System.Collections.Generic
import System.Text

// Directory is canonical, slash-separated and repository-relative (empty for the root).
// Normalize Windows spellings before constructing the key; match-time conversion does not affect it.
public data class GitIgnoreFile(Directory string, Contents string)

// Matches supplied repository rules only. The caller owns discovery, tracked-file
// handling and walking the worktree without following .gitignore symlinks.
public class GitIgnoreMatcher {
    private data class Rule(Pattern GlobProgram, Basename bool, DirectoryOnly bool, Include bool)
    private data class Scope(Offset int32, Rules List[Rule])
    private let layers Dictionary[string, List[Rule]] = Dictionary[string, List[Rule]](StringComparer.Ordinal)
    private let excludes List[Rule]
    private let ignoreCase bool

    public init(files IEnumerable[GitIgnoreFile], infoExclude string = "", ignoreCase bool = false,
                warn Action[string]? = nil) {
        this.ignoreCase = ignoreCase
        excludes = CompileRules(infoExclude, "info/exclude", ignoreCase, warn)
        for file in files {
            let directory = ScopeKey(GlobPath.Normalize(file.Directory).TrimEnd('/'))
            let source = directory.Length == 0 ? ".gitignore" : "$directory/.gitignore"
            let rules = CompileRules(file.Contents, source, ignoreCase, warn)
            if layers.TryGetValue(directory, out let existing) { existing.AddRange(rules) }
            else { layers.Add(directory, rules) }
        }
    }

    // Throws GlobMatchBudgetExceededException if a required rule exhausts its budget, even on an ancestor.
    public func IsIgnored(path string, isDirectory bool = false, windowsSeparators bool = false) bool {
        let relative = GlobPath.Normalize(path, windowsSeparators)
        if relative.Length == 0 || relative == "/" { return false }
        let units = GlobProgram.Utf8Units(relative)
        let active = List[Scope]()
        active.Add(Scope(0, excludes))
        if layers.TryGetValue("", out let root) { active.Add(Scope(0, root)) }

        var start = 0
        var unitStart = 0
        while true {
            let slash = relative.IndexOf('/', start)
            let end = slash < 0 ? relative.Length : slash
            // Slash positions differ in the byte-oriented representation for non-ASCII paths.
            let unitEnd = units == relative ? end : (slash < 0 ? units.Length : units.IndexOf('/', unitStart))
            let directory = slash >= 0 || isDirectory
            if IsExcluded(active, units.AsSpan(0, unitEnd), unitStart, directory) { return true }
            if slash < 0 { return false }
            // Keep the slash for pathname rules like dir/**, but don't enter the directory's scope.
            if slash == relative.Length - 1 {
                return IsExcluded(active, units.AsSpan(), units.Length, true)
            }
            if layers.TryGetValue(ScopeKey(relative.Substring(0, slash)), out let rules) {
                active.Add(Scope(unitEnd + 1, rules))
            }
            start = slash + 1
            unitStart = unitEnd + 1
        }
    }

    private func IsExcluded(active List[Scope], path ReadOnlySpan[char], basename int32,
                                   directory bool) bool {
        for var layer = active.Count - 1; layer >= 0; layer-- {
            let current = active[layer]
            for var index = current.Rules.Count - 1; index >= 0; index-- {
                let rule = current.Rules[index]
                if rule.DirectoryOnly && !directory { continue }
                if rule.Basename && basename == path.Length { continue }
                let matched = rule.Pattern.Matches(path.Slice(rule.Basename ? basename : current.Offset))
                if matched == nil { throw GlobMatchBudgetExceededException() }
                if matched == true { return !rule.Include }
            }
        }
        return false
    }

    private func ScopeKey(path string) string {
        if !ignoreCase { return path }
        let folded = StringBuilder(path.Length)
        for ch in path { let _ = folded.Append(GlobProgram.Lower(ch)) }
        return folded.ToString()
    }

    private func CompileRules(contents string, source string, fold bool, warn Action[string]?) List[Rule] {
        let result = List[Rule]()
        let lines = contents.Split('\n')
        for var index = 0; index < lines.Length; index++ {
            var line = lines[index]
            if line.EndsWith('\r') { line = line.Substring(0, line.Length - 1) }
            if index == 0 && line.StartsWith('\ufeff') { line = line.Substring(1) }
            line = TrimSpaces(line)
            if line.Length == 0 || line[0] == '#' { continue }
            let include = line[0] == '!'
            if include { line = line.Substring(1) }
            let directoryOnly = line.EndsWith('/')
            if directoryOnly { line = line.Substring(0, line.Length - 1) }
            if line.Length == 0 { continue }
            let basename = !line.Contains('/')
            if line[0] == '/' { line = line.Substring(1) }
            if line.Length == 0 { continue }
            if let pattern = GlobProgram.Compile(GlobProgram.Utf8Units(line), true, fold) {
                result.Add(Rule(pattern, basename, directoryOnly, include))
            } else {
                GlobPattern.Warn("Malformed Git ignore pattern in $source at line ${index + 1}; it will not match.", warn)
            }
        }
        return result
    }

    private func TrimSpaces(line string) string {
        var end = 0
        for var index = 0; index < line.Length; index++ {
            if line[index] == '\\' {
                if index + 1 == line.Length { return line }
                index++
            } else if line[index] == ' ' {
                continue
            }
            end = index + 1
        }
        return line.Substring(0, end)
    }
}
