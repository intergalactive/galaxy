package Galaxy.Runtime.Core

import Galaxy.Base.IO
import System
import System.Collections.Generic
import System.Globalization
import System.IO
import System.Security.AccessControl
import System.Security.Cryptography
import System.Security.Principal
import System.Threading
import System.Threading.Tasks

internal sealed class LocalWorkspaceFiles : IWorkspaceFiles, IVersionedDocumentFiles, IWorkspaceLocalPaths, IWorkspaceNoFollowReads,
                                           IPrivateFileCreation {
    shared {
        internal let Instance LocalWorkspaceFiles = LocalWorkspaceFiles()

        private func DocumentVersion(path string, entry UnixFileStatus) DocumentFileVersion? {
            if entry.Inode == 0 || (entry.Mode & 0xF000) != 0x8000 { return nil }
            let stamp = string.Join(":", []string{
                entry.Device.ToString(CultureInfo.InvariantCulture), entry.Inode.ToString(CultureInfo.InvariantCulture),
                entry.ModificationTime.ToString(CultureInfo.InvariantCulture), entry.ModificationTimeNanoseconds.ToString(CultureInfo.InvariantCulture),
                entry.ChangeTime.ToString(CultureInfo.InvariantCulture), entry.ChangeTimeNanoseconds.ToString(CultureInfo.InvariantCulture)
            })
            return DocumentFileVersion(stamp, WorkspaceEntryKind.File, entry.Size, ResolvedPath: path)
        }
    }

    // Trust roots are loaded synchronously from host configuration before an engine exists.
    internal func ListHostFiles(path string) []string -> Directory.GetFiles(path)
    internal func ReadHostText(path string) string -> File.ReadAllText(path)

    internal func ResolveWorkingDirectory(path string, token CancellationToken) string ->
        ResolveEntry(path, token)

    public func StatAsync(path string, token CancellationToken) ValueTask[WorkspaceStat?] {
        token.ThrowIfCancellationRequested()
        try { return ValueTask[WorkspaceStat?](Stat(ResolveEntry(path, token))) }
        catch (FileNotFoundException) { return default(ValueTask[WorkspaceStat?]) }
        catch (DirectoryNotFoundException) { return default(ValueTask[WorkspaceStat?]) }
    }

    public func OpenReadAsync(path string, token CancellationToken) ValueTask[Stream] {
        token.ThrowIfCancellationRequested()
        return ValueTask[Stream](OpenRead(ResolveEntry(path, token)))
    }

    public func OpenRegularReadNoFollowAsync(path string, token CancellationToken) ValueTask[Stream?] {
        token.ThrowIfCancellationRequested()
        let absolute = Absolute(path)
        let windows = OperatingSystem.IsWindows()
        if windows && WindowsWorkspacePath.IsNetworkOrDevice(absolute) { throw WorkspaceNetworkPathException() }
        let name = Path.GetFileName(absolute)
        if name.Length == 0 || name is "." or ".." { return default(ValueTask[Stream?]) }
        try {
            let parent = RealPath(Path.GetDirectoryName(absolute)!!, token, rejectNetwork: windows)
            let entry = Path.Join(parent, name)
            if !windows && Stat(entry)?.Kind != WorkspaceEntryKind.File { return default(ValueTask[Stream?]) }
            let input = if windows { WindowsAtomicFile.OpenWorkspaceReadNoFollow(parent, name) }
                        else { UnixAtomicFile.OpenWorkspaceFile(entry, FileAccess.Read, noFollow: true) }
            return ValueTask[Stream?](input)
        } catch (FileNotFoundException) { return default(ValueTask[Stream?]) }
          catch (DirectoryNotFoundException) { return default(ValueTask[Stream?]) }
    }

    public func InspectAsync(path string, token CancellationToken) ValueTask[DocumentFileVersion?] {
        token.ThrowIfCancellationRequested()
        // Windows metadata here cannot bind the path and handle to the same identity.
        if !OperatingSystem.IsLinux() && !OperatingSystem.IsMacOS() { return default(ValueTask[DocumentFileVersion?]) }
        let resolved = ResolveEntry(path, token)
        let status = UnixFilePermissions.ReadLink(resolved)
        return ValueTask[DocumentFileVersion?](if let entry = status { DocumentVersion(resolved, entry) } else { nil })
    }

    public func OpenReadAsync(path string, expected DocumentFileVersion, token CancellationToken) ValueTask[IVersionedDocumentRead] {
        token.ThrowIfCancellationRequested()
        if !OperatingSystem.IsLinux() && !OperatingSystem.IsMacOS() { throw NotSupportedException() }
        let resolved = ResolveEntry(path, token)
        if resolved != expected.ResolvedPath { throw IOException("The document path changed after authorization.") }
        return ValueTask[IVersionedDocumentRead](DocumentRead(resolved, OpenRead(resolved)))
    }

    private sealed class DocumentRead(path string, input FileStream) : IVersionedDocumentRead {
        public prop Content Stream -> input

        public func InspectAsync(token CancellationToken) ValueTask[DocumentFileVersion?] {
            token.ThrowIfCancellationRequested()
            return ValueTask[DocumentFileVersion?](DocumentVersion(path, UnixFilePermissions.Read(input.SafeFileHandle)))
        }

        public func Dispose() { input.Dispose() }
    }

    private func OpenRead(path string) FileStream ->
        if OperatingSystem.IsWindows() {
            FileStream(path, FileMode.Open, FileAccess.Read, FileShare.ReadWrite | FileShare.Delete, 4096, FileOptions.Asynchronous)
        } else { UnixAtomicFile.OpenWorkspaceFile(path, FileAccess.Read) }

    public func OpenWriteAsync(path string, overwrite bool, token CancellationToken) ValueTask[Stream] {
        token.ThrowIfCancellationRequested()
        let entry = ResolveEntry(path, token, mutating: true)
        let output = if OperatingSystem.IsWindows() {
            FileStream(entry, if overwrite { FileMode.Create } else { FileMode.CreateNew },
                FileAccess.Write, FileShare.Read, 4096, FileOptions.Asynchronous)
        } else { UnixAtomicFile.OpenWorkspaceFile(entry, FileAccess.Write, overwrite) }
        return ValueTask[Stream](output)
    }

    public func CreatePrivateAsync(path string, token CancellationToken) ValueTask[PrivateFile] {
        token.ThrowIfCancellationRequested()
        let absolute = Absolute(path)
        let parent = RealPath(Path.GetDirectoryName(absolute)!!, token)
        let destination = Path.Combine(parent, Path.GetFileName(absolute))
        if OperatingSystem.IsWindows() {
            let security = FileSecurity()
            security.SetAccessRuleProtection(true, false)
            let user = WindowsIdentity.GetCurrent().User ?? throw IOException("The current user has no security identifier.")
            security.SetOwner(user)
            security.AddAccessRule(FileSystemAccessRule(user, FileSystemRights.FullControl, AccessControlType.Allow))
            return ValueTask[PrivateFile](PrivateFile(destination,
                FileSystemAclExtensions.Create(FileInfo(destination), FileMode.CreateNew,
                    FileSystemRights.Write | FileSystemRights.Synchronize, FileShare.None, 4096, FileOptions.Asynchronous, security)))
        }
        return ValueTask[PrivateFile](PrivateFile(destination, FileStream(destination, FileStreamOptions{
            Mode: FileMode.CreateNew, Access: FileAccess.Write, Share: FileShare.None, Options: FileOptions.Asynchronous,
            UnixCreateMode: UnixFileMode.UserRead | UnixFileMode.UserWrite })))
    }

    public func ListAsync(path string, token CancellationToken) ValueTask[IReadOnlyList[string]] {
        token.ThrowIfCancellationRequested()
        let names = Directory.GetFileSystemEntries(ResolveEntry(path, token))
        for i in 0 ... names.Length { names[i] = Path.GetFileName(names[i]) }
        Array.Sort(names, StringComparer.Ordinal)
        return ValueTask[IReadOnlyList[string]](names)
    }

    public func RenameAsync(source string, destination string, overwrite bool, token CancellationToken) ValueTask {
        token.ThrowIfCancellationRequested()
        let absoluteSource = Absolute(source)
        let absoluteDestination = Absolute(destination)
        let from = ResolveAbsoluteEntry(absoluteSource, token, mutating: true)
        let to = ResolveAbsoluteEntry(absoluteDestination, token, mutating: true)
        let directory = IsDirectory(File.GetAttributes(from))
        if !OperatingSystem.IsWindows() && (directory || !overwrite) { UnixAtomicFile.RenameWorkspaceEntry(from, to) }
        else if directory { Directory.Move(from, to) }
        else { File.Move(from, to, overwrite) }
        return ValueTask.CompletedTask
    }

    public func DeleteAsync(path string, token CancellationToken) ValueTask {
        token.ThrowIfCancellationRequested()
        try {
            let absolute = ResolveEntry(path, token, mutating: true)
            if let attributes = Attributes(absolute) {
                if IsDirectory(attributes) { Directory.Delete(absolute) }
                else { File.Delete(absolute) }
            }
        } catch (FileNotFoundException) { }
          catch (DirectoryNotFoundException) { }
        return ValueTask.CompletedTask
    }

    public func ReadLinkAsync(path string, token CancellationToken) ValueTask[string?] {
        token.ThrowIfCancellationRequested()
        try { return ValueTask[string?](ReadLink(ResolveEntry(path, token))) }
        catch (FileNotFoundException) { return default(ValueTask[string?]) }
        catch (DirectoryNotFoundException) { return default(ValueTask[string?]) }
    }

    public func RealPathAsync(path string, token CancellationToken) ValueTask[string] ->
        ValueTask[string](RealPath(path, token))

    public func RealPathWithoutNetworkAsync(path string, token CancellationToken) ValueTask[string?] {
        try { return ValueTask[string?](RealPath(path, token, rejectNetwork: OperatingSystem.IsWindows())) }
        catch (WorkspaceNetworkPathException) { return default(ValueTask[string?]) }
    }

    private func RealPath(path string, token CancellationToken, rejectNetwork bool = false) string {
        let absolute = Absolute(path)
        if rejectNetwork && WindowsWorkspacePath.IsNetworkOrDevice(absolute) { throw WorkspaceNetworkPathException() }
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
                    if rejectNetwork && WindowsWorkspacePath.IsNetworkOrDevice(target) { throw WorkspaceNetworkPathException() }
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
        return current
    }

    public async func ProbeChangeAsync(path string, token CancellationToken) ValueTask[string?] {
        token.ThrowIfCancellationRequested()
        try {
            using let input = OpenRead(ResolveEntry(path, token))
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
        if !OperatingSystem.IsWindows() {
            guard let entry = UnixFilePermissions.ReadLink(path) else { return nil }
            let kind = switch entry.Mode & 0xf000 {
                case 0x8000: WorkspaceEntryKind.File
                case 0x4000: WorkspaceEntryKind.Directory
                case 0xa000: WorkspaceEntryKind.Link
                case 0x1000: WorkspaceEntryKind.Pipe
                case 0xc000: WorkspaceEntryKind.Socket
                case 0x2000 or 0x6000: WorkspaceEntryKind.Device
                default: WorkspaceEntryKind.Other
            }
            let time = DateTimeOffset.FromUnixTimeSeconds(entry.ModificationTime).AddTicks(entry.ModificationTimeNanoseconds / 100L)
            return WorkspaceStat(kind, if kind == WorkspaceEntryKind.File { entry.Size } else { nil }, time,
                nil, if kind == WorkspaceEntryKind.File { UnixFileMode(entry.Mode & 0xFFF) } else { nil })
        }
        // Named pipes live in the device namespace and cannot be statted as filesystem entries.
        let windowsPath = path.Replace('/', '\\')
        if windowsPath.StartsWith("\\\\.\\pipe\\", StringComparison.OrdinalIgnoreCase) ||
           windowsPath.StartsWith("\\\\?\\pipe\\", StringComparison.OrdinalIgnoreCase) {
            return WorkspaceStat(WorkspaceEntryKind.Pipe, nil, DateTimeOffset.UnixEpoch)
        }
        if let attributes = Attributes(path) {
            let kind = if ReadLink(path) != nil { WorkspaceEntryKind.Link }
                       else if IsDirectory(attributes) { WorkspaceEntryKind.Directory }
                       else if (attributes & FileAttributes.Device) != FileAttributes.None { WorkspaceEntryKind.Device }
                       else { WorkspaceEntryKind.File }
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

    private func ResolveEntry(path string, token CancellationToken, mutating bool = false) string ->
        ResolveAbsoluteEntry(Absolute(path), token, mutating)

    private func ResolveAbsoluteEntry(absolute string, token CancellationToken, mutating bool) string {
        var trimmed = absolute
        while Path.EndsInDirectorySeparator(trimmed) {
            let shorter = Path.TrimEndingDirectorySeparator(trimmed)
            if shorter.Length == trimmed.Length { break }
            trimmed = shorter
        }
        let name = Path.GetFileName(trimmed)
        if mutating && (name is "." or "..") {
            throw ArgumentException("A workspace mutation must name an entry.", "path")
        }
        if name is "." or ".." { return RealPath(absolute, token) }
        // Resolve parent navigation before .NET can collapse it lexically, without dereferencing the final entry.
        if !absolute.Contains("..", StringComparison.Ordinal) { return absolute }
        for component in absolute.Split([]char{Path.DirectorySeparatorChar, Path.AltDirectorySeparatorChar}) {
            if component != ".." { continue }
            let parent = Path.GetDirectoryName(trimmed)!!
            let resolved = Path.Combine(RealPath(parent, token), name)
            return if Path.EndsInDirectorySeparator(absolute) { resolved + Path.DirectorySeparatorChar } else { resolved }
        }
        return absolute
    }

    private func Absolute(path string) string {
        if path.Contains('\0') { throw ArgumentException("A workspace path must not contain NUL.", nameof(path)) }
        if !Path.IsPathFullyQualified(path) { throw ArgumentException("Local execution requires an absolute path.", nameof(path)) }
        return path
    }
}
