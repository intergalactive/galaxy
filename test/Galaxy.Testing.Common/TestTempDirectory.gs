package Galaxy.Testing.Common

import System
import System.IO
import System.Threading

public class TestTempDirectory : IDisposable {
    private var disposed int32 = 0

    public prop Path string

    public init() {
        Path = CreateDirectory("galaxy-test")
    }

    public init(prefix string) {
        if string.IsNullOrWhiteSpace(prefix) {
            throw ArgumentException("Prefix must be non-empty.", "prefix")
        }
        Path = CreateDirectory(prefix.Trim())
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

    private func CreateDirectory(prefix string) string {
        let baseRoot = System.IO.Path.Combine(System.IO.Path.GetTempPath(), "galaxy-tests")
        let _ = Directory.CreateDirectory(baseRoot)
        let dirPath = System.IO.Path.Combine(baseRoot, "$prefix-${Guid.NewGuid():N}")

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
                ClearReadOnlyAttributes(dirPath)
                Directory.Delete(dirPath, true)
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

    private func ClearReadOnlyAttributes(dirPath string) {
        try {
            let dirInfo = DirectoryInfo(dirPath)
            if (dirInfo.Attributes & FileAttributes.ReadOnly) != FileAttributes.None {
                dirInfo.Attributes = dirInfo.Attributes & ~FileAttributes.ReadOnly
            }
            for entry in dirInfo.EnumerateFileSystemInfos("*", SearchOption.AllDirectories) {
                if (entry.Attributes & FileAttributes.ReadOnly) != FileAttributes.None {
                    entry.Attributes = entry.Attributes & ~FileAttributes.ReadOnly
                }
            }
        } catch (Exception) { }
    }
}
