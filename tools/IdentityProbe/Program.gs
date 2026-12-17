package Galaxy.Tools.IdentityProbe

import Galaxy.Base
import System

func Main(args[]string) int32 {
    if args.Length == 0 || (args.Length == 2 && args[0] == "--format" && args[1] == "json") {
        Console.WriteLine(BuildIdentityFormatting.ToJson())
        return 0
    }
    if args.Length == 2 && args[0] == "--format" && args[1] == "kv" {
        Console.WriteLine(BuildIdentityFormatting.ToKeyValues())
        return 0
    }
    Console.Error.WriteLine("Usage: IdentityProbe [--format json|kv]")
    return 2
}
