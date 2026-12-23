package Galaxy.Runtime.Core

import System
import System.Collections.Generic
import System.Globalization
import System.IO
import System.Security.Cryptography
import System.Threading
import System.Threading.Tasks

internal sealed class LocalWorkspaceFiles : IWorkspaceFiles {
    shared {
        internal let Instance LocalWorkspaceFiles = LocalWorkspaceFiles()
    }

    // Trust roots are loaded synchronously from host configuration before an engine exists.
    internal func ListHostFiles(path string) []string -> Directory.GetFiles(path)
    internal func ReadHostText(path string) string -> File.ReadAllText(path)

    public func StatAsync(path string, token CancellationToken) ValueTask[WorkspaceStat?] {
        token.ThrowIfCancellationRequested()
        return ValueTask[WorkspaceStat?](Stat(Absolute(path)))
    }

    public func OpenReadAsync(path string, token CancellationToken) ValueTask[Stream] {
        token.ThrowIfCancellationRequested()
        return ValueTask[Stream](OpenRead(Absolute(path)))
    }

    private func OpenRead(path string) FileStream ->
        FileStream(path, FileMode.Open, FileAccess.Read, FileShare.ReadWrite | FileShare.Delete, 4096, FileOptions.Asynchronous)

    public func OpenWriteAsync(path string, overwrite bool, token CancellationToken) ValueTask[Stream] {
        token.ThrowIfCancellationRequested()
        return ValueTask[Stream](FileStream(Absolute(path), if overwrite { FileMode.Create } else { FileMode.CreateNew },
            FileAccess.Write, FileShare.Read, 4096, FileOptions.Asynchronous))
    }

    public func ListAsync(path string, token CancellationToken) ValueTask[IReadOnlyList[string]] {
        token.ThrowIfCancellationRequested()
        let names = Directory.GetFileSystemEntries(Absolute(path))
        for i in 0 ... names.Length { names[i] = Path.GetFileName(names[i]) }
        Array.Sort(names, StringComparer.Ordinal)
        return ValueTask[IReadOnlyList[string]](names)
    }

    public func RenameAsync(source string, destination string, overwrite bool, token CancellationToken) ValueTask {
        token.ThrowIfCancellationRequested()
        let from = Absolute(source)
        let to = Absolute(destination)
        if IsDirectory(File.GetAttributes(from)) { Directory.Move(from, to) }
        else { File.Move(from, to, overwrite) }
        return ValueTask.CompletedTask
    }

    public func DeleteAsync(path string, token CancellationToken) ValueTask {
        token.ThrowIfCancellationRequested()
        let absolute = Absolute(path)
        if let attributes = Attributes(absolute) {
            if IsDirectory(attributes) { Directory.Delete(absolute) }
            else { File.Delete(absolute) }
        }
        return ValueTask.CompletedTask
    }

    public func ReadLinkAsync(path string, token CancellationToken) ValueTask[string?] {
        token.ThrowIfCancellationRequested()
        return ValueTask[string?](ReadLink(Absolute(path)))
    }

    public func RealPathAsync(path string, token CancellationToken) ValueTask[string] {
        let absolute = Absolute(path)
        var current = Path.GetPathRoot(absolute)!!
        let pending = Stack[string]()
        AddComponents(pending, absolute.Substring(current.Length))
        var count = 0
        while pending.TryPop(out let piece) {
            token.ThrowIfCancellationRequested()
            if piece == "." { continue }
            if piece == ".." {
                current = Path.GetDirectoryName(Path.TrimEndingDirectorySeparator(current)) ?? current
                continue
            }
            let candidate = Path.Combine(current, piece)
            let attributes = File.GetAttributes(candidate)
            if let target = ReadLink(candidate) {
                count++
                if count > 40 { throw IOException("Too many symbolic links in execution path.") }
                if Path.IsPathFullyQualified(target) {
                    current = Path.GetPathRoot(target)!!
                    AddComponents(pending, target.Substring(current.Length))
                } else if Path.IsPathRooted(target) {
                    throw IOException("Partially qualified symbolic link target.")
                } else {
                    AddComponents(pending, target)
                }
            } else {
                if pending.Count != 0 && !IsDirectory(attributes) {
                    throw DirectoryNotFoundException(candidate)
                }
                current = candidate
            }
        }
        token.ThrowIfCancellationRequested()
        let _ = File.GetAttributes(current)
        return ValueTask[string](current)
    }

    public async func ProbeChangeAsync(path string, token CancellationToken) ValueTask[string?] {
        token.ThrowIfCancellationRequested()
        let absolute = Absolute(path)
        try {
            using let input = OpenRead(absolute)
            let digest = await SHA256.HashDataAsync(input, token).ConfigureAwait(false)
            return File.GetLastWriteTimeUtc(input.SafeFileHandle).Ticks.ToString(CultureInfo.InvariantCulture) + ":" +
                Convert.ToHexString(digest)
        } catch (FileNotFoundException) {
            return nil
        } catch (DirectoryNotFoundException) {
            return nil
        }
    }

    private func Stat(path string) WorkspaceStat? {
        if let attributes = Attributes(path) {
            let kind = if ReadLink(path) != nil { WorkspaceEntryKind.Link }
                       else if IsDirectory(attributes) { WorkspaceEntryKind.Directory } else { WorkspaceEntryKind.File }
            let info = FileInfo(path)
            return WorkspaceStat(kind, if kind == WorkspaceEntryKind.File { info.Length } else { nil },
                DateTimeOffset(info.LastWriteTimeUtc))
        }
        return nil
    }

    private func ReadLink(path string) string? ->
        FileInfo(path).LinkTarget ?? (if OperatingSystem.IsWindows() { DirectoryInfo(path).LinkTarget } else { nil })

    private func Attributes(path string) FileAttributes? {
        try { return File.GetAttributes(path) }
        catch (FileNotFoundException) { return nil }
        catch (DirectoryNotFoundException) { return nil }
    }

    private func IsDirectory(attributes FileAttributes) bool ->
        (attributes & FileAttributes.Directory) != FileAttributes.None

    private func AddComponents(pending Stack[string], path string) {
        if Path.EndsInDirectorySeparator(path) { pending.Push(".") }
        let components = path.Split([]char{Path.DirectorySeparatorChar, Path.AltDirectorySeparatorChar},
                                    StringSplitOptions.RemoveEmptyEntries)
        for var i = components.Length - 1; i >= 0; i-- { pending.Push(components[i]) }
    }

    private func Absolute(path string) string {
        if !Path.IsPathFullyQualified(path) { throw ArgumentException("Local execution requires an absolute path.", nameof(path)) }
        return path
    }
}
