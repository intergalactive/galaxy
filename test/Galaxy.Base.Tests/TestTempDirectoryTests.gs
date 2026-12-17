package Galaxy.Base.Tests

import Galaxy.Testing.Common
import System
import System.IO
import Xunit

public class TestTempDirectoryTests {
    @OsFact(TestOs.Unix, "Unix file permission mode 0700 is checked only on Linux and macOS.")
    public func UnixTempDirectory_HasOwnerOnlyMode0700_AndDeletesOnDispose() {
        var dirPath = ""
        {
            using let temp = TestTempDirectory("mode-check")
            dirPath = temp.Path
            Assert.True(Directory.Exists(dirPath))

            let expected = UnixFileMode.UserRead | UnixFileMode.UserWrite | UnixFileMode.UserExecute
            let actual = File.GetUnixFileMode(dirPath)
            Assert.Equal(expected, actual)
        }
        Assert.False(Directory.Exists(dirPath))
    }

    @Fact
    public func TempDirectory_IsCreatedDirectlyUnderTempPath_Writable_AndCleanedUpOnDispose() {
        var dirPath = ""
        {
            using let temp = TestTempDirectory("cleanup-check")
            dirPath = temp.Path
            let parentDir = Path.TrimEndingDirectorySeparator(Path.GetDirectoryName(dirPath) ?? "")
            let tempRoot = Path.TrimEndingDirectorySeparator(Path.GetTempPath())
            Assert.Equal(tempRoot, parentDir)

            let filePath = temp.ChildPath("data.txt")
            File.WriteAllText(filePath, "hello")
            Assert.True(File.Exists(filePath))
        }
        Assert.False(Directory.Exists(dirPath))
    }

    @OsFact(TestOs.Unix, "Directory symlink cleanup without following reparse points is tested on Unix where unprivileged symlinks are always permitted.")
    public func Dispose_DoesNotFollowDirectorySymlinkOrModifyExternalReadOnlyTarget() {
        using let external = TestTempDirectory("external-target")
        let externalFile = external.ChildPath("protected.txt")
        File.WriteAllText(externalFile, "do-not-touch")
        File.SetAttributes(externalFile, File.GetAttributes(externalFile) | FileAttributes.ReadOnly)

        var innerPath = ""
        {
            using let inner = TestTempDirectory("symlink-owner")
            innerPath = inner.Path
            let linkPath = inner.ChildPath("link-to-external")
            let _ = Directory.CreateSymbolicLink(linkPath, external.Path)
            Assert.True(Directory.Exists(linkPath))
        }

        Assert.False(Directory.Exists(innerPath))
        Assert.True(Directory.Exists(external.Path))
        Assert.True(File.Exists(externalFile))
        Assert.Equal("do-not-touch", File.ReadAllText(externalFile))
        Assert.True((File.GetAttributes(externalFile) & FileAttributes.ReadOnly) != FileAttributes.None)
    }

    @OsFact(TestOs.Unix, "Symlink cycle cleanup is tested on Unix where unprivileged symlinks are always permitted.")
    public func Dispose_WithSymlinkCycle_CompletesPromptlyAndDeletesTempDirectory() {
        var dirPath = ""
        {
            using let temp = TestTempDirectory("symlink-cycle")
            dirPath = temp.Path
            let nested = temp.ChildPath("nested")
            let _ = Directory.CreateDirectory(nested)
            let cycleLink = Path.Combine(nested, "back-to-root")
            let _ = Directory.CreateSymbolicLink(cycleLink, dirPath)
        }
        Assert.False(Directory.Exists(dirPath))
    }
}
