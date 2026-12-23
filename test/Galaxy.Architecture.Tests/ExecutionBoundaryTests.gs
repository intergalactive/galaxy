package Galaxy.Architecture.Tests

import Galaxy.Architecture.Metadata
import System
import System.Collections.Generic
import System.IO
import System.Reflection.Metadata
import Xunit

public class ExecutionBoundaryTests {
    @Fact
    public func RuntimeUsesExecutionBoundary() {
        let paths = File.ReadAllLines(Path.Combine(AppContext.BaseDirectory, "registration-guard-products.txt"))
        let violations = List[string]()
        var scanned = 0
        for path in paths {
            using let image = ManagedAssembly(path)
            if LayeringRules.Classify(image.Name) is Tier.Base or Tier.Core or Tier.Leaf or Tier.Assembly or Tier.Host {
                scanned++
                violations.AddRange(Check(image))
            }
        }
        Assert.True(scanned >= 5)
        Assert.True(violations.Count == 0, string.Join("\n", violations))
    }

    @Fact
    public func DirectCallsAndMethodGroupsAreRejected() {
        using let image = ManagedAssembly(Path.Combine(AppContext.BaseDirectory, "ExecutionBypassFixture.dll"))
        let violations = Check(image)
        Assert.Equal(3, violations.Count)
        Assert.Contains(violations, violation -> violation.Contains("::Launch calls System.Diagnostics.Process::Start"))
        Assert.Contains(violations, violation -> violation.Contains("::View calls System.IO.File::OpenRead"))
        Assert.Contains(violations, violation -> violation.Contains("::DeferredView calls System.IO.File::OpenRead"))
    }

    private func Check(image ManagedAssembly) List[string] {
        let violations = List[string]()
        let resolver = UninstantiatedTypeNames(image)
        for handle in image.Metadata.MethodDefinitions {
            let method = image.Metadata.GetMethodDefinition(handle)
            let owner = image.TypeName(image.Metadata.GetTypeDefinition(method.GetDeclaringType()))
            let name = image.Metadata.GetString(method.Name)
            let native = method.GetImport()
            if !native.Name.IsNil {
                let entry = image.Metadata.GetString(native.Name)
                if IsNativeBoundary(entry) && !AllowedNative(image.Name, owner, entry) {
                    violations.Add("${image.Name}: $owner::$name imports $entry")
                }
            }
            if let body = ILDecoder.Decode(image, method) {
                for instruction in body.Instructions {
                    if !instruction.IsCall && instruction.OpCode != ILOpCode.Ldftn &&
                        instruction.OpCode != ILOpCode.Ldvirtftn { continue }
                    if let call = resolver.ResolveCallInfo(instruction.OpCode, instruction.Token) {
                        if IsBoundary(call.Target) && !Allowed(image.Name, owner.Split('+', 2)[0], name, call.Target) {
                            violations.Add("${image.Name}: $owner::$name calls ${call.Target.FullKey()}")
                        }
                    }
                }
            }
        }
        return violations
    }

    private func IsBoundary(call CallTarget) bool {
        let name = call.MethodName
        return switch call.DeclaringType {
            case "System.Diagnostics.Process": name == "Start"
            case "System.IO.File" or "System.IO.Directory" or "System.IO.FileInfo" or "System.IO.DirectoryInfo" or
                "System.IO.FileSystemInfo" or "System.IO.FileSystemWatcher":
                !(name is "GetCurrentDirectory" or "get_FullName" or "get_Name" or "get_Extension" or "ToString")
            case "System.IO.Enumeration.FileSystemEnumerable`1" or "System.IO.Enumeration.FileSystemEnumerator`1":
                name == ".ctor"
            case "System.IO.FileStream" or "System.IO.StreamReader" or "System.IO.StreamWriter": name == ".ctor" &&
                call.FullKey().Contains("(String")
            case "System.IO.MemoryMappedFiles.MemoryMappedFile": name == "CreateFromFile"
            case "System.Security.Cryptography.X509Certificates.X509Certificate2Collection": name.EndsWith("FromPemFile")
            case "Galaxy.Base.Processes.ProcessContainment": name == "StartAsync"
            case "Galaxy.Runtime.Core.IExecutionTarget": name is "SpawnAsync" or "Files"
            case "Galaxy.Base.IO.AtomicFileWriter" or "Galaxy.Base.IO.AtomicFileRead" or "Galaxy.Base.IO.AdvisoryFileLock": true
            default: false
        }
    }

