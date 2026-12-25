package Galaxy.Testing.Common

import System
import System.Collections.Generic
import System.IO
import System.Threading

public class TestTempDirectory : IDisposable {
    private var disposed int32 = 0

    public prop Path string

    public init() {
        Path = CreateDirectory("galaxy-test")
    }

    public init(prefix string, parentDirectory string? = nil) {
        if string.IsNullOrWhiteSpace(prefix) {
            throw ArgumentException("Prefix must be non-empty.", "prefix")
        }
        Path = CreateDirectory("galaxy-test-${prefix.Trim()}", parentDirectory)
    }

    public func ChildPath(relativePath string) string {
        ArgumentException.ThrowIfNullOrWhiteSpace(relativePath, "relativePath")
        return System.IO.Path.Combine(Path, relativePath)
    }

    public func Dispose() {
        if Interlocked.Exchange(ref disposed, 1) != 0 {
            return
        }
        DeleteDirectoryBestEffort(Path)
    }

    private func CreateDirectory(prefix string, parentDirectory string? = nil) string {
        let dirPath = System.IO.Path.Combine(parentDirectory ?? System.IO.Path.GetTempPath(), "$prefix-${Guid.NewGuid():N}")

        if OperatingSystem.IsWindows() {
            let _ = Directory.CreateDirectory(dirPath)
        } else {
            let ownerOnly = UnixFileMode.UserRead | UnixFileMode.UserWrite | UnixFileMode.UserExecute
            let _ = Directory.CreateDirectory(dirPath, ownerOnly)
            File.SetUnixFileMode(dirPath, ownerOnly)
        }
        return dirPath
    }

    private func DeleteDirectoryBestEffort(dirPath string) {
        if !Directory.Exists(dirPath) {
            return
        }
        for attempt in 0 ... 5 {
            try {
                DeleteTreeWithoutFollowingLinks(dirPath)
                return
            } catch (IOException) {
                if attempt == 4 {
                    return
                }
                Thread.Sleep(50)
            } catch (UnauthorizedAccessException) {
                if attempt == 4 {
                    return
                }
                Thread.Sleep(50)
            }
        }
    }

    private func DeleteTreeWithoutFollowingLinks(rootPath string) {
        if !Directory.Exists(rootPath) {
            return
        }
        let rootInfo = DirectoryInfo(rootPath)
        if IsReparsePoint(rootInfo) {
            DeleteLinkOnly(rootInfo)
            return
        }

        let toVisit = Stack[DirectoryInfo]()
        let dirsBottomUp = Stack[DirectoryInfo]()
        toVisit.Push(rootInfo)

        while toVisit.Count > 0 {
            let current = toVisit.Pop()
            ClearReadOnlyIfNeeded(current)
            dirsBottomUp.Push(current)

            for entry in current.EnumerateFileSystemInfos() {
                if IsReparsePoint(entry) {
                    // Never follow symlinks/junctions or mutate attributes on external targets.
                    DeleteLinkOnly(entry)
                } else if entry is DirectoryInfo subDir {
                    toVisit.Push(subDir)
                } else {
                    ClearReadOnlyIfNeeded(entry)
                    File.Delete(entry.FullName)
                }
            }
        }

        while dirsBottomUp.Count > 0 {
            let dir = dirsBottomUp.Pop()
            ClearReadOnlyIfNeeded(dir)
            Directory.Delete(dir.FullName, false)
        }
    }

    private func DeleteLinkOnly(entry FileSystemInfo) {
        if OperatingSystem.IsWindows() {
            if entry is DirectoryInfo {
                Directory.Delete(entry.FullName, false)
            } else {
                File.Delete(entry.FullName)
            }
        } else {
            File.Delete(entry.FullName)
        }
    }

    private func IsReparsePoint(entry FileSystemInfo) bool {
        return (entry.Attributes & FileAttributes.ReparsePoint) != FileAttributes.None || entry.LinkTarget != nil
    }

    private func ClearReadOnlyIfNeeded(entry FileSystemInfo) {
        if (entry.Attributes & FileAttributes.ReadOnly) != FileAttributes.None {
            entry.Attributes = entry.Attributes & ~FileAttributes.ReadOnly
        }
    }
}
