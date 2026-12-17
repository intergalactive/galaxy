package Galaxy.Architecture.Tests

import Galaxy.Architecture.Metadata
import System
import System.Collections.Generic
import System.Reflection.Metadata

// Compiled-IL explicit-configuration guard (01 §1, §11.1, 09 §18.1).
// Ensures runtime assemblies never read environment variables or OS special folders directly:
// only Galaxy.Base.Configuration.OperationalKnobEnvironment and the release-stripped
// Galaxy.Base.Time.RuntimeClock::CreateForProcess test-clock hook in Galaxy.Base may invoke
// Environment.GetEnvironmentVariable(string), and no runtime assembly may invoke
// GetEnvironmentVariables, ExpandEnvironmentVariables, GetFolderPath, or
// ProcessStartInfo.Environment / ProcessStartInfo.EnvironmentVariables.
internal class ExplicitConfigurationGuard {
    internal const AllowedAccessorAssembly string = "Galaxy.Base"
    internal const AllowedAccessorType string = "Galaxy.Base.Configuration.OperationalKnobEnvironment"
    internal const AllowedClockHookType string = "Galaxy.Base.Time.RuntimeClock"
    internal const AllowedClockHookMethod string = "CreateForProcess():Galaxy.Base.Time.RuntimeClockScope"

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
                    if !instr.IsCall && instr.OpCode != ILOpCode.Ldftn && instr.OpCode != ILOpCode.Ldvirtftn {
                        continue
                    }
                    let target = typeNames.ResolveCallTarget(instr.Token)
                    if target == nil {
                        continue
                    }
                    if IsForbiddenTarget(rawTypeName, site, target) {
                        violations.Add("ExplicitConfiguration: $siteKey accesses ${target.FullKey()}")
                    }
                }
            }
        }
        return violations.ToArray()
    }

    private func IsForbiddenTarget(rawTypeName string, site MethodOrigin, target CallTarget) bool {
        if target.DeclaringType == "System.Environment" {
            if target.MethodName == "GetEnvironmentVariable" {
                let isSingleArg = string.Equals(target.Signature, "(String):String", StringComparison.Ordinal)
                let isGalaxyBase = string.Equals(assembly.Name, AllowedAccessorAssembly, StringComparison.Ordinal)
                let isKnobAccessor =
                    isGalaxyBase &&
                    isSingleArg &&
                    string.Equals(rawTypeName, AllowedAccessorType, StringComparison.Ordinal) &&
                    string.Equals(site.TypeName, AllowedAccessorType, StringComparison.Ordinal)
                let isClockHookAccessor =
                    isGalaxyBase &&
                    isSingleArg &&
                    string.Equals(rawTypeName, AllowedClockHookType, StringComparison.Ordinal) &&
                    string.Equals(site.TypeName, AllowedClockHookType, StringComparison.Ordinal) &&
                    string.Equals(site.MethodKey(), AllowedClockHookMethod, StringComparison.Ordinal)
                return !(isKnobAccessor || isClockHookAccessor)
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