    private func IsNativeBoundary(entry string) bool ->
        entry is "posix_spawn" or "posix_spawnp" or "fork" or "execve" or "execvp" or "CreateProcessW" or
            "CreateProcessA" or "CreateFileW" or "CreateFileA" or "NtCreateFile" or "open" or "openat" or
            "fopen" or "opendir" or "realpath" or "readlink"

    private func AllowedNative(assembly string, owner string, entry string) bool {
        if assembly != "Galaxy.Base" { return false }
        return switch owner {
            case "Galaxy.Base.Processes.UnixSpawnNative": entry == "posix_spawnp"
            case "Galaxy.Base.Processes.WindowsNative": entry is "CreateProcessW" or "CreateFileW"
            case "Galaxy.Base.IO.AtomicFileWriter": entry == "realpath"
            case "Galaxy.Base.IO.UnixAtomicFile" or "Galaxy.Base.IO.UnixFilePermissions": entry is "open" or "openat"
            case "Galaxy.Base.IO.ProcessLogDirectory": entry == "openat"
            case "Galaxy.Base.IO.WindowsAtomicFile": entry is "CreateFileW" or "NtCreateFile"
            default: false
        }
    }

    private func Allowed(assembly string, owner string, method string, call CallTarget) bool {
        if assembly == "Galaxy.Runtime.Core" {
            return (owner == "Galaxy.Runtime.Core.LocalWorkspaceFiles" && call.DeclaringType.StartsWith("System.IO.")) ||
                (owner == "Galaxy.Runtime.Core.LocalExecutionTarget" &&
                    call.DeclaringType == "Galaxy.Base.Processes.ProcessContainment") ||
                (call.DeclaringType == "Galaxy.Runtime.Core.IExecutionTarget" &&
                    ((owner == "Galaxy.Runtime.Core.ExecutionRouter" && call.MethodName == "SpawnAsync") ||
                     (owner == "Galaxy.Runtime.Core.BoundExecutionTarget" && call.MethodName == "Files")))
        }
        if assembly == "galaxy-runtime" {
            // Standalone startup applies the wrapper's -C option before starting the runtime.
            return owner == "Galaxy.Runtime.Host.WrapperCommand" && method == "Run" &&
                call.DeclaringType == "System.IO.Directory" && call.MethodName == "SetCurrentDirectory"
        }
        if assembly != "Galaxy.Base" { return false }
        if owner == "Galaxy.Base.Processes.SupervisorHost" {
            return method == "Start" && call.DeclaringType == "System.Diagnostics.Process"
        }
        if owner == "Galaxy.Base.Processes.ProcessContainment" && call.DeclaringType == owner {
            return method == "StartAsync"
        }
        if owner == "Galaxy.Base.Processes.UnixTree" {
            // Fixed /proc paths only: Linux process containment and reaping.
            return call.DeclaringType is "System.IO.File" or "System.IO.Directory"
        }
        if call.DeclaringType == "System.Diagnostics.Process" || call.DeclaringType == "Galaxy.Base.Processes.ProcessContainment" {
            return false
        }
        return switch owner {
            // Persistence primitives and runtime-private data and log stores.
            case "Galaxy.Base.IO.AtomicFileWriter" or "Galaxy.Base.IO.AtomicFileRead" or
                "Galaxy.Base.IO.AtomicFileExpectation" or "Galaxy.Base.IO.AdvisoryFileLock" or
                "Galaxy.Base.IO.UnixAtomicFile" or "Galaxy.Base.IO.WindowsAtomicFile" or "Galaxy.Base.IO.StartupTempDirectory" or
                "Galaxy.Base.IO.ProcessLogFiles" or "Galaxy.Base.Configuration.PersistenceLayout" or
                "Galaxy.Base.Configuration.JsonFileStore": true
            // Host config-source validation and pinned reads, before an engine exists.
            // Route these through the host target when startup configuration loading is moved behind the seam.
            case "Galaxy.Base.Configuration.LaunchArguments": call.DeclaringType == "System.IO.Directory" && call.MethodName == "Exists"
            case "Galaxy.Base.Configuration.SettingsResolution":
                call.DeclaringType == "Galaxy.Base.IO.AtomicFileRead" || call.DeclaringType == "Galaxy.Base.IO.AdvisoryFileLock"
            default: false
        }
    }
}
