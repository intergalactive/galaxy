package Galaxy.Runtime.Core

import Galaxy.Base
import Galaxy.Base.Processes
import System
import System.Collections.Generic
import System.ComponentModel
import System.Diagnostics.CodeAnalysis
import System.IO

internal shared class ContainmentHelper {
    internal prop FileName string -> if OperatingSystem.IsWindows() { "galaxy-runtime.exe" } else { "galaxy-runtime" }

    internal func Resolve(overridePath string?, runtimeModulePath string?) (ContainmentLaunch?, string, string?) {
        let packaged = DefaultPath(runtimeModulePath)
        let path = overridePath ?? packaged
        if !Path.IsPathFullyQualified(path) { return (nil, path, "not found") }
        try {
            let file = Path.GetFullPath(path)
            let hostPath = if OperatingSystem.IsLinux() { "/proc/self/exe" } else { Environment.ProcessPath }
            using let image = ExecutableImage.OpenHelper(file, hostPath)
            let environment = HelperEnvironment()
            let launch = ContainmentLaunch(file, workingDirectory: Path.GetDirectoryName(file), environment: environment)
            // Do not run an override as its own owner or search the current directory.
            if !Path.IsPathFullyQualified(packaged) { return (nil, path, "not executable") }
            let owner = ContainmentLaunch(Path.GetFullPath(packaged), workingDirectory: Path.GetDirectoryName(packaged),
                                          environment: environment)
            if owner.FileName == launch.FileName {
                owner.BindImage(image.Identity)
            } else {
                try {
                    using let packagedImage = ExecutableImage.OpenHelper(owner.FileName, hostPath)
                    owner.BindImage(packagedImage.Identity)
                } catch (FileNotFoundException) {
                    return (nil, path, "not executable")
                } catch (DirectoryNotFoundException) {
                    return (nil, path, "not executable")
                }
            }
            let version = ParseVersion(ContainmentProbe.Run(launch, owner, image.Identity))
            if version == nil { return (nil, path, "not executable") }
            if version != BuildIdentity.Version {
                return (nil, path, "version $version does not match runtime ${BuildIdentity.Version}")
            }
            image.VerifyUnchanged()
            launch.BindImage(image.Identity)
            return (launch, path, nil)
        } catch (FileNotFoundException) {
            return (nil, path, "not found")
        } catch (DirectoryNotFoundException) {
            return (nil, path, "not found")
        } catch (Win32Exception) {
            return (nil, path, "not executable")
        } catch (IOException) {
            return (nil, path, "not executable")
        } catch (UnauthorizedAccessException) {
            return (nil, path, "not executable")
        } catch (ArgumentException) {
            return (nil, path, "not executable")
        } catch (BadImageFormatException) {
            return (nil, path, "not executable")
        } catch (PlatformNotSupportedException) {
            return (nil, path, "not executable")
        }
    }

    @UnconditionalSuppressMessage("SingleFile", "IL3000", Justification: "An embedded native host supplies its loaded module path.")
    private func DefaultPath(runtimeModulePath string?) string {
        let module = runtimeModulePath ?? typeof(RuntimeCore).Assembly.Location
        let directory = if Path.IsPathFullyQualified(module) { Path.GetDirectoryName(module) } else { nil }
        return if directory == nil { FileName } else { Path.Combine(directory, FileName) }
    }

    @UnconditionalSuppressMessage("SingleFile", "IL3000", Justification: "Native hosting does not require the managed framework root.")
    private func HelperEnvironment() Dictionary[string, string?] {
        let variables = Dictionary[string, string?]()
        if OperatingSystem.IsWindows() {
            variables["SystemRoot"] = Path.GetDirectoryName(Environment.SystemDirectory)
        }
        // A framework-dependent helper can use the same installed framework,
        // without propagating host-controlled DOTNET_ROOT or loader variables.
        let runtime = Path.GetDirectoryName(typeof(object).Assembly.Location) ?? ""
        if Path.IsPathFullyQualified(runtime) {
            let framework = Path.GetDirectoryName(Path.TrimEndingDirectorySeparator(runtime))
            let sharedPath = if framework != nil { Path.GetDirectoryName(framework) } else { nil }
            if Path.GetFileName(framework) == "Microsoft.NETCore.App" && Path.GetFileName(sharedPath) == "shared" {
                variables["DOTNET_ROOT"] = Path.GetDirectoryName(sharedPath)
            }
        }
        return variables
    }

    private func ParseVersion(output string?) string? {
        if output == nil { return nil }
        let reply = output.TrimEnd('\r', '\n')
        let prefix = ProcessContainment.SupervisorArgument + " "
        if !reply.StartsWith(prefix, StringComparison.Ordinal) { return nil }
        let version = reply.Substring(prefix.Length)
        if version.Length == 0 { return nil }
        for c in version {
            if !char.IsAsciiLetterOrDigit(c) && c != '.' && c != '-' && c != '+' { return nil }
        }
        return version
    }
}
