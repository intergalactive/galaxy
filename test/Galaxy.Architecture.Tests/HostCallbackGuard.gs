package Galaxy.Architecture.Tests

import Galaxy.Architecture.Metadata
import System.Collections.Generic
import System.Reflection.Metadata

internal shared class HostCallbackGuard {
    internal func Check(assembly ManagedAssembly) []string {
        let violations = List[string]()
        let metadata = assembly.Metadata
        // A host-side delegate is a type in a client assembly, even if it is only stored or passed.
        // Ordinary runtime-owned Func/Action delegates are not host callbacks.
        for handle in metadata.TypeReferences {
            let type = metadata.GetTypeReference(handle)
            if type.ResolutionScope.Kind != HandleKind.AssemblyReference { continue }
            let reference = metadata.GetAssemblyReference(AssemblyReferenceHandle(type.ResolutionScope))
            let name = metadata.GetString(reference.Name)
            if LayeringRules.Classify(name) == Tier.Client {
                violations.Add("${assembly.Name} references host type ${metadata.GetString(type.Namespace)}.${metadata.GetString(type.Name)} in $name")
            }
        }
        return violations.ToArray()
    }
}
