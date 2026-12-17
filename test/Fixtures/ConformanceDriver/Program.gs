package ConformanceDriver

import System
import System.IO
import System.Text
import System.Text.Json

func Main(args []string) int32 {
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
