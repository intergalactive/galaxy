package Spike.S11.Tests

import Galaxy.Testing.Common
import System.IO
import Xunit

public class S7AotManifestTests {
    @OsTheory(TestOs.Unix, "Unprivileged symlink creation is not guaranteed on Windows.")
    @InlineData(true)
    @InlineData(false)
    public func Write_RejectsFileAndDirectorySymlinksBeforeCreatingManifest(directoryLink bool) {
        using let temp = TestTempDirectory("s7-manifest-links")
        let publish = temp.ChildPath("publish")
        Directory.CreateDirectory(publish)
        let target = temp.ChildPath("target")
        let executable = Path.Combine(publish, "Spike.S7.Combined")
        File.WriteAllText(executable, "example")
        let link = Path.Combine(publish, "unexpected")
        if directoryLink {
            Directory.CreateDirectory(target)
            File.WriteAllText(Path.Combine(target, "should-not-be-read"), "example")
            Directory.CreateSymbolicLink(link, target)
        } else {
            File.WriteAllText(target, "example")
            File.CreateSymbolicLink(link, target)
        }
        let manifest = temp.ChildPath("aot-manifest.json")
        let error = Assert.Throws[IOException](() -> S7AotManifest.Write(manifest, "commit", "rid", executable))
        Assert.Contains("Symlinks and reparse points", error.Message)
        Assert.Contains(link, error.Message)
        Assert.False(File.Exists(manifest))
    }
}
