package Galaxy.Architecture.Tests

import Galaxy.Architecture.Metadata
import System
import System.Collections.Generic
import System.Reflection.Metadata

// The sole process-environment boundary is the registry's private source (ADR-0025).
internal class ExplicitConfigurationGuard {
    private const AllowedSourceType string = "Galaxy.Base.Configuration.EnvironmentKnobRegistry+ProcessEnvironmentSource"

    shared {
        internal func IsRuntimeAssembly(name string) bool {
            let tier = LayeringRules.Classify(name)
            return tier == Tier.Base || tier == Tier.Core || tier == Tier.Leaf ||
                   tier == Tier.Assembly || tier == Tier.Host
        }

        internal func CheckAssemblies(assemblies []ManagedAssembly) []string {
            let violations = List[string]()
            for assembly in assemblies {
                let checker = ExplicitConfigurationGuard(assembly)
                violations.AddRange(checker.Run())
            }
            violations.Sort(StringComparer.Ordinal)
            return violations.ToArray()
        }

        internal func CheckAssembly(assembly ManagedAssembly) []string {
            return CheckAssemblies([]ManagedAssembly{assembly})
        }
    }

    private let assembly ManagedAssembly
    private let reader MetadataReader
    private let typeNames UninstantiatedTypeNames
    private let stateMachines Dictionary[string, MethodOrigin]

    private init(assembly ManagedAssembly) {
        this.assembly = assembly
        reader = assembly.Metadata
        typeNames = UninstantiatedTypeNames(assembly)
        stateMachines = typeNames.MapAsyncStateMachines()
    }

    private func Run() []string {
        let violations = List[string]()
        for typeHandle in reader.TypeDefinitions {
            let typeDef = reader.GetTypeDefinition(typeHandle)
            let rawTypeName = assembly.TypeName(typeDef)
            let isAsyncStateMachine = typeNames.ImplementsInterface(
                typeDef,
                "System.Runtime.CompilerServices.IAsyncStateMachine"
            )
            for methodHandle in typeDef.GetMethods() {
                let methodDef = reader.GetMethodDefinition(methodHandle)
                CheckNativeImport(rawTypeName, methodDef, violations)
                let body = ILDecoder.Decode(assembly, methodDef)
                if body == nil {
                    continue
                }
                let rawMethodName = reader.GetString(methodDef.Name)
                let rawSignature = typeNames.FormatMethodSignature(methodDef)
                let isMoveNext = isAsyncStateMachine &&
                    (rawMethodName == "MoveNext" || rawMethodName.EndsWith(".MoveNext", StringComparison.Ordinal))
                let site = ResolveLogicalSite(rawTypeName, rawMethodName, rawSignature, isMoveNext)
                let siteKey = "${assembly.Name}|${site.TypeName}|${site.MethodKey()}"

                for instr in body.Instructions {
                    if !instr.IsCall && instr.OpCode != ILOpCode.Ldftn && instr.OpCode != ILOpCode.Ldvirtftn &&
                       instr.OpCode != ILOpCode.Ldtoken {
                        continue
                    }
                    let target = typeNames.ResolveCallTarget(instr.Token)
                    if target == nil {
                        continue
                    }
                    if IsForbiddenTarget(rawTypeName, site, instr.OpCode, target) {
                        violations.Add("ExplicitConfiguration: $siteKey accesses ${target.FullKey()}")
                    }
                }
            }
        }
        return violations.ToArray()
    }

    private func CheckNativeImport(typeName string, method MethodDefinition, violations List[string]) {
        let nativeImport = method.GetImport()
        if nativeImport.Name.IsNil {
            return
        }
        let entry = reader.GetString(nativeImport.Name)
        if entry != "getenv" && entry != "unsetenv" {
            return
        }
        let module = reader.GetString(reader.GetModuleReference(nativeImport.Module).Name)
        let methodName = reader.GetString(method.Name)
        let suffix = if entry == "getenv" { "GetEnv" } else { "UnsetEnv" }
        let isApprovedMethod =
            (module == "libc" && methodName == "Linux$suffix") ||
            (module == "/usr/lib/libSystem.B.dylib" && methodName == "Mac$suffix")
        if !(assembly.Name == "Galaxy.Base" && typeName == AllowedSourceType && isApprovedMethod) {
            violations.Add("ExplicitConfiguration: ${assembly.Name}|$typeName|$methodName imports $module::$entry")
        }
    }

    private func IsForbiddenTarget(rawTypeName string, site MethodOrigin, opCode ILOpCode, target CallTarget) bool {
        if target.DeclaringType == "System.Environment" {
            let isDirectSourceCall = assembly.Name == "Galaxy.Base" && rawTypeName == AllowedSourceType &&
                opCode == ILOpCode.Call
            if target.MethodName == "GetEnvironmentVariable" {
                return !(isDirectSourceCall && site.MethodKey() == "Read(String):String" &&
                         target.Signature == "(String):String")
            }
            if target.MethodName == "SetEnvironmentVariable" {
                return !(isDirectSourceCall && site.MethodKey() == "TakeConnectionToken():String" &&
                         target.Signature == "(String, String):Void")
            }
            return target.MethodName == "GetEnvironmentVariables" ||
                   target.MethodName == "ExpandEnvironmentVariables" ||
                   target.MethodName == "GetFolderPath"
        }

        if target.DeclaringType == "System.Diagnostics.ProcessStartInfo" {
            return target.MethodName == "get_Environment" ||
                   target.MethodName == "get_EnvironmentVariables"
        }

        return false
    }

    private func ResolveLogicalSite(
        rawTypeName string,
        rawMethodName string,
        rawSignature string,
        isMoveNext bool
    ) MethodOrigin {
        if isMoveNext && stateMachines.TryGetValue(rawTypeName, out let origin) {
            return origin
        }
        return MethodOrigin(rawTypeName, rawMethodName, rawSignature)
    }
}
