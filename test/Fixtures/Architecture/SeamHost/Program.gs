package SeamHost

import Galaxy.Runtime
import System

func Main(args []string) {
    if args.Length == 1 && args[0] == "--router" {
        CheckProtocolRouter()
        return
    }
    let registry = FeatureRegistrationCatalog.CreateRegistry()
    for registration in registry.Registrations() {
        Console.WriteLine(registration)
    }
}
