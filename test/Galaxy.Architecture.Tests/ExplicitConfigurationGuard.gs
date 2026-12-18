package Galaxy.Architecture.Tests

import Galaxy.Architecture.Metadata
import System.Collections.Generic
import System.Reflection.Metadata

internal shared class ExplicitConfigurationGuard {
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
            let accessor = assembly.Name == "Galaxy.Base" &&
                           typeName == "Galaxy.Base.Configuration.OperationalKnobEnvironment"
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
                        if IsForbidden(target, accessor, caller) {
                            violations.Add("${assembly.Name}: ${typeName}::$caller accesses ${target.FullKey()}")
                        }
                    }
                }
            }
        }
        return violations.ToArray()
    }

    private func IsForbidden(target CallTarget, accessor bool, caller string) bool {
        if target.DeclaringType == "System.Environment" {
            return switch target.MethodName {
                case "GetEnvironmentVariable":
                    !(accessor && target.Signature == "(String):String" &&
                      (caller == "Read" || caller == "ReadTestClockHook" || caller == "RefreshRedaction"))
                case "GetEnvironmentVariables", "ExpandEnvironmentVariables", "GetFolderPath": true
                default: false
            }
        }
        if target.DeclaringType == "System.Diagnostics.ProcessStartInfo" {
            return target.MethodName == "get_EnvironmentVariables" ||
                   (target.MethodName == "get_Environment" &&
                    !(accessor && (caller == "InheritForChild" || caller == "SetChildEnvironment")))
        }
        return false
    }
}
