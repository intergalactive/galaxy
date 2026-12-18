package Spike.S7.Combined

import Galaxy.Spikes.S9
import Spike.S8.TreeSitter
import Spike.S10.KestrelWs
import Spike.S11.SqliteYaml
import System

func Main(args []string) int32 {
    if args.Length == 1 && args[0] == "--s7-check-native" {
        try {
            let bash = ShellParser.Parse("bash", "echo hello")
            let pwsh = ShellParser.Parse("powershell", "Write-Output hello")
            if bash.Commands.Length == 0 || pwsh.Commands.Length == 0 {
                throw InvalidOperationException("S8 parsers did not recognize both commands.")
            }
        } finally {
            ShellParser.ReleaseParsers()
        }
        let result = Interpreter.Evaluate("return 6 * 7;", TimeProvider.System, false, (name, json) -> json, nil)
        if !result.Success || result.Text != "42" {
            throw InvalidOperationException("S9 QuickJS did not evaluate the smoke program.")
        }
        Console.WriteLine("S8 S9 ok")
        return 0
    }
    if args.Length == 1 && args[0] == "--s7-check-web" {
        RunKestrelSpike(Array.Empty[string]())
        return 0
    }
    return RunSqliteYaml(args)
}
