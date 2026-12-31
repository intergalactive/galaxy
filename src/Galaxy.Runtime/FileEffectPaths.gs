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
    DiffPath string, NeedsExistenceCheck bool, WindowsLineEndings bool, Attributes IReadOnlyList[FileAttributeSource])

// Nonlocal paths supply their own spelling, identity and execution-bound files.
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
        let input = MakeAbsolute(if windows { expanded.Replace('/', '\\') } else { expanded }, cwd)
        CheckLocal(input, windows)
        let initial = targetForPath(input)
        let full = await ResolveDestinationAsync(initial.Files, input, needsExistence, toolName == "create", io, token)
            .ConfigureAwait(false)
        CheckLocal(full, windows)
        if needsExistence {
            let physicalCwd = await io.RunAsync(cancellation -> ProviderPathAsync(initial.Files, cwd, cancellation),
                token).ConfigureAwait(false)
            if !IsWithin(Path.GetRelativePath(Comparable(physicalCwd, windows), Comparable(full, windows))) {
                throw FileEffectFailure(StringKeys.S08_170)
            }
        }
        let target = if full == input { initial } else { targetForPath(full) }
        let root = target.GitRoot
        let relative = if root == nil { full } else { Path.GetRelativePath(Comparable(root, windows), Comparable(full, windows)) }
        let inRepository = root != nil && IsWithin(relative)
        let attributes = AttributeSources(if inRepository { root } else { nil }, full, windows)
        let identity = Comparable(full, windows)
        return ResolvedFileEffectPath(full, windows || OperatingSystem.IsMacOS() ? identity.ToLowerInvariant() : identity,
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

    private func MakeAbsolute(path string, cwd string) string {
        if path.Length == 0 || path.Contains('\0') { throw FileEffectFailure(StringKeys.S08_174) }
        if Path.IsPathFullyQualified(path) { return path }
        if Path.IsPathRooted(path) {
            if path.Length > 1 && path[1] == ':' { throw FileEffectFailure(StringKeys.S08_170) }
            return Path.Join(Path.GetPathRoot(cwd)!!, path.TrimStart('\\', '/'))
        }
        return Path.Join(cwd, path)
    }

    private async func ResolveDestinationAsync(files IWorkspaceFiles, path string, needsExistence bool, creating bool,
                                               io FileEffectIo, token CancellationToken) Task[string] {
        let result = await io.RunAsync(cancellation -> ExistingPathAsync(files, path, cancellation), token)
            .ConfigureAwait(false)
        if result != nil { return result }
        if needsExistence { throw FileEffectFailure(StringKeys.S08_170) }
        let parent = Path.GetDirectoryName(path) ?? throw FileEffectFailure(StringKeys.S08_174)
        let actualParent = await io.RunAsync(cancellation -> ParentPathAsync(files, parent, creating, cancellation), token)
            .ConfigureAwait(false)
        return Path.Join(actualParent, Path.GetFileName(path))
    }

    private async func ExistingPathAsync(files IWorkspaceFiles, path string, token CancellationToken) Task[string?] {
        try { return await ProviderPathAsync(files, path, token).ConfigureAwait(false) }
        catch (FileNotFoundException) { return nil }
        catch (DirectoryNotFoundException) { return nil }
    }

    private async func ParentPathAsync(files IWorkspaceFiles, parent string, creating bool,
                                       token CancellationToken) Task[string] {
        if !creating { return await ProviderPathAsync(files, parent, token).ConfigureAwait(false) }
        let actual = await ExistingPathAsync(files, parent, token).ConfigureAwait(false)
        if actual != nil {
            let parentFiles = if actual == parent { files } else { targetForPath(actual).Files }
            let stat = await parentFiles.StatAsync(actual, token).ConfigureAwait(false)
            if stat != nil && stat.Kind == WorkspaceEntryKind.Directory { return actual }
        }
        throw FileToolFailure(InterfaceStrings.Format(StringKeys.S08_041,
            []StringSlot{StringSlot("dir", parent)}))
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
