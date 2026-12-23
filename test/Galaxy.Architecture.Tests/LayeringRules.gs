package Galaxy.Architecture.Tests

import Galaxy.Architecture.Metadata
import System
import System.Collections.Generic

internal enum Tier {
    Base, Core, Leaf, Assembly, Host, Client, Helper, External
}

internal shared class LayeringRules {
    internal func Classify(name string) Tier {
        let normalized = name.ToLowerInvariant()
        if normalized.StartsWith("galaxy.runtime.", StringComparison.Ordinal) && normalized != "galaxy.runtime.core" {
            return Tier.Leaf
        }
        return switch normalized {
            case "galaxy.base" or "galaxy.base.strings" or "galaxy.contracts": Tier.Base
            case "galaxy.runtime.core": Tier.Core
            case "galaxy.runtime": Tier.Assembly
            case "galaxy-runtime": Tier.Host
            case "galaxy.cli" or "galaxy" or "galaxy.tui" or "galaxy.sdk" or "galaxy.sdk.testing": Tier.Client
            case "galaxy-index" or "galaxyd": Tier.Helper
            default: Tier.External
        }
    }

    internal func Check(assembly ManagedAssembly) []string {
        let violations = List[string]()
        let source = Classify(assembly.Name)
        let runtime = source == Tier.Base || source == Tier.Core || source == Tier.Leaf ||
                      source == Tier.Assembly || source == Tier.Host
        for name in assembly.References() {
            let target = Classify(name)
            let edge = "${assembly.Name} -> $name"
            if source == Tier.Core && target != Tier.Base && target != Tier.External {
                violations.Add("R1: $edge")
            }
            if source == Tier.Base && target != Tier.Base && target != Tier.External {
                violations.Add("R2: $edge")
            }
            if assembly.Name == "Galaxy.Runtime.Tools" && target != Tier.External && name != "Galaxy.Base.Strings" {
                violations.Add("Tool planning dependency: $edge")
            }
            let client = name.ToLowerInvariant()
            if runtime && (client == "galaxy" || client == "galaxy.cli" || client == "galaxy.tui") {
                violations.Add("R7: $edge")
            }
        }
        return violations.ToArray()
    }
}
