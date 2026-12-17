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
}
