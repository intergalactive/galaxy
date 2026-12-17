package SeamHost

import Galaxy.Runtime
import System

func Main(args []string) int32 {
    if args.Length != 0 {
        if args.Length == 1 && args[0] == "--dispatch" {
            DispatchProbe.Run()
            return 0
        }
        return 2
    }
    let registry = FeatureRegistrationCatalog.CreateRegistry()
    for registration in registry.Registrations() {
        Console.WriteLine(registration)
    }
    return 0
}
