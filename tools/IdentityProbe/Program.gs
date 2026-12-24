package Galaxy.Tools.IdentityProbe

import Galaxy.Base
import Galaxy.Base.Patterns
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
    if args.Length == 1 && args[0] == "--ecma-regex-smoke" {
        if !EcmaRegex.TryCompile("^(?<letter>a)\\k<letter>$", "", true, out let regex, out _, out let message) || regex == nil {
            Console.Error.WriteLine(message)
            return 1
        }
        return if regex.MatchAsync("aa", TimeSpan.FromSeconds(5)).GetAwaiter().GetResult() == EcmaMatchOutcome.Match { 0 } else { 1 }
    }
    Console.Error.WriteLine("Usage: IdentityProbe [--format json|kv|--ecma-regex-smoke]")
    return 2
}
