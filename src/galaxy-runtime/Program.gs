package Galaxy.Runtime.Host

import Galaxy.Base
import Galaxy.Runtime
import System

func Main(args[]string) int32 {
    if args.Length == 1 && args[0] == "--build-identity" {
        Console.WriteLine(BuildIdentityFormatting.ToJson())
        return 0
    }
    let _ = FeatureRegistrationCatalog.CreateRegistry()
    return 0
}

