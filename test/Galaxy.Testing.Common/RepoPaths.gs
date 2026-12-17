package Galaxy.Testing.Common

import System
import System.IO
import System.Runtime.InteropServices

public shared class RepoPaths {
    public func FindRepoRoot() string {
        var current string? = AppContext.BaseDirectory
        while current != nil && current.Length > 0 {
            if File.Exists(Path.Combine(current, "Galaxy.slnx")) &&
               File.Exists(Path.Combine(current, "global.json")) {
                return current
            }
            let parent = Directory.GetParent(current)
            current = parent?.FullName
        }
        throw InvalidOperationException(
            "Unable to locate repository root containing Galaxy.slnx and global.json starting from '${AppContext.BaseDirectory}'."
        )
    }

    public func ResolveDotnetPath() string {
        let hostPath = Environment.GetEnvironmentVariable("DOTNET_HOST_PATH")
        if hostPath != nil && !string.IsNullOrWhiteSpace(hostPath) && File.Exists(hostPath) {
            return hostPath
        }
        let processPath = Environment.ProcessPath
        if processPath != nil && !string.IsNullOrWhiteSpace(processPath) {
            let name = Path.GetFileNameWithoutExtension(processPath)
            if string.Equals(name, "dotnet", StringComparison.OrdinalIgnoreCase) && File.Exists(processPath) {
                return processPath
            }
        }
        return "dotnet"
    }

    public func GetCurrentPortableRid() string {
        let arch = switch RuntimeInformation.OSArchitecture {
            case Architecture.X64: "x64"
            case Architecture.Arm64: "arm64"
            default: RuntimeInformation.OSArchitecture.ToString().ToLowerInvariant()
        }
        if OperatingSystem.IsWindows() {
            return "win-$arch"
        }
        if OperatingSystem.IsMacOS() {
            return "osx-$arch"
        }
        if OperatingSystem.IsLinux() {
            let rid = RuntimeInformation.RuntimeIdentifier
            let isMusl = rid.Contains("musl", StringComparison.OrdinalIgnoreCase) ||
                         rid.Contains("alpine", StringComparison.OrdinalIgnoreCase) ||
                         IsCurrentProcessUsingMusl()
            if isMusl {
                return "linux-musl-$arch"
            }
            return "linux-$arch"
        }
        return RuntimeInformation.RuntimeIdentifier
    }

    private func IsCurrentProcessUsingMusl() bool {
        try {
            if File.Exists("/proc/self/maps") {
                let maps = File.ReadAllText("/proc/self/maps")
                return maps.Contains("ld-musl-", StringComparison.OrdinalIgnoreCase) ||
                       maps.Contains("libc.musl-", StringComparison.OrdinalIgnoreCase)
            }
        } catch (Exception) { }
        return false
    }
}
