package Galaxy.Spikes.S9

import Galaxy.Base.Time
import System
import System.Globalization
import System.Text
import System.Text.Json

func Main(args[]string) int32 {
    Console.OutputEncoding = UTF8Encoding(false)
    var i = 0
    var clock TimeProvider = TimeProvider.System
    var onPoll Action? = nil
    var onWait Action? = nil
    if args.Length >= 3 && args[0] == "--manual" {
        let manual = ManualTimeProvider()
        let tick = TimeSpan.FromMilliseconds(int32.Parse(args[1], CultureInfo.InvariantCulture))
        let wait = TimeSpan.FromMilliseconds(int32.Parse(args[2], CultureInfo.InvariantCulture))
        clock = manual
        onPoll = () -> manual.Advance(tick)
        onWait = () -> manual.Advance(wait)
        i = 3
    }
    if args.Length < i + 2 || (args[i] != "eval" && args[i] != "pac") ||
       (args[i] == "pac" && args.Length < i + 4) {
        Console.Error.WriteLine("Usage: Spike.S9.QuickJs [--manual poll-ms wait-ms] (eval | pac URL HOST) SCRIPT [SCRIPT ...]")
        return 2
    }
    let pac = args[i] == "pac"
    i++
    var invoke = ""
    if pac {
        let url = JsonEncodedText.Encode(args[i]).ToString()
        let host = JsonEncodedText.Encode(args[i + 1]).ToString()
        invoke = "\nreturn FindProxyForURL(\"$url\", \"$host\");"
        i += 2
    }
    let dispatch = (name string, json string) -> {
        onWait?.Invoke()
        if name == "echo" {
            return json
        }
        throw InvalidOperationException("Unknown host call: $name")
    }
    for index in i ... args.Length {
        let start = clock.GetTimestamp()
        let result = Interpreter.Evaluate(args[index] + invoke, clock, pac, dispatch, onPoll)
        let status = if result.Success { "OK" } else { "ERROR" }
        Console.WriteLine("$status ${result.Text}")
        if onPoll != nil {
            let elapsed = clock.GetElapsedTime(start)
            Console.Error.WriteLine("activeMs=${result.Active.TotalMilliseconds} elapsedMs=${elapsed.TotalMilliseconds}")
        }
    }
    return 0
}
