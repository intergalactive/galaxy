package Galaxy.Runtime

import Galaxy.Base.Strings
import Galaxy.Runtime.Core
import System
import System.Collections.Generic
import System.IO
import System.Threading
import System.Threading.Tasks

internal data class FileAttributeSource(Path string, RelativePath string, GitMarker string? = nil)

internal data class FileEffectTarget(Files IWorkspaceFiles, LockDomain string, GitRoot string? = nil)

internal data class ResolvedFileEffectPath(Path string, LockPath string, Target FileEffectTarget,
    DiffPath string, NeedsExistenceCheck bool, WindowsLineEndings bool, Attributes IReadOnlyList[FileAttributeSource],
    StagingPath string)

// A provider of nonlocal paths supplies its own spelling, identity and execution-bound files.
internal interface IFileEffectPaths {
    func ResolveAsync(toolName string?, path string, io FileEffectIo, token CancellationToken) Task[ResolvedFileEffectPath];
}

internal sealed class LocalFileEffectPaths(workingDirectory Func[string], targetForPath Func[string, FileEffectTarget],
                                          temporaryDirectory Func[string]) : IFileEffectPaths {
    public async func ResolveAsync(toolName string?, path string, io FileEffectIo,
                                    token CancellationToken) Task[ResolvedFileEffectPath] {
        let windows = OperatingSystem.IsWindows()
        let cwd = workingDirectory()
        let expanded = ExpandTemp(path, windows)
        CheckLocal(expanded, windows)
        let absolute = Path.IsPathFullyQualified(expanded)
        let needsExistence = !absolute && toolName is not ("view" or "create" or "apply_patch")
        let input = MakeAbsolute(expanded, cwd)
        CheckLocal(input, windows)
        let target = targetForPath(input)
        let full = await ResolveDestinationAsync(target.Files, input, needsExistence, io, token).ConfigureAwait(false)
        CheckLocal(full, windows)
        if needsExistence {
            let physicalCwd = await io.RunAsync(cancellation -> ProviderPathAsync(target.Files, cwd, cancellation),
                token).ConfigureAwait(false)
            if !IsWithin(Path.GetRelativePath(Comparable(physicalCwd, windows), Comparable(full, windows))) {
                throw FileEffectFailure(StringKeys.S08_170)
            }
        }
        let root = target.GitRoot
        let relative = if root == nil { full } else { Path.GetRelativePath(Comparable(root, windows), Comparable(full, windows)) }
        let inRepository = root != nil && IsWithin(relative)
        let attributes = AttributeSources(if inRepository { root } else { nil }, full, windows)
        let identity = Comparable(full, windows)
        let parent = Path.GetDirectoryName(full)
        let staging = if parent != nil { Path.Join(parent, ".galaxy-write-${Guid.NewGuid():N}") } else { "" }
        return ResolvedFileEffectPath(full, windows || OperatingSystem.IsMacOS() ? identity.ToLowerInvariant() : identity,
            target, SlashPath(if inRepository { relative } else { full }, windows), needsExistence, windows, attributes, staging)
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

    private func MakeAbsolute(path string, cwd string) string {
        if path.Length == 0 || path.Contains('\0') { throw FileEffectFailure(StringKeys.S08_174) }
        if Path.IsPathFullyQualified(path) { return path }
        if Path.IsPathRooted(path) {
            if path.Length > 1 && path[1] == ':' { throw FileEffectFailure(StringKeys.S08_170) }
            return Path.Join(Path.GetPathRoot(cwd)!!, path.TrimStart('\\', '/'))
        }
        return Path.Join(cwd, path)
    }

    private async func ResolveDestinationAsync(files IWorkspaceFiles, path string, needsExistence bool, io FileEffectIo,
                                               token CancellationToken) Task[string] {
        let result = await io.RunAsync(cancellation -> ExistingPathAsync(files, path, cancellation), token)
            .ConfigureAwait(false)
        if result != nil { return result }
        if needsExistence { throw FileEffectFailure(StringKeys.S08_170) }
        let parent = Path.GetDirectoryName(path) ?? throw FileEffectFailure(StringKeys.S08_174)
        let actualParent = await io.RunAsync(cancellation -> ProviderPathAsync(files, parent, cancellation), token)
            .ConfigureAwait(false)
        return Path.Join(actualParent, Path.GetFileName(path))
    }

    private async func ExistingPathAsync(files IWorkspaceFiles, path string, token CancellationToken) Task[string?] {
        try { return await ProviderPathAsync(files, path, token).ConfigureAwait(false) }
        catch (FileNotFoundException) { return nil }
        catch (DirectoryNotFoundException) { return nil }
    }

    private async func ProviderPathAsync(files IWorkspaceFiles, path string, token CancellationToken) Task[string] {
        if let local = files as IWorkspaceLocalPaths {
            let result = await local.RealPathWithoutNetworkAsync(path, token).ConfigureAwait(false)
            return result ?? throw FileEffectFailure(StringKeys.S08_172)
        }
        return await files.RealPathAsync(path, token).ConfigureAwait(false)
    }

    private func AttributeSources(root string?, full string, windows bool) []FileAttributeSource {
        let sources = List[FileAttributeSource]()
        var directory = Path.GetDirectoryName(full)
        while directory != nil {
            let relative = SlashPath(Path.GetRelativePath(directory, full), windows)
            sources.Add(FileAttributeSource(Path.Join(directory, ".gitattributes"), relative,
                if root == nil { Path.Join(directory, ".git") } else { nil }))
            if root != nil && Path.GetRelativePath(Comparable(root, windows), Comparable(directory, windows)) == "." {
                break
            }
            directory = Path.GetDirectoryName(directory)
        }
        return sources.ToArray()
    }

    private func IsWithin(relative string) bool ->
        !Path.IsPathRooted(relative) && relative != ".." &&
        !relative.StartsWith(".." + Path.DirectorySeparatorChar, StringComparison.Ordinal)

    private func CheckLocal(path string, windows bool) {
        if windows && WindowsWorkspacePath.IsNetworkOrDevice(path) {
            throw FileEffectFailure(StringKeys.S08_172)
        }
    }

    private func Comparable(path string, windows bool) string -> windows ? WindowsWorkspacePath.Comparable(path) : path

    private func SlashPath(value string, windows bool) string -> windows ? value.Replace('\\', '/') : value
}
