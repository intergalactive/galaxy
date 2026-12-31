package ConformanceDriver

import System
import System.ComponentModel
import System.Diagnostics
import System.IO
import System.Runtime.InteropServices
import System.Text
import System.Text.Json
import System.Threading
import System.Threading.Tasks

async func Main(args []string) Task[int32] {
    if args.Length == 2 && args[0] == "wire-after-eof" {
        return await WriteWireReplyAfterEofAsync(args[1] == "unexpected")
    }
    if args.Length == 3 && args[0] == "tree-parent" {
        using let leaf = Spawn([]string{"tree-leaf", args[1], args[2], Environment.ProcessId.ToString()}, true)
        await Task.Delay(Timeout.InfiniteTimeSpan)
        return 4
    }
    if args.Length == 4 && args[0] == "tree-leaf" {
        if !OperatingSystem.IsWindows() {
            let result = if OperatingSystem.IsMacOS() { FixtureNative.MacSetPgid(0, 0) } else { FixtureNative.UnixSetPgid(0, 0) }
            if result != 0 {
                throw Win32Exception(Marshal.GetLastPInvokeError())
            }
        }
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
    var exitAfterEof = 0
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
                    let gate = if options.TryGetProperty("exitGate", out let path) { path.GetString()!! } else { ready }
                    using let timer = PeriodicTimer(TimeSpan.FromMilliseconds(20))
                    while !File.Exists(gate) {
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
                if options.TryGetProperty("holdStdout", out let holdFile) {
                    // Descendants inherit and hold stdout after this process replies and exits.
                    let ready = holdFile.GetString()!!
                    using let holder = Spawn([]string{"tree-parent", ready, Environment.ProcessId.ToString()})
                    let gate = if options.TryGetProperty("exitGate", out let path) { path.GetString()!! } else { ready }
                    using let timer = PeriodicTimer(TimeSpan.FromMilliseconds(20))
                    while !File.Exists(gate) {
                        let _ = await timer.WaitForNextTickAsync()
                    }
                }
                let exit = options.TryGetProperty("exitWithReply", out let reply)
                if exit && !reply.GetBoolean() {
                    return 0
                }
                if options.TryGetProperty("exitAfterEof", out let code) {
                    exitAfterEof = code.GetInt32()
                }
                Console.WriteLine("{\"kind\":\"result\",\"step\":$step,\"value\":${echo.GetRawText()}}")
                if exit {
                    return 0
                }
                continue
            }
            Console.WriteLine("{\"kind\":\"callback\",\"name\":\"π\",\"args\":{}}")
        } else {
            Console.WriteLine("{\"kind\":\"error\",\"step\":$step,\"errorKind\":\"other\",\"message\":\"unknown\"}")
            continue
        }
        Console.WriteLine("{\"kind\":\"result\",\"step\":$step,\"value\":$count}")
    }
    return exitAfterEof
}

async func WriteWireReplyAfterEofAsync(unexpected bool) Task[int32] {
    using let stdin = Console.OpenStandardInput()
    await stdin.CopyToAsync(Stream.Null)
    using let stdout = Console.OpenStandardOutput()
    let id = if unexpected { 2 } else { 1 }
    let body = "{\"jsonrpc\":\"2.0\",\"id\":$id,\"result\":null}"
    await stdout.WriteAsync(Encoding.ASCII.GetBytes("Content-Length: ${body.Length}\r\n\r\n$body"))
    if unexpected {
        await stdout.WriteAsync([262144]uint8)
        await Task.Delay(Timeout.InfiniteTimeSpan)
    }
    return 0
}

func Spawn(args []string, independentGroup bool = false) Process {
    let exe = Environment.ProcessPath ?? throw InvalidOperationException()
    let start = ProcessStartInfo{FileName: exe, UseShellExecute: false}
    if String.Equals(Path.GetFileNameWithoutExtension(exe), "dotnet", StringComparison.OrdinalIgnoreCase) {
        start.ArgumentList.Add(Path.Combine(AppContext.BaseDirectory, "ConformanceDriver.dll"))
    }
    for arg in args {
        start.ArgumentList.Add(arg)
    }
    if independentGroup && OperatingSystem.IsWindows() {
        return FixtureNative.SpawnWindowsGroup(start)
    }
    return Process.Start(start) ?? throw InvalidOperationException("Could not start fixture descendant.")
}

internal shared class FixtureNative {
    @DllImport("libc", EntryPoint: "setpgid", SetLastError: true)
    internal func UnixSetPgid(pid int32, group int32) int32;
    @DllImport("/usr/lib/libSystem.B.dylib", EntryPoint: "setpgid", SetLastError: true)
    internal func MacSetPgid(pid int32, group int32) int32;

    internal func SpawnWindowsGroup(start ProcessStartInfo) Process {
        let command = StringBuilder("\"${start.FileName}\"")
        for arg in start.ArgumentList {
            let _ = command.Append(" \"").Append(arg).Append('"')
        }
        let mutable = Marshal.StringToHGlobalUni(command.ToString())
        try {
            var startup = default(FixtureStartup)
            startup.Size = Marshal.SizeOf[FixtureStartup]()
            if CreateProcess(start.FileName, mutable, 0, 0, 1, 0x200, 0, 0, ref startup, out let child) == 0 {
                throw Win32Exception(Marshal.GetLastPInvokeError())
            }
            let _ = CloseHandle(child.Thread)
            let _ = CloseHandle(child.ProcessHandle)
            return Process.GetProcessById(child.Pid)
        } finally {
            Marshal.FreeHGlobal(mutable)
        }
    }

    @DllImport("kernel32.dll", EntryPoint: "CreateProcessW", CharSet: CharSet.Unicode, ExactSpelling: true, SetLastError: true)
    private func CreateProcess(file string, command nint, processSecurity nint, threadSecurity nint, inherit int32,
                               flags int32, environment nint, directory nint, ref startup FixtureStartup,
                               out child FixtureProcess) int32;
    @DllImport("kernel32.dll")
    private func CloseHandle(handle nint) int32;
}

internal struct FixtureStartup {
    internal var Size int32
    internal var Reserved nint
    internal var Desktop nint
    internal var Title nint
    internal var X int32
    internal var Y int32
    internal var XSize int32
    internal var YSize int32
    internal var XChars int32
    internal var YChars int32
    internal var Fill int32
    internal var Flags int32
    internal var Show uint16
    internal var ReservedBytes uint16
    internal var ReservedPointer nint
    internal var Input nint
    internal var Output nint
    internal var Error nint
}

internal struct FixtureProcess {
    internal var ProcessHandle nint
    internal var Thread nint
    internal var Pid int32
    internal var ThreadId int32
}
