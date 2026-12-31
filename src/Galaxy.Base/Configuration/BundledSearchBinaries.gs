package Galaxy.Base.Configuration

import System
import System.IO
import System.Runtime.InteropServices

internal shared class BundledSearchBinaries {
    internal prop Platform string {
        get -> if OperatingSystem.IsWindows() { "win32" } else if OperatingSystem.IsMacOS() { "darwin" }
            else if RuntimeInformation.RuntimeIdentifier.Contains("musl", StringComparison.OrdinalIgnoreCase) { "linuxmusl" }
            else { "linux" }
    }

    internal prop ArchitectureName string {
        get -> switch RuntimeInformation.ProcessArchitecture {
            case Architecture.X64: "x64"
            case Architecture.Arm64: "arm64"
            default: ""
        }
    }

    internal func DirectoryPath(root string, name string) string? {
        let arch = ArchitectureName
        if arch == "" { return nil }
        return Path.Combine(root, name, "bin", "$Platform-$arch")
    }

    internal func IsValid(root string) bool ->
        IsExecutable(root, "ripgrep", "rg") && IsExecutable(root, "tgrep", "tgrep")

    internal prop RipgrepName string -> BinaryName("rg")

    private func BinaryName(name string) string -> if OperatingSystem.IsWindows() { "$name.exe" } else { name }

    private func IsExecutable(root string, directory string, name string) bool {
        guard let assets = DirectoryPath(root, directory) else { return false }
        return IsExecutableFile(Path.Combine(assets, BinaryName(name)))
    }

    internal func IsExecutableFile(path string) bool {
        if !File.Exists(path) { return false }
        if OperatingSystem.IsWindows() { return true }
        try {
            return (File.GetUnixFileMode(path) & (UnixFileMode.UserExecute | UnixFileMode.GroupExecute |
                UnixFileMode.OtherExecute)) != UnixFileMode.None
        } catch (IOException) { return false }
          catch (UnauthorizedAccessException) { return false }
    }
}
