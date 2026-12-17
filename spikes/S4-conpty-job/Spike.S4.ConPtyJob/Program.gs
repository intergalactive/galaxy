package Spike.S4.ConPtyJob

import System
import System.ComponentModel
import System.Diagnostics
import System.Runtime.CompilerServices
import System.Runtime.InteropServices
import System.Text
import System.Threading

func Main(args[]string) int32 {
    if args.Length == 0 || Environment.OSVersion.Platform != PlatformID.Win32NT {
        Console.Error.WriteLine("Windows only: Spike.S4.ConPtyJob <shells|context|window|close-job|terminate-job|taskkill|handles> <cwd>")
        return 2
    }
    try {
        if args[0] == "--context" && args.Length == 3 {
            let cwd = Environment.CurrentDirectory
            if cwd != args[1] {
                throw InvalidOperationException("Expected child cwd '${args[1]}', got '$cwd'.")
            }
            let actual = ReadEnvironment()
            let block = Convert.ToBase64String(Encoding.Unicode.GetBytes(actual))
            if block != args[2] {
                let keys = StringBuilder()
                for entry in actual.Split('\0', StringSplitOptions.RemoveEmptyEntries) {
                    let separator = entry.IndexOf('=', 1)
                    if separator > 0 {
                        let _ = keys.Append(' ').Append(entry.Substring(0, separator))
                    }
                }
                throw InvalidOperationException("Unexpected child environment (${actual.Length} UTF-16 units); keys:$keys")
            }
            if Console.IsOutputRedirected {
                Console.OutputEncoding = UTF8Encoding(false)
            }
            Console.WriteLine("CWD=$cwd")
            Console.WriteLine("ENV_UTF16=$block")
            Console.WriteLine("CONTEXT-MATCH")
            return 0
        }
        if args[0] == "--window" {
            let window = Native.GetConsoleWindow()
            Console.WriteLine("WINDOW=$window")
            Console.WriteLine("VISIBLE=${Native.IsWindowVisible(window)}")
            return 0
        }
        if args[0] == "--tree" {
            return StartGrandchild()
        }
        if args[0] == "--leaf" {
            Console.WriteLine("READY")
            Thread.Sleep(Timeout.Infinite)
            return 1
        }
        if args.Length != 2 {
            throw ArgumentException("Supply a scenario and the child working directory.")
        }
        using let pump = OutputPump()
        let checks = WindowsChecks(pump, args[1])
        switch args[0] {
            case "shells": checks.Shells()
            case "context": checks.Context()
            case "window": checks.Window()
            case "close-job", "terminate-job", "taskkill": checks.Tree(args[0])
            case "handles": checks.Handles()
            default: throw ArgumentException("Unknown scenario: ${args[0]}")
        }
        let mode = if RuntimeFeature.IsDynamicCodeSupported { "jit" } else { "aot" }
        Console.WriteLine("PASS ${args[0]} $mode ${RuntimeInformation.ProcessArchitecture}")
        return 0
    } catch (ex Exception) {
        Console.Error.WriteLine(ex)
        return 1
    }
}

// Do not use an environment dictionary here: it omits hidden '=X:' entries
// and loses exact casing, ordering and duplicate keys.
func ReadEnvironment() string {
    let block = Native.GetEnvironmentStringsW()
    if block == IntPtr.Zero {
        throw Win32Exception(Marshal.GetLastPInvokeError())
    }
    try {
        var bytes = 0
        while Marshal.ReadInt16(block, bytes) != 0 || Marshal.ReadInt16(block, bytes + 2) != 0 {
            bytes += 2
        }
        return Marshal.PtrToStringUni(block, bytes / 2 + 2)
    } finally {
        let _ = Native.FreeEnvironmentStringsW(block)
    }
}

func StartGrandchild() int32 {
    let start = ProcessStartInfo(Environment.ProcessPath!!)
    start.UseShellExecute = false
    start.CreateNoWindow = true
    start.RedirectStandardOutput = true
    start.ArgumentList.Add("--leaf")
    using let child = Process.Start(start) ?? throw InvalidOperationException("Failed to start grandchild.")
    if child.StandardOutput.ReadLine() != "READY" {
        throw InvalidOperationException("Grandchild failed before readiness.")
    }
    Console.WriteLine("GRANDCHILD=${child.Id};READY")
    Thread.Sleep(Timeout.Infinite)
    return 1
}
