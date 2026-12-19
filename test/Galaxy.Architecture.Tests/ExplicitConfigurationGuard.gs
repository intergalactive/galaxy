package Galaxy.Architecture.Tests

import Galaxy.Architecture.Metadata
import System.Collections.Generic
import System.Reflection.Metadata

internal shared class ExplicitConfigurationGuard {
    private const Knobs string = "Galaxy.Base.Configuration.OperationalKnobEnvironment"
    private const Launch string = "Galaxy.Base.Processes.ContainmentLaunch"
    private const Supervisor string = "Galaxy.Base.Processes.ContainmentSupervisor"
    private const Host string = "Galaxy.Base.Processes.SupervisorHost"
    private const Windows string = "Galaxy.Base.Processes.WindowsContainment"

    internal func AppliesTo(assembly ManagedAssembly) bool {
        let tier = LayeringRules.Classify(assembly.Name)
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
                let body = ILDecoder.Decode(assembly, method)
                if body == nil {
                    continue
                }
                let caller = metadata.GetString(method.Name)
                for instruction in body.Instructions {
                    if !instruction.IsCall && instruction.OpCode != ILOpCode.Ldftn &&
                       instruction.OpCode != ILOpCode.Ldvirtftn {
                        continue
                    }
                    if let target = names.ResolveCallTarget(instruction.Token) {
                        if IsForbidden(target, baseType, caller) {
                            violations.Add("${assembly.Name}: ${typeName}::$caller accesses ${target.FullKey()}")
                        }
                    }
                }
            }
        }
        return violations.ToArray()
    }

    private func IsForbidden(target CallTarget, baseType string, caller string) bool {
        if target.DeclaringType == "System.Environment" {
            return switch target.MethodName {
                case "GetEnvironmentVariable":
                    !(target.Signature == "(String):String" &&
                      ((baseType == Knobs && (caller == "Read" || caller == "TriggerRedactionRefresh")) ||
                       (baseType == "Galaxy.Base.Time.RuntimeClock" && caller == "CreateForProcess")))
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
        // When the redaction filter is wired, allow only its registration site.
        if target.DeclaringType == Knobs && target.MethodName == "TryRegisterRedactionSink" {
            return true
        }
        return false
    }
}
