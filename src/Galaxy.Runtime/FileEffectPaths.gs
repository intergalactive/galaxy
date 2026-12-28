package Galaxy.Runtime

import Galaxy.Base.Strings
import Galaxy.Runtime.Core
import System
import System.Collections.Generic
import System.IO

internal data class FileAttributeSource(Path string, RelativePath string, GitMarker string? = nil)

internal data class FileEffectTarget(Files IWorkspaceFiles, LockDomain string, GitRoot string? = nil)

internal data class ResolvedFileEffectPath(Path string, LockPath string, Target FileEffectTarget,
    DiffPath string, NeedsExistenceCheck bool, WindowsLineEndings bool, Attributes IReadOnlyList[FileAttributeSource])

// A provider of nonlocal paths supplies its own spelling, identity and execution-bound files.
internal interface IFileEffectPaths {
    func Resolve(toolName string?, path string) ResolvedFileEffectPath;
}

internal sealed class LocalFileEffectPaths(workingDirectory Func[string], targetForPath Func[string, FileEffectTarget],
                                          temporaryDirectory Func[string]) : IFileEffectPaths {
    public func Resolve(toolName string?, path string) ResolvedFileEffectPath {
        let windows = OperatingSystem.IsWindows()
        let cwd = workingDirectory()
        let expanded = ExpandTemp(path, windows)
        if windows && IsWindowsNetworkOrDevicePath(expanded) {
            throw FileEffectFailure(StringKeys.S08_166)
        }
        let absolute = Path.IsPathFullyQualified(expanded)
        let needsExistence = !absolute && toolName is not ("view" or "create" or "apply_patch")
        let full = Normalize(expanded, cwd)
        if windows && IsWindowsNetworkOrDevicePath(full) {
            throw FileEffectFailure(StringKeys.S08_166)
        }
        if needsExistence && !IsWithin(Path.GetRelativePath(cwd, full)) {
            throw FileEffectFailure(StringKeys.S08_165)
        }
        let target = targetForPath(full)
        let root = target.GitRoot
        let relative = if root == nil { full } else { Path.GetRelativePath(root, full) }
        let inRepository = root != nil && IsWithin(relative)
        let attributes = AttributeSources(if inRepository { root } else { nil }, full, windows)
        return ResolvedFileEffectPath(full, windows || OperatingSystem.IsMacOS() ? full.ToLowerInvariant() : full,
            target, SlashPath(if inRepository { relative } else { full }, windows), needsExistence, windows, attributes)
    }

    private func ExpandTemp(path string, windows bool) string {
        // Use the session's local temp directory, not a process-global environment lookup.
        for prefix in []string{"$" + "{TMPDIR}", "$" + "TMPDIR"} {
            if path == prefix { return temporaryDirectory() }
            if path.StartsWith(prefix, StringComparison.Ordinal) && path.Length > prefix.Length &&
                (path[prefix.Length] == '/' || (windows && path[prefix.Length] == '\\')) {
                var offset = prefix.Length + 1
                while offset < path.Length && (path[offset] == '/' || (windows && path[offset] == '\\')) { offset++ }
                return Path.Join(temporaryDirectory(), path.Substring(offset))
            }
        }
        return path
    }

    private func Normalize(path string, cwd string) string {
        try { return Path.GetFullPath(path, cwd) }
        catch (ArgumentException) { throw FileEffectFailure(StringKeys.S08_169) }
    }

    private func AttributeSources(root string?, full string, windows bool) []FileAttributeSource {
        let sources = List[FileAttributeSource]()
        var directory = Path.GetDirectoryName(full)
        while directory != nil {
            let relative = SlashPath(Path.GetRelativePath(directory, full), windows)
            sources.Add(FileAttributeSource(Path.Join(directory, ".gitattributes"), relative,
                if root == nil { Path.Join(directory, ".git") } else { nil }))
            if root != nil && Path.GetRelativePath(root, directory) == "." { break }
            directory = Path.GetDirectoryName(directory)
        }
        return sources.ToArray()
    }

    private func IsWithin(relative string) bool ->
        !Path.IsPathRooted(relative) && relative != ".." &&
        !relative.StartsWith(".." + Path.DirectorySeparatorChar, StringComparison.Ordinal)

    private func IsWindowsNetworkOrDevicePath(value string) bool ->
        value.Length >= 2 && (value[0] == '\\' || value[0] == '/') && (value[1] == '\\' || value[1] == '/')

    private func SlashPath(value string, windows bool) string -> windows ? value.Replace('\\', '/') : value
}
