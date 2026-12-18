package ConformanceDriver

import System
import System.Diagnostics
import System.IO
import System.Text
import System.Text.Json
import System.Threading
import System.Threading.Tasks

async func Main(args []string) Task[int32] {
    if args.Length == 3 && args[0] == "tree-parent" {
        using let leaf = Spawn([]string{"tree-leaf", args[1], args[2], Environment.ProcessId.ToString()})
        await Task.Delay(Timeout.InfiniteTimeSpan)
        return 4
    }
    if args.Length == 4 && args[0] == "tree-leaf" {
        let staging = args[1] + ".staging"
        File.WriteAllText(staging, "${args[2]}\n${args[3]}\n${Environment.ProcessId}\n")
        File.Move(staging, args[1])
        await Task.Delay(Timeout.InfiniteTimeSpan)
        return 4
    }
    if args.Length != 2 || args[0] != "--conformance-protocol" || args[1] != "1" {
        return 2
    }
    Console.OutputEncoding = UTF8Encoding(false)
    var count = 0
    while let line = Console.ReadLine() {
        count++
        let command = JsonElement.Parse(line)
        let step = command.GetProperty("id").GetRawText()
        let op = command.GetProperty("op").GetString()
        let options = command.GetProperty("args")
        if op == "client.new" {
            if !Directory.Exists(options.GetProperty("dataDirectory").GetString()!!) {
                return 3
            }
            if options.TryGetProperty("defaultAvailableTools", out let tools) && tools[0].GetString() == "*" {
                Console.WriteLine("{\"kind\":\"error\",\"step\":$step,\"errorKind\":\"optionsError\",\"message\":\"wildcard\",\"problems\":[\"*\"]}")
                continue
            }
        } else if op == "client.ping" {
            if options.TryGetProperty("treeReadyFile", out let readyFile) {
                let ready = readyFile.GetString()!!
                using let middle = Spawn([]string{"tree-parent", ready, Environment.ProcessId.ToString()})
                if options.GetProperty("earlyExit").GetBoolean() {
                    using let timer = PeriodicTimer(TimeSpan.FromMilliseconds(20))
                    while !File.Exists(ready) {
                        let _ = await timer.WaitForNextTickAsync()
                    }
                    return 42
                }
                await Task.Delay(Timeout.InfiniteTimeSpan)
            }
            if options.TryGetProperty("plainText", out let plainText) && plainText.GetBoolean() {
                Console.WriteLine("ready")
                continue
            }
            if options.TryGetProperty("echo", out let echo) {
                Console.WriteLine("{\"kind\":\"result\",\"step\":$step,\"value\":${echo.GetRawText()}}")
                continue
            }
            Console.WriteLine("{\"kind\":\"callback\",\"name\":\"π\",\"args\":{}}")
        } else {
            Console.WriteLine("{\"kind\":\"error\",\"step\":$step,\"errorKind\":\"other\",\"message\":\"unknown\"}")
            continue
        }
        Console.WriteLine("{\"kind\":\"result\",\"step\":$step,\"value\":$count}")
    }
    return 0
}

func Spawn(args []string) Process {
    let exe = Environment.ProcessPath ?? throw InvalidOperationException()
    let start = ProcessStartInfo{FileName: exe, UseShellExecute: false}
    if String.Equals(Path.GetFileNameWithoutExtension(exe), "dotnet", StringComparison.OrdinalIgnoreCase) {
        start.ArgumentList.Add(Path.Combine(AppContext.BaseDirectory, "ConformanceDriver.dll"))
    }
    for arg in args {
        start.ArgumentList.Add(arg)
    }
    return Process.Start(start) ?? throw InvalidOperationException("Could not start fixture descendant.")
}
