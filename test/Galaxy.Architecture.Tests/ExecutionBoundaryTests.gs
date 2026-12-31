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
        Assert.Equal(13, violations.Count)
        Assert.Contains(violations, violation -> violation.Contains("::Launch calls System.Diagnostics.Process::Start"))
        Assert.Contains(violations, violation -> violation.Contains("::View calls System.IO.File::OpenRead"))
        Assert.Contains(violations, violation -> violation.Contains("::DeferredView calls System.IO.File::OpenRead"))
        Assert.Contains(violations, violation -> violation.Contains("::Archive calls System.IO.Compression.ZipFile::OpenRead"))
        Assert.Contains(violations, violation -> violation.Contains("::DirectLocal calls Galaxy.Runtime.Core.LocalWorkspaceFiles::ReadHostText"))
        Assert.Contains(violations, violation -> violation.Contains("::DirectTarget calls Galaxy.Runtime.Core.LocalExecutionTarget::SpawnAsync"))
        Assert.Contains(violations, violation -> violation.Contains("::DirectLaunch calls Galaxy.Base.Processes.SupervisorHost::Start"))
        Assert.Contains(violations, violation -> violation.Contains("::DirectNative calls Galaxy.Base.Processes.WindowsNative::CreateProcess"))
        Assert.Contains(violations, violation -> violation.Contains("::DirectBaseline calls Galaxy.Base.IO.UnixAtomicFile::CaptureBaseline"))
        Assert.Contains(violations, violation -> violation.Contains("::NativeShell imports system"))
        Assert.Contains(violations, violation -> violation.Contains("::NativePipe imports popen"))
        Assert.Contains(violations, violation -> violation.Contains("::Shell calls Tool::NativeShell"))
        Assert.Contains(violations, violation -> violation.Contains("::ShellPipe calls Tool::NativePipe"))
    }

    private func Check(image ManagedAssembly) List[string] {
        let violations = List[string]()
        let resolver = UninstantiatedTypeNames(image)
        let stateMachines = resolver.MapAsyncStateMachines(SignatureNames(image, true))
        let forbiddenImports = HashSet[string](StringComparer.Ordinal)
        for handle in image.Metadata.MethodDefinitions {
            let method = image.Metadata.GetMethodDefinition(handle)
            let native = method.GetImport()
            if native.Name.IsNil { continue }
            let entry = image.Metadata.GetString(native.Name)
            let owner = image.TypeName(image.Metadata.GetTypeDefinition(method.GetDeclaringType()))
            if IsNativeBoundary(entry) && !AllowedNative(image.Name, owner, entry) {
                let name = image.Metadata.GetString(method.Name)
                violations.Add("${image.Name}: $owner::$name imports $entry")
                if let importCall = resolver.ResolveCallInfo(ILOpCode.Call, EntityHandle(handle)) {
                    let _ = forbiddenImports.Add(importCall.Target.FullKey())
                }
            }
        }
        for handle in image.Metadata.MethodDefinitions {
            let method = image.Metadata.GetMethodDefinition(handle)
            let owner = image.TypeName(image.Metadata.GetTypeDefinition(method.GetDeclaringType()))
            let name = image.Metadata.GetString(method.Name)
            let logicalOwner = if name == "MoveNext" && stateMachines.TryGetValue(owner, out let site) {
                site.TypeName
            } else { owner.Split('+', 2)[0] }
            let logicalName = if name == "MoveNext" && stateMachines.TryGetValue(owner, out let origin) { origin.MethodName } else { name }
            if let body = ILDecoder.Decode(image, method) {
                for instruction in body.Instructions {
                    if !instruction.IsCall && instruction.OpCode != ILOpCode.Ldftn &&
                        instruction.OpCode != ILOpCode.Ldvirtftn { continue }
                    if let call = resolver.ResolveCallInfo(instruction.OpCode, instruction.Token) {
                        let key = call.Target.FullKey()
                        if forbiddenImports.Contains(key) ||
                            (IsBoundary(image.Name, call.Target) && !Allowed(image.Name, logicalOwner, logicalName, call.Target)) {
                            violations.Add("${image.Name}: $owner::$name calls $key")
                        }
                    }
                }
            }
        }
        return violations
    }

    private func IsBoundary(assembly string, call CallTarget) bool {
        // A friend assembly must not gain a second route through Base's persistence helpers.
        if assembly != "Galaxy.Base" && call.DeclaringType.StartsWith("Galaxy.Base.IO.", StringComparison.Ordinal) { return true }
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
            case "System.IO.Compression.ZipFile" or "System.IO.Compression.ZipFileExtensions": true
            case "UglyToad.PdfPig.PdfDocument": name == "Open" && call.FullKey().Contains("(String")
            case "System.Security.Cryptography.X509Certificates.X509Certificate2Collection" or
                "System.Security.Cryptography.X509Certificates.X509Certificate2": name.EndsWith("FromPemFile")
            case "Galaxy.Base.Processes.ProcessContainment": name is "StartAsync" or "RunSupervisorAsync"
            case "Galaxy.Base.Processes.ContainmentSupervisor": name is "StartAsync" or "SuperviseUnixAsync"
            case "Galaxy.Base.Processes.SupervisorHost": name == "Start"
            case "Galaxy.Base.Processes.UnixTree": name is "Start" or "SpawnGroup"
            case "Galaxy.Base.Processes.UnixSpawnNative": name is "Spawn" or "MacSpawn" or "LinuxSpawn"
            case "Galaxy.Base.Processes.LinuxProcfs": true
            case "Galaxy.Base.Processes.WindowsContainment": name is "StartHost" or "SuperviseAsync" or "StartProbe"
            case "Galaxy.Base.Processes.WindowsNative": name is "CreateProcess" or "OpenFile" or "ResumeThread"
            case "Galaxy.Base.Processes.ContainmentProbe": name is "Run" or "RunOwnerAsync"
            case "Galaxy.Base.Processes.ExecutableImage": name is "Open" or "OpenHelper" or "OpenVerified"
            case "Galaxy.Runtime.Core.ContainmentHelper": name == "Resolve"
            case "Galaxy.Runtime.Core.IExecutionTarget" or "Galaxy.Runtime.Core.LocalExecutionTarget": name is "SpawnAsync" or "Files"
            case "Galaxy.Runtime.Core.LocalWorkspaceFiles": true
            case "Galaxy.Base.IO.UnixAtomicFile": name is "OpenWorkspaceFile" or "RenameWorkspaceEntry"
            case "Galaxy.Base.IO.AtomicFileWriter" or "Galaxy.Base.IO.AtomicFileRead" or "Galaxy.Base.IO.AdvisoryFileLock": true
            default: false
        }
    }

    private func IsNativeBoundary(entry string) bool ->
        entry is "posix_spawn" or "posix_spawnp" or "fork" or "execve" or "execvp" or
            "system" or "popen" or "_system" or "_wsystem" or "_popen" or "_wpopen" or "CreateProcessW" or
            "CreateProcessA" or "CreateFileW" or "CreateFileA" or "NtCreateFile" or "open" or "openat" or
            "fopen" or "opendir" or "realpath" or "readlink" or "faccessat" or "renameat2" or "renameatx_np" or
            "SystemNative_Open" or "SystemNative_OpenAt" or "SystemNative_OpenDir"

    private func AllowedNative(assembly string, owner string, entry string) bool {
        if entry == "faccessat" {
            return (assembly == "Galaxy.Runtime.Core" && owner == "Galaxy.Runtime.Core.ShellResolver") ||
                (assembly == "Galaxy.Sdk" && owner == "Galaxy.Sdk.SdkWorkingDirectory")
        }
        if assembly != "Galaxy.Base" { return false }
        return switch owner {
            case "Galaxy.Base.Processes.UnixSpawnNative": entry == "posix_spawnp"
            case "Galaxy.Base.Processes.LinuxProcfs": entry is "SystemNative_Open" or "SystemNative_OpenDir"
            case "Galaxy.Base.Processes.WindowsNative": entry is "CreateProcessW" or "CreateFileW"
            case "Galaxy.Base.Processes.ExecutableImage": entry == "open"
            case "Galaxy.Base.IO.AtomicFileWriter": entry == "realpath"
            case "Galaxy.Base.IO.UnixAtomicFile":
                entry is "open" or "openat" or "renameat2" or "renameatx_np" or "SystemNative_Open" or "SystemNative_OpenAt"
            case "Galaxy.Base.IO.UnixFilePermissions": entry is "open" or "openat" or "SystemNative_Open" or "SystemNative_OpenAt"
            case "Galaxy.Base.IO.ProcessLogDirectory": entry is "openat" or "SystemNative_OpenAt"
            case "Galaxy.Base.IO.AdvisoryFileLock": entry == "SystemNative_OpenAt"
            case "Galaxy.Base.IO.WindowsAtomicFile": entry is "CreateFileW" or "NtCreateFile"
            default: false
        }
    }

    private func Allowed(assembly string, owner string, method string, call CallTarget) bool {
        if assembly == "Galaxy.Runtime.Core" {
            if owner == "Galaxy.Runtime.Core.ViewTool" && method == "Log" {
                return (call.DeclaringType == "Galaxy.Base.IO.UnifiedDiff" && call.MethodName == "Create") ||
                    (call.DeclaringType == "Galaxy.Base.IO.UnifiedDiffResult" && call.MethodName == "get_Patch")
            }
            if call.DeclaringType == "Galaxy.Runtime.Core.ContainmentHelper" && call.MethodName == "Resolve" {
                return owner == "Galaxy.Runtime.Core.EmbeddedHostStart"
            }
            if call.DeclaringType == "Galaxy.Runtime.Core.LocalWorkspaceFiles" {
                return owner == call.DeclaringType ||
                    (owner == "Galaxy.Runtime.Core.LocalExecutionTarget" &&
                        (((method is "SpawnAsync" or "Files") && call.MethodName == "get_Instance") ||
                         (method == "SpawnAsync" && call.MethodName == "ResolveWorkingDirectory"))) ||
                    (owner == "Galaxy.Runtime.Core.FetchTrustRoots" &&
                        ((method == "LoadDirectory" && (call.MethodName is "get_Instance" or "ListHostFiles")) ||
                         (method == "Load" && (call.MethodName is "get_Instance" or "ReadHostText"))))
            }
            if call.DeclaringType == "Galaxy.Base.IO.UnixAtomicFile" {
                return owner == "Galaxy.Runtime.Core.LocalWorkspaceFiles" &&
                    (((method is "OpenRead" or "OpenWriteAsync" or "OpenRegularReadNoFollowAsync") &&
                        call.MethodName == "OpenWorkspaceFile") ||
                     (method == "RenameAsync" && call.MethodName == "RenameWorkspaceEntry"))
            }
            if call.DeclaringType == "Galaxy.Base.IO.WindowsAtomicFile" {
                return owner == "Galaxy.Runtime.Core.LocalWorkspaceFiles" && method == "OpenRegularReadNoFollowAsync" &&
                    call.MethodName == "OpenWorkspaceReadNoFollow"
            }
            if call.DeclaringType == "Galaxy.Base.IO.UnixFilePermissions" {
                return owner == "Galaxy.Runtime.Core.LocalWorkspaceFiles" &&
                    (((method is "Stat" or "InspectAsync") && call.MethodName == "ReadLink") ||
                     (method == "InspectAsync" && call.MethodName == "Read" && call.FullKey().Contains("(Microsoft.Win32.SafeHandles.SafeFileHandle)")))
            }
            if call.DeclaringType == "Galaxy.Base.IO.ProcessLogFiles" {
                return (owner is "Galaxy.Runtime.Core.ProcessLogging" or "Galaxy.Runtime.Core.ProcessFileLogSink") ||
                    (owner == "Galaxy.Runtime.Core.ShellManager" && method == "OpenLog" && call.MethodName == "EnsureDirectory")
            }
            if call.DeclaringType == "Galaxy.Base.IO.RewindBackupFiles" {
                return owner == "Galaxy.Runtime.Core.RewindBackupStore"
            }
            if owner == "Galaxy.Runtime.Core.Providers.NamedProviderRows" && method == "ReadFile" {
                return (call.DeclaringType == "Galaxy.Base.IO.AtomicFileRead" && call.MethodName == "Capture") ||
                    (call.DeclaringType == "Galaxy.Base.IO.AdvisoryFileLock" && call.MethodName == "Resolve")
            }
            if owner == "Galaxy.Runtime.Core.ContainmentHelper" {
                return method == "Resolve" &&
                    ((call.DeclaringType == "Galaxy.Base.Processes.ExecutableImage" && call.MethodName == "OpenHelper") ||
                     (call.DeclaringType == "Galaxy.Base.Processes.ContainmentProbe" && call.MethodName == "Run"))
            }
            if owner == "Galaxy.Runtime.Core.ShellResolver" && method == "IsExecutable" {
                return call.DeclaringType == "System.IO.File" && call.MethodName == "Exists"
            }
            // Runtime-host paths, not workspace files: the bundled rg directory and the session's shell logs.
            if owner == "Galaxy.Runtime.Core.ShellEnvironment" && method == "ExistingRipgrepDirectory" {
                return call.DeclaringType == "System.IO.Directory" && call.MethodName == "Exists"
            }
            // Provision and release only the host-created, empty hooks directory, never a workspace path.
            if owner == "Galaxy.Runtime.Core.WorkingDirectoryGit" && method == "RefreshAsync" {
                return (call.DeclaringType == "System.IO.Directory" && call.MethodName == "CreateTempSubdirectory") ||
                    (call.DeclaringType == "System.IO.DirectoryInfo" && call.FullKey().EndsWith("::Delete():Void"))
            }
            if owner == "Galaxy.Runtime.Core.ShellManager" && method == "OpenLog" {
                return ((call.DeclaringType == "System.IO.FileStream" || call.DeclaringType == "System.IO.StreamWriter") &&
                    call.MethodName == ".ctor") ||
                    (call.DeclaringType == "Galaxy.Base.IO.ProcessLogDirectory" && call.MethodName is (".ctor" or "Open"))
            }
            return (owner == "Galaxy.Runtime.Core.LocalWorkspaceFiles" && call.DeclaringType.StartsWith("System.IO.")) ||
                (owner == "Galaxy.Runtime.Core.LocalExecutionTarget" && method == "SpawnAsync" &&
                    ((call.DeclaringType == "Galaxy.Base.Processes.ProcessContainment" && call.MethodName == "StartAsync") ||
                     (call.DeclaringType == "System.IO.Directory" && call.MethodName == "Exists"))) ||
                (call.DeclaringType == "Galaxy.Runtime.Core.IExecutionTarget" &&
                    ((owner == "Galaxy.Runtime.Core.ExecutionRouter" && method == "SpawnAsync" && call.MethodName == "SpawnAsync") ||
                     (owner == "Galaxy.Runtime.Core.BoundExecutionTarget" && method == "Files" && call.MethodName == "Files")))
        }
        if assembly == "galaxy-runtime" {
            if call.DeclaringType == "Galaxy.Base.IO.StartupTempDirectory" {
                return (owner == "Galaxy.Runtime.Host.WrapperStartupEnvironment" && method == "Start" &&
                    (call.MethodName is ".ctor" or "get_Path" or "Dispose")) ||
                    (owner == "Galaxy.Runtime.Host.WrapperCommand" && method == "Run" && call.MethodName == "Dispose")
            }
            if call.DeclaringType == "Galaxy.Base.Processes.ProcessContainment" {
                return method == "Main" && call.MethodName == "RunSupervisorAsync"
            }
            if call.DeclaringType == "Galaxy.Base.Processes.ContainmentProbe" {
                return method == "Main" && call.MethodName == "RunOwnerAsync"
            }
            // Standalone startup applies the wrapper's -C option before starting the runtime.
            return owner == "Galaxy.Runtime.Host.WrapperCommand" && method == "Run" &&
                call.DeclaringType == "System.IO.Directory" && call.MethodName == "SetCurrentDirectory"
        }
        if assembly == "Galaxy.Runtime" {
            // These helpers transform supplied strings; the driver still opens files through the target.
            if owner == "Galaxy.Runtime.FileEffectEndings" && method == "ApplyAttributes" {
                return call.DeclaringType == "Galaxy.Base.IO.GitWildMatch" && call.MethodName == "Matches"
            }
            if owner == "Galaxy.Runtime.FileEffectDriver`3" && method == "WriteAsync" {
                return (call.DeclaringType == "Galaxy.Base.IO.UnifiedDiff" && call.MethodName == "Create") ||
                    (call.DeclaringType == "Galaxy.Base.IO.UnifiedDiffResult" && call.MethodName == "get_Patch")
            }
            return owner == "Galaxy.Runtime.RuntimeModule" &&
                ((method == "LinuxMappedPath" && call.DeclaringType == "System.IO.File" && call.MethodName == "ReadAllText") ||
                 (method == "RecoverLinuxPath" && call.DeclaringType == "Galaxy.Base.IO.UnixFilePermissions" && call.MethodName == "ReadLink"))
        }
        if assembly != "Galaxy.Base" { return false }
        if call.DeclaringType == "Galaxy.Base.Processes.LinuxProcfs" {
            return owner == call.DeclaringType || (owner == "Galaxy.Base.Processes.UnixTree" &&
                ((method == "Start" && (call.MethodName is "ReadText" or "ReadThreadChildren")) ||
                 (method == "LinuxChildren" && (call.MethodName is "ReadTaskDirectories" or "ReadThreadChildren")) ||
                 (method == "ScanLinuxParents" && call.MethodName == "ReadTaskDirectories") ||
                 (method == "TryReadLinuxIdentity" && call.MethodName == "ReadText")))
        }
        let nativeLauncher = switch call.DeclaringType {
            case "Galaxy.Base.Processes.ContainmentSupervisor":
                owner == "Galaxy.Base.Processes.ProcessContainment" &&
                ((method == "StartAsync" && call.MethodName == "StartAsync") ||
                 (method == "RunSupervisorAsync" && call.MethodName == "SuperviseUnixAsync"))
            case "Galaxy.Base.Processes.SupervisorHost":
                (owner == "Galaxy.Base.Processes.ContainmentSupervisor" && method == "StartAsync") ||
                (owner == "Galaxy.Base.Processes.ContainmentProbe" && method == "RequestAsync" && call.MethodName == "Start")
            case "Galaxy.Base.Processes.UnixTree":
                (owner == "Galaxy.Base.Processes.ContainmentSupervisor" && method == "StartTree" && call.MethodName == "Start") ||
                (owner == "Galaxy.Base.Processes.ContainmentProbe" && method == "StartUnix" && call.MethodName == "Start") ||
                (owner == call.DeclaringType && method == "Start" && call.MethodName == "SpawnGroup")
            case "Galaxy.Base.Processes.UnixSpawnNative":
                (owner == "Galaxy.Base.Processes.UnixTree" && method == "SpawnGroup") ||
                (owner == call.DeclaringType && method == "Spawn")
            case "Galaxy.Base.Processes.WindowsContainment":
                (owner == "Galaxy.Base.Processes.SupervisorHost" && method == "Start" && call.MethodName == "StartHost") ||
                (owner == "Galaxy.Base.Processes.ContainmentProbe" && method == "RunWindowsAsync" && call.MethodName == "StartProbe") ||
                (owner == "Galaxy.Base.Processes.ProcessContainment" && method == "RunSupervisorAsync" && call.MethodName == "SuperviseAsync")
            case "Galaxy.Base.Processes.WindowsNative":
                owner == "Galaxy.Base.Processes.WindowsContainment" &&
                ((method == "Create" && call.MethodName == "CreateProcess") ||
                 (method == "OpenInheritedFile" && call.MethodName == "OpenFile") ||
                 (method == "RunSupervisor" && call.MethodName == "ResumeThread"))
            default: false
        }
        if call.DeclaringType is "Galaxy.Base.Processes.ContainmentSupervisor" or "Galaxy.Base.Processes.SupervisorHost" or
            "Galaxy.Base.Processes.UnixTree" or "Galaxy.Base.Processes.UnixSpawnNative" or "Galaxy.Base.Processes.WindowsContainment" or
            "Galaxy.Base.Processes.WindowsNative" { return nativeLauncher }
        if call.DeclaringType == "Galaxy.Base.IO.UnixAtomicFile" { return false }
        if call.DeclaringType == "Galaxy.Base.Processes.ContainmentProbe" { return false }
        if call.DeclaringType == "Galaxy.Base.Processes.ExecutableImage" {
            return (owner == "Galaxy.Base.Processes.ContainmentLaunch" && method == "OpenVerifiedImage" && call.MethodName == "OpenVerified") ||
                (owner == "Galaxy.Base.Processes.ContainmentProbe" && method == "ExchangeAsync" && call.MethodName == "OpenVerified") ||
                (owner == call.DeclaringType && (method is "VerifyUnchanged" or "OpenVerified" or "OpenHelper") && call.MethodName == "Open")
        }
        if owner == "Galaxy.Base.Processes.ExecutableImage" {
            return method == "OpenHandle" && call.DeclaringType == "System.IO.File" && call.MethodName == "OpenHandle"
        }
        if owner == "Galaxy.Base.Processes.ContainmentSupervisor" && method == "StartTree" {
            // Only the null device and the supervisor's own Linux OOM setting.
            return call.DeclaringType == "System.IO.File" && (call.MethodName is "OpenHandle" or "ReadAllText" or "WriteAllText")
        }
        if owner == "Galaxy.Base.Processes.SupervisorHost" {
            return method == "Start" && call.DeclaringType == "System.Diagnostics.Process"
        }
        if owner == "Galaxy.Base.Processes.ContainmentSocketPath" {
            return ((method is "CreateShortDirectory" or "Dispose" or "UnlinkConnected") &&
                    call.DeclaringType == "System.IO.Directory" && call.MethodName == "Delete" && call.Signature == "(String):Void") ||
                (call.DeclaringType == "System.IO.File" &&
                 (((method is "CreateShortDirectory" or "OpenServer") && call.MethodName == "SetUnixFileMode") ||
                  (method == "UnlinkConnected" && call.MethodName == "Delete" && call.Signature == "(String):Void")))
        }
        if owner == "Galaxy.Base.Processes.ProcessContainment" && call.DeclaringType == owner {
            return method == "StartAsync"
        }
        if owner == "Galaxy.Base.Processes.UnixTree" {
            // Fixed /proc paths only: Linux process containment and reaping.
            return method == "Start" && call.DeclaringType == "System.IO.File" && call.MethodName == "ResolveLinkTarget"
        }
        if call.DeclaringType == "System.Diagnostics.Process" || call.DeclaringType == "Galaxy.Base.Processes.ProcessContainment" {
            return false
        }
        return switch owner {
            // Persistence primitives and runtime-private data and log stores.
            case "Galaxy.Base.IO.AtomicFileWriter" or "Galaxy.Base.IO.AtomicFileRead" or
                "Galaxy.Base.IO.AtomicFileExpectation" or "Galaxy.Base.IO.AdvisoryFileLock" or
                "Galaxy.Base.IO.UnixAtomicFile" or "Galaxy.Base.IO.WindowsAtomicFile" or "Galaxy.Base.IO.StartupTempDirectory" or
                "Galaxy.Base.IO.ProcessLogFiles" or "Galaxy.Base.IO.RewindBackupFiles" or
                "Galaxy.Base.Configuration.PersistenceLayout" or
                "Galaxy.Base.Configuration.JsonFileStore": true
            // Host config-source and replay-file validation and pinned reads, before an engine exists.
            // Route these through the host target when startup configuration loading is moved behind the seam.
            case "Galaxy.Base.Configuration.LaunchArguments": (method is "Parse" or "ValidateReplay") &&
                call.MethodName == "Exists" && call.DeclaringType == "System.IO.Directory"
            case "Galaxy.Base.Configuration.BundledSearchBinaries": method == "IsExecutable" &&
                call.DeclaringType == "System.IO.File" && call.MethodName is ("Exists" or "GetUnixFileMode")
            case "Galaxy.Base.Replay.RecordingReader": method == "Read" &&
                ((call.DeclaringType == "Galaxy.Base.IO.AtomicFileRead" && call.MethodName == "Capture") ||
                 (call.DeclaringType == "Galaxy.Base.IO.AtomicFileWriter" && call.MethodName == "ResolveUnixReadTarget"))
            case "Galaxy.Base.Configuration.SettingsResolution":
                method == "ReadUsers" &&
                ((call.DeclaringType == "Galaxy.Base.IO.AtomicFileRead" && call.MethodName == "Capture") ||
                 (call.DeclaringType == "Galaxy.Base.IO.AdvisoryFileLock" && call.MethodName == "Resolve"))
            default: false
        }
    }
}
