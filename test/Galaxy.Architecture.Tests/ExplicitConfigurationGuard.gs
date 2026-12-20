package Galaxy.Architecture.Tests

import Galaxy.Architecture.Metadata
import System.Collections.Generic
import System.Reflection.Metadata

internal shared class ExplicitConfigurationGuard {
    private const Knobs string = "Galaxy.Base.Configuration.OperationalKnobEnvironment"
    private const ProcessSource string = "Galaxy.Base.Configuration.EnvironmentKnobRegistry+ProcessEnvironmentSource"
    private const Launch string = "Galaxy.Base.Processes.ContainmentLaunch"
    private const Supervisor string = "Galaxy.Base.Processes.ContainmentSupervisor"
    private const Host string = "Galaxy.Base.Processes.SupervisorHost"
    private const Windows string = "Galaxy.Base.Processes.WindowsContainment"
    private const Snapshot string = "Galaxy.Runtime.Core.EnvironmentSnapshot"
    private const Startup string = "Galaxy.Runtime.Host.WrapperStartupEnvironment"

    internal func AppliesTo(name string) bool {
        let tier = LayeringRules.Classify(name)
        return tier == Tier.Base || tier == Tier.Core || tier == Tier.Leaf ||
               tier == Tier.Assembly || tier == Tier.Host
    }

    internal func Check(assembly ManagedAssembly) []string {
        let violations = List[string]()
        let metadata = assembly.Metadata
        let names = UninstantiatedTypeNames(assembly)
        for handle in metadata.TypeDefinitions {
            let type = metadata.GetTypeDefinition(handle)
            let typeName = assembly.TypeName(type)
            let baseType = if assembly.Name == "Galaxy.Base" { typeName } else { "" }
            for methodHandle in type.GetMethods() {
                let method = metadata.GetMethodDefinition(methodHandle)
                CheckNativeImport(metadata, method, baseType, assembly.Name, typeName, violations)
                let body = ILDecoder.Decode(assembly, method)
                if body == nil {
                    continue
                }
                let caller = metadata.GetString(method.Name)
                let callerSignature = if baseType == Knobs || baseType == ProcessSource {
                    names.FormatMethodSignature(method)
                } else { "" }
                for instruction in body.Instructions {
                    if !instruction.IsCall && instruction.OpCode != ILOpCode.Ldftn &&
                       instruction.OpCode != ILOpCode.Ldvirtftn && instruction.OpCode != ILOpCode.Ldtoken {
                        continue
                    }
                    if let target = names.ResolveCallTarget(instruction.Token) {
                        if assembly.Name == "galaxy-runtime" && typeName == Startup &&
                           IsStartupEnvironmentAccess(target, caller) {
                            continue
                        }
                        if assembly.Name == "Galaxy.Runtime.Core" && typeName == Snapshot && caller == "ReadProcess" &&
                           instruction.OpCode == ILOpCode.Call && target.DeclaringType == "System.Environment" &&
                           target.MethodName == "GetEnvironmentVariables" && target.Signature == "():System.Collections.IDictionary" {
                            continue
                        }
                        if IsForbidden(target, baseType, caller, callerSignature, instruction.OpCode) {
                            violations.Add("${assembly.Name}: ${typeName}::$caller accesses ${target.FullKey()}")
                        }
                        if IsEagerDirectoryScan(assembly.Name, typeName, caller, target) {
                            violations.Add("${assembly.Name}: ${typeName}::$caller scans a directory in a bootstrap layer")
                        }
                    }
                }
            }
        }
        return violations.ToArray()
    }

    private func IsEagerDirectoryScan(assembly string, owner string, caller string, target CallTarget) bool {
        if !((assembly is "galaxy-runtime" or "Galaxy.Runtime.Core") ||
            owner.StartsWith("Galaxy.Base.Configuration.", System.StringComparison.Ordinal)) {
            return false
        }
        if assembly == "Galaxy.Runtime.Core" && owner == "Galaxy.Runtime.Core.FetchTrustRoots" &&
            caller == "LoadDirectory" && target.DeclaringType == "System.IO.Directory" &&
            target.MethodName == "GetFiles" && target.Signature == "(String):String[]" {
            return false
        }
        if target.DeclaringType == "System.IO.Enumeration.FileSystemEnumerable`1" { return true }
        return (target.DeclaringType is "System.IO.Directory" or "System.IO.DirectoryInfo") &&
            (target.MethodName is "EnumerateFiles" or "EnumerateDirectories" or "EnumerateFileSystemEntries" or
                "EnumerateFileSystemInfos" or "GetFiles" or "GetDirectories" or "GetFileSystemEntries" or "GetFileSystemInfos")
    }

    private func CheckNativeImport(metadata MetadataReader, method MethodDefinition, baseType string,
                                   assemblyName string, typeName string, violations List[string]) {
        let nativeImport = method.GetImport()
        if nativeImport.Name.IsNil {
            return
        }
        let entry = metadata.GetString(nativeImport.Name)
        if !(entry is "getenv" or "unsetenv" or "setenv") {
            return
        }
        let module = metadata.GetString(metadata.GetModuleReference(nativeImport.Module).Name)
        let methodName = metadata.GetString(method.Name)
        let suffix = switch entry {
            case "getenv": "GetEnv"
            case "setenv": "SetEnv"
            default: "UnsetEnv"
        }
        let approved = (module == "libc" && methodName == "Linux$suffix") ||
                       (module == "/usr/lib/libSystem.B.dylib" && methodName == "Mac$suffix")
        if baseType != Knobs || !approved {
            violations.Add("$assemblyName: $typeName::$methodName imports $module::$entry")
        }
    }

    private func IsStartupEnvironmentAccess(target CallTarget, caller string) bool ->
        target.DeclaringType == Knobs &&
        caller == "Start" && target.MethodName == "WriteStartupVariable" && target.Signature == "(String, String):Void"

    private func IsForbidden(target CallTarget, baseType string, caller string, callerSignature string,
                             opCode ILOpCode) bool {
        let origin = "$caller$callerSignature"
        if target.DeclaringType == "System.Environment" {
            let directKnobCall = baseType == Knobs && opCode == ILOpCode.Call
            return switch target.MethodName {
                case "GetEnvironmentVariable":
                    !(directKnobCall && target.Signature == "(String):String" &&
                      (origin == "Read(String):String" || origin == "TakeConnectionToken():String" ||
                       origin == "TriggerRedactionRefresh():Void"))
                case "SetEnvironmentVariable":
                    !(directKnobCall && target.Signature == "(String, String):Void" &&
                      (origin == "TakeConnectionToken():String" || origin == "WriteStartupVariable(String, String):Void"))
                case "GetEnvironmentVariables", "ExpandEnvironmentVariables", "GetFolderPath": true
                default: false
            }
        }
        if target.DeclaringType == "System.Diagnostics.ProcessStartInfo" {
            return target.MethodName == "get_EnvironmentVariables" ||
                   (target.MethodName == "get_Environment" &&
                    !((baseType == Launch && caller == ".ctor") ||
                      (baseType == Host && caller == "Start")))
        }
        if target.DeclaringType == Launch && target.MethodName == "EnvironmentForSpawn" {
            return !((baseType == Supervisor && (caller == "Encode" || caller == "StartTree")) ||
                     (baseType == Host && caller == "Start") ||
                     (baseType == Windows && caller == "Create"))
        }
        if target.DeclaringType == Knobs {
            if target.MethodName == "WriteStartupVariable" { return true }
            if target.MethodName == "Read" || target.MethodName == "TakeConnectionToken" {
                return !(baseType == ProcessSource && origin == "${target.MethodName}${target.Signature}" &&
                         opCode == ILOpCode.Call)
            }
            let tokenAccess = baseType == Knobs && opCode == ILOpCode.Call && origin == "TakeConnectionToken():String"
            let startupWrite = baseType == Knobs && opCode == ILOpCode.Call && origin == "WriteStartupVariable(String, String):Void"
            return switch target.MethodName {
                case "LinuxGetEnv" or "MacGetEnv": !tokenAccess
                case "LinuxUnsetEnv" or "MacUnsetEnv": !(tokenAccess || startupWrite)
                case "LinuxSetEnv" or "MacSetEnv": !startupWrite
                case "TryRegisterRedactionSink": true
                default: false
            }
        }
        return false
    }
}
