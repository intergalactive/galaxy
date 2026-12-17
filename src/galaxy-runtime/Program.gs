package Galaxy.Runtime.Host

import Galaxy.Base
import System

func Main(args[]string) int32 {
    if args.Length == 1 && args[0] == "--build-identity" {
        Console.WriteLine(BuildIdentityFormatting.ToJson())
        return 0
    }
    return 0
}

